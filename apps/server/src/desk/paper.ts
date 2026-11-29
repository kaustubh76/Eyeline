/**
 * Paper twin of a venue: market orders fill against that venue's LIVE public
 * order book (walking the levels, so size costs what it would), at that
 * venue's taker fee. Positions persist on disk. Funding is not simulated here:
 * pairs book it from each venue's settled funding history (see pairs.ts), so
 * a paper desk earns exactly what the real venues paid, even across restarts.
 */
import type { FundingBoard } from './board.js';
import { walk } from './carry.js';
import type { Store } from '../store.js';
import { DEFAULT_TAKER, VENUE_LABEL, type LegFill, type LegPosition, type LegVenue, type LotRule, type OrderSide, type VenueId } from './types.js';

interface PaperPos {
  qty: number;
  entry: number;
  realizedUsd: number;
  feesUsd: number;
}

interface PaperState {
  positions: Record<string, PaperPos>;
  fills: Record<string, LegFill>;
  seq: number;
}

const FILE = 'desk/paper.json';

/** Shared state for every paper venue (one file, one writer). */
export class PaperBook {
  private state: PaperState;
  constructor(private readonly store: Store) {
    this.state = store.read<PaperState>(FILE, { positions: {}, fills: {}, seq: 0 });
  }

  pos(venue: VenueId, symbol: string): PaperPos | undefined {
    return this.state.positions[`${venue}:${symbol}`];
  }

  setPos(venue: VenueId, symbol: string, p: PaperPos | undefined): void {
    const k = `${venue}:${symbol}`;
    if (!p || Math.abs(p.qty) < 1e-12) delete this.state.positions[k];
    else this.state.positions[k] = p;
  }

  fill(clientId: string | undefined): LegFill | undefined {
    return clientId ? this.state.fills[clientId] : undefined;
  }

  record(f: LegFill): void {
    if (f.clientId) this.state.fills[f.clientId] = f;
    const keys = Object.keys(this.state.fills);
    if (keys.length > 1000) for (const k of keys.slice(0, keys.length - 1000)) delete this.state.fills[k];
    this.save();
  }

  nextId(): string {
    this.state.seq++;
    return `P${this.state.seq}`;
  }

  save(): void {
    this.store.write(FILE, this.state);
  }

  all(): { venue: VenueId; symbol: string; p: PaperPos }[] {
    return Object.entries(this.state.positions).map(([k, p]) => {
      const [venue, symbol] = k.split(':') as [VenueId, string];
      return { venue, symbol, p };
    });
  }
}

export interface PaperOptions {
  fee?: number;
  leverage?: number;
  /** Maintenance margin rate used for the liquidation estimate. */
  mmr?: number;
  /** Wait before the one retry of a book that failed to load (ms). */
  retryMs?: number;
}

/** Isolated-margin liquidation estimate: where the margin (1/leverage) minus maintenance is gone. */
export function liqEstimate(entry: number, side: 'long' | 'short', leverage: number, mmr: number): number {
  return side === 'long' ? entry * (1 - 1 / leverage + mmr) : entry * (1 + 1 / leverage - mmr);
}

export class PaperVenue implements LegVenue {
  readonly mode = 'paper' as const;
  readonly label: string;

  constructor(
    readonly id: VenueId,
    private readonly board: FundingBoard,
    private readonly book: PaperBook,
    private readonly o: PaperOptions = {},
  ) {
    this.label = `${VENUE_LABEL[id]} paper`;
  }

  get leverage() {
    return this.o.leverage ?? 3;
  }

  lot(symbol: string): Promise<LotRule | null> {
    return this.board.feed(this.id)?.lot(symbol).catch(() => null) ?? Promise.resolve(null);
  }

  async market(symbol: string, side: OrderSide, qty: number, o: { reduceOnly?: boolean; clientId?: string } = {}): Promise<LegFill> {
    const seen = this.book.fill(o.clientId);
    if (seen) return seen; // one card, one fill: the client id is the idempotency key
    const fail = (error: string): LegFill => ({ ok: false, venue: this.id, symbol, side, qty: 0, clientId: o.clientId, mode: 'paper', error });
    const pos = this.book.pos(this.id, symbol);
    let want = qty;
    if (o.reduceOnly) {
      if (!pos || (side === 'buy' ? pos.qty >= 0 : pos.qty <= 0)) return fail('nothing to reduce');
      want = Math.min(qty, Math.abs(pos.qty));
    }
    if (!(want > 0)) return fail('zero quantity');
    let levels;
    try {
      // One retry: a venue that drops a single request (binance.com here) answers the next. Always
      // the live book, never a made-up price.
      const b = await this.board.book(this.id, symbol).catch(async () => {
        await new Promise((r) => setTimeout(r, this.o.retryMs ?? 750));
        return this.board.book(this.id, symbol);
      });
      levels = side === 'buy' ? b.asks : b.bids;
    } catch (e) {
      return fail(`no ${VENUE_LABEL[this.id]} order book: ${(e as Error).message}`);
    }
    const w = walk(levels, want);
    if (!w || w.filled < want * 0.999) return fail('not enough depth on the live book');
    const feeUsd = w.avgPx * want * (this.o.fee ?? DEFAULT_TAKER[this.id]);
    const delta = side === 'buy' ? want : -want;
    const cur = pos ?? { qty: 0, entry: 0, realizedUsd: 0, feesUsd: 0 };
    const next: PaperPos = { ...cur, feesUsd: cur.feesUsd + feeUsd };
    if (cur.qty === 0 || Math.sign(cur.qty) === Math.sign(delta)) {
      const q = cur.qty + delta;
      next.entry = (Math.abs(cur.qty) * cur.entry + want * w.avgPx) / Math.abs(q);
      next.qty = q;
    } else {
      const closing = Math.min(Math.abs(cur.qty), want);
      next.realizedUsd = cur.realizedUsd + closing * (w.avgPx - cur.entry) * Math.sign(cur.qty);
      next.qty = cur.qty + delta;
      if (Math.sign(next.qty) !== Math.sign(cur.qty) && next.qty !== 0) next.entry = w.avgPx; // flipped through zero
    }
    this.book.setPos(this.id, symbol, next);
    const fill: LegFill = { ok: true, venue: this.id, symbol, side, qty: want, avgPx: w.avgPx, feeUsd, orderId: this.book.nextId(), clientId: o.clientId, mode: 'paper' };
    this.book.record(fill);
    return fill;
  }

  /**
   * The venue liquidated `qty` coins of this position (signed like the
   * position): they're gone, and so is their whole isolated margin.
   */
  liquidate(symbol: string, qty: number, lossUsd: number): void {
    const cur = this.book.pos(this.id, symbol);
    if (!cur) return;
    const left = Number((cur.qty - qty).toFixed(12));
    this.book.setPos(this.id, symbol, { ...cur, qty: Math.sign(left) === Math.sign(cur.qty) ? left : 0, realizedUsd: cur.realizedUsd - lossUsd });
    this.book.save();
  }

  async position(symbol: string): Promise<LegPosition | null> {
    const p = this.book.pos(this.id, symbol);
    if (!p || !p.qty) return null;
    const mark = this.board.ticker(this.id, symbol)?.mark;
    const side = p.qty > 0 ? 'long' : 'short';
    return {
      qty: p.qty,
      entry: p.entry,
      mark,
      leverage: this.leverage,
      liqPx: liqEstimate(p.entry, side, this.leverage, this.o.mmr ?? 0.005),
      upnlUsd: mark !== undefined ? (mark - p.entry) * p.qty : undefined,
    };
  }
}
