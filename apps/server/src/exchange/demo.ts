import type { MarketProvider, Position, Side } from '@eyeline/conversation-kit';
import { roundStep } from './binance.js';
import type { Exchange, Fill, OrderOptions, SelfCheck, StopResult } from './types.js';

export interface DemoSeed {
  symbol: string;
  side: Side;
  leverage: number;
  size: number;
  /** Return on margin the position should show at today's price, in %. */
  roePct: number;
}

/** A believable crypto book: SOL long in profit, a smaller BTC long. */
export const DEFAULT_DEMO_BOOK: DemoSeed[] = [
  { symbol: 'SOL', side: 'long', leverage: 3, size: 12, roePct: 12.9 },
  { symbol: 'BTC', side: 'long', leverage: 5, size: 0.02, roePct: 4.1 },
];

/** Lot steps like the real venues' (ETH 0.001: a $100 open at 3,413 buys 0.029 ETH, not 0.02). */
const stepFor = (price: number) => (price >= 1_000 ? 0.001 : price >= 100 ? 0.01 : price >= 1 ? 0.1 : 1);

/**
 * In-memory venue for demos without keys. Positions are seeded relative to
 * live prices (entry = mark / (1 + ROE/leverage)), marked to market on every
 * read, and orders behave like the real one: reduce-only trims, capped opens,
 * stops refused on the wrong side of price. Clearly labelled as a demo.
 */
export class DemoExchange implements Exchange {
  /** Says where its marks come from: live, or the labelled offline snapshot. */
  get venue(): string {
    return `Demo book (${this.snapshot ? 'snapshot prices' : 'live prices'})`;
  }
  private snapshot = false;
  readonly label = 'demo';
  readonly demo = true;
  readonly fills: Fill[] = [];
  private book: Map<string, Position> | null = null;
  private seen = new Set<string>();
  private n = 0;

  constructor(
    private readonly market: MarketProvider,
    private readonly o: { seed?: DemoSeed[]; maxNotionalUsd?: number; leverage?: number } = {},
  ) {}

  private async mark(symbol: string): Promise<number | null> {
    const q = await this.market.getQuote(symbol).catch(() => null);
    if (q) this.snapshot = Boolean(q.synthetic);
    return q?.price ?? null;
  }

  private async ensureBook(): Promise<Map<string, Position>> {
    if (this.book) return this.book;
    const book = new Map<string, Position>();
    for (const s of this.o.seed ?? DEFAULT_DEMO_BOOK) {
      const m = await this.mark(s.symbol);
      if (!m) continue;
      const move = s.roePct / 100 / s.leverage;
      const entry = s.side === 'long' ? m / (1 + move) : m / (1 - move);
      const liq = s.side === 'long' ? entry * (1 - 1 / s.leverage + 0.005) : entry * (1 + 1 / s.leverage - 0.005);
      book.set(s.symbol, { symbol: s.symbol, side: s.side, size: s.size, entry, mark: m, leverage: s.leverage, liqPrice: liq });
    }
    this.book = book;
    return book;
  }

  private async marked(p: Position): Promise<Position> {
    const mark = (await this.mark(p.symbol)) ?? p.mark;
    const dir = p.side === 'long' ? 1 : -1;
    const pnl = (mark - p.entry) * p.size * dir;
    const margin = (p.size * p.entry) / (p.leverage ?? 1);
    return { ...p, mark, unrealizedPnl: pnl, pnlPct: (pnl / margin) * 100 };
  }

  async selfCheck(): Promise<SelfCheck> {
    const book = await this.ensureBook();
    return { ok: book.size > 0, lines: [`demo book: ${[...book.keys()].join(', ') || 'no prices yet'}`, 'prices are live; positions are not real'] };
  }

  async getPositions(): Promise<Position[]> {
    const book = await this.ensureBook();
    return Promise.all([...book.values()].map((p) => this.marked(p)));
  }

  async getPosition(symbol: string): Promise<Position | null> {
    const p = (await this.ensureBook()).get(symbol);
    return p ? this.marked(p) : null;
  }

  private record(f: Fill): Fill {
    this.fills.push(f);
    return f;
  }

  private duplicate(o: OrderOptions): boolean {
    if (!o.clientOrderId) return false;
    if (this.seen.has(o.clientOrderId)) return true;
    this.seen.add(o.clientOrderId);
    return false;
  }

  async reduce(symbol: string, fraction: number, o: OrderOptions = {}): Promise<Fill> {
    const book = await this.ensureBook();
    const p = book.get(symbol);
    if (!p) return this.record({ ok: false, symbol, side: 'SELL', qty: 0, venue: this.venue, error: 'no open position' });
    const side = p.side === 'long' ? 'SELL' : 'BUY';
    if (this.duplicate(o)) return { ok: false, symbol, side, qty: 0, venue: this.venue, error: 'duplicate order id' };
    const price = (await this.mark(symbol)) ?? p.mark;
    const whole = fraction >= 0.999;
    const qty = whole ? p.size : roundStep(p.size * fraction, p.size >= 1 ? 0.01 : 0.0001);
    p.size = Number((p.size - qty).toFixed(6));
    if (whole || p.size <= 0) book.delete(symbol);
    return this.record({ ok: true, symbol, side, qty, avgPrice: price, orderId: `demo-${++this.n}`, clientOrderId: o.clientOrderId, venue: this.venue });
  }

  async open(symbol: string, side: Side, notionalUsd: number, stop?: number, o: OrderOptions = {}): Promise<Fill> {
    const orderSide = side === 'long' ? 'BUY' : 'SELL';
    const price = await this.mark(symbol);
    if (!price) return this.record({ ok: false, symbol, side: orderSide, qty: 0, venue: this.venue, error: 'no live price' });
    if (this.duplicate(o)) return { ok: false, symbol, side: orderSide, qty: 0, venue: this.venue, error: 'duplicate order id' };
    const notional = Math.min(notionalUsd, this.o.maxNotionalUsd ?? 500);
    const qty = roundStep(notional / price, stepFor(price));
    const lev = this.o.leverage ?? 3;
    const book = await this.ensureBook();
    const existing = book.get(symbol);
    if (existing && existing.side === side) {
      const total = existing.size + qty;
      existing.entry = (existing.entry * existing.size + price * qty) / total;
      existing.size = total;
    } else {
      book.set(symbol, { symbol, side, size: qty, entry: price, mark: price, leverage: lev, liqPrice: side === 'long' ? price * (1 - 1 / lev + 0.005) : price * (1 + 1 / lev - 0.005) });
    }
    let stopResult: StopResult | undefined;
    if (stop !== undefined) {
      stopResult =
        (side === 'long' && stop >= price) || (side === 'short' && stop <= price)
          ? { requested: stop, placed: false, error: `stop is on the wrong side of ${price.toFixed(2)}` }
          : { requested: stop, placed: true, id: `demo-stop-${this.n + 1}` };
    }
    return this.record({ ok: true, symbol, side: orderSide, qty, avgPrice: price, orderId: `demo-${++this.n}`, clientOrderId: o.clientOrderId, venue: this.venue, stop: stopResult, notionalUsd: qty * price, leverage: lev });
  }
}
