import type { Position, Quote, Side } from '@eyeline/conversation-kit';
import type { Exchange, Fill } from './types.js';

/**
 * In-memory exchange for demos and tests. Seeded with a realistic book so the
 * full flow works with zero API keys. Prices drift slightly on every read.
 */
export class MockExchange implements Exchange {
  readonly venue = 'Mock exchange (no keys)';
  private quotes = new Map<string, Quote>([
    ['BTC', { symbol: 'BTC', price: 96_420, change24hPct: 1.2, fundingPct: 0.008 }],
    ['ETH', { symbol: 'ETH', price: 3412.5, change24hPct: 0.6, fundingPct: 0.01 }],
    ['SOL', { symbol: 'SOL', price: 241.3, change24hPct: -2.1, fundingPct: 0.01 }],
    ['HYPE', { symbol: 'HYPE', price: 41.2, change24hPct: 3.1, fundingPct: 0.012 }],
    ['BNB', { symbol: 'BNB', price: 702.4, change24hPct: 0.3, fundingPct: 0.005 }],
    ['DOGE', { symbol: 'DOGE', price: 0.3812, change24hPct: -1.4, fundingPct: 0.01 }],
  ]);
  private book = new Map<string, Position>([
    ['SOL', { symbol: 'SOL', side: 'long', size: 12, entry: 231.0, mark: 241.3, leverage: 3, liqPrice: 168.2 }],
  ]);
  readonly fills: Fill[] = [];

  constructor(private readonly drift = 0) {}

  async getQuote(symbol: string): Promise<Quote | null> {
    const q = this.quotes.get(symbol);
    if (!q) return null;
    if (this.drift) q.price = q.price * (1 + (Math.random() - 0.5) * this.drift);
    return { ...q };
  }

  /** Test/demo helper to move a price. */
  setPrice(symbol: string, price: number): void {
    const q = this.quotes.get(symbol);
    if (q) q.price = price;
  }

  private mark(p: Position): Position {
    const mark = this.quotes.get(p.symbol)?.price ?? p.mark;
    const dir = p.side === 'long' ? 1 : -1;
    const pnl = (mark - p.entry) * p.size * dir;
    const margin = (p.size * p.entry) / (p.leverage ?? 1);
    return { ...p, mark, unrealizedPnl: pnl, pnlPct: (pnl / margin) * 100 };
  }

  async getPositions(): Promise<Position[]> {
    return [...this.book.values()].map((p) => this.mark(p));
  }

  async getPosition(symbol: string): Promise<Position | null> {
    const p = this.book.get(symbol);
    return p ? this.mark(p) : null;
  }

  async reduce(symbol: string, fraction: number): Promise<Fill> {
    const p = this.book.get(symbol);
    if (!p) return this.record({ ok: false, symbol, side: 'SELL', qty: 0, venue: this.venue, error: 'no open position' });
    const qty = Number((p.size * Math.min(1, fraction)).toFixed(3));
    const price = this.quotes.get(symbol)?.price ?? p.mark;
    p.size = Number((p.size - qty).toFixed(3));
    if (p.size <= 0) this.book.delete(symbol);
    return this.record({ ok: true, symbol, side: p.side === 'long' ? 'SELL' : 'BUY', qty, avgPrice: price, orderId: `mock-${this.fills.length + 1}`, venue: this.venue });
  }

  async open(symbol: string, side: Side, notionalUsd: number): Promise<Fill> {
    const q = this.quotes.get(symbol);
    if (!q) return this.record({ ok: false, symbol, side: side === 'long' ? 'BUY' : 'SELL', qty: 0, venue: this.venue, error: 'unknown symbol' });
    const qty = Number((notionalUsd / q.price).toFixed(4));
    const existing = this.book.get(symbol);
    if (existing && existing.side === side) {
      const total = existing.size + qty;
      existing.entry = (existing.entry * existing.size + q.price * qty) / total;
      existing.size = total;
    } else {
      this.book.set(symbol, { symbol, side, size: qty, entry: q.price, mark: q.price, leverage: 3, liqPrice: side === 'long' ? q.price * 0.7 : q.price * 1.3 });
    }
    return this.record({ ok: true, symbol, side: side === 'long' ? 'BUY' : 'SELL', qty, avgPrice: q.price, orderId: `mock-${this.fills.length + 1}`, venue: this.venue });
  }

  private record(f: Fill): Fill {
    this.fills.push(f);
    return f;
  }
}
