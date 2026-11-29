import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { VENUE_LABEL, type Book, type PerpTicker, type VenueFeed, type VenueId } from './types.js';

export interface VenueHealth {
  venue: VenueId;
  label: string;
  up: boolean;
  markets: number;
  /** Funding only (no prices/book), e.g. Binance via Hyperliquid. */
  fundingOnly: boolean;
  source?: string;
  lastOkAt?: number;
  lastError?: string;
}

export interface BoardOptions {
  pollMs?: number;
  /** A ticker older than this is not used for anything. */
  staleMs?: number;
  now?: () => number;
  log?: (m: string) => void;
  /** Append funding snapshots here (one JSON line per coin per snapshot). */
  historyDir?: string;
  historyEveryMs?: number;
}

interface FeedState {
  feed: VenueFeed;
  tickers: Map<string, PerpTicker>;
  failures: number;
  openUntil: number;
  lastOkAt?: number;
  lastError?: string;
  /** The last time its tickers or an order book failed to load. */
  failedAt?: number;
}

/**
 * Live funding board across venues: polls each venue's public data, skips a
 * failing venue with a growing back-off (like the quote chain), and keeps only
 * fresh numbers. Every number keeps its venue and timestamp.
 */
export class FundingBoard {
  private states = new Map<VenueId, FeedState>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private books = new Map<string, { at: number; p: Promise<Book> }>();
  private lastHistoryAt = 0;
  private refreshing: Promise<void> | null = null;
  /** DEMO ONLY: scales one coin's prices (desk demo's scripted shock); never set outside the demo. */
  private shocks = new Map<string, number>();

  constructor(
    feeds: VenueFeed[],
    private readonly o: BoardOptions = {},
  ) {
    for (const feed of feeds) this.states.set(feed.id, { feed, tickers: new Map(), failures: 0, openUntil: 0 });
  }

  private now() {
    return this.o.now?.() ?? Date.now();
  }

  feed(venue: VenueId): VenueFeed | undefined {
    return this.states.get(venue)?.feed;
  }

  venues(): VenueId[] {
    return [...this.states.keys()];
  }

  start(): Promise<void> {
    const first = this.refresh();
    this.timer ??= setInterval(() => void this.refresh(), this.o.pollMs ?? 30_000);
    this.timer.unref?.();
    return first;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Poll every venue that isn't backing off; never throws. */
  refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      const now = this.now();
      await Promise.all(
        [...this.states.values()].map(async (s) => {
          if (now < s.openUntil) return;
          try {
            const list = await s.feed.tickers();
            s.tickers = new Map(list.map((t) => [t.symbol, t]));
            s.failures = 0;
            s.lastOkAt = this.now();
            s.lastError = undefined;
          } catch (e) {
            s.failures++;
            s.failedAt = this.now();
            s.lastError = ((e as Error)?.message ?? String(e)).slice(0, 160);
            s.openUntil = this.now() + Math.min(600_000, 15_000 * 2 ** (s.failures - 1));
            if (s.failures === 1) this.o.log?.(`desk: ${VENUE_LABEL[s.feed.id]} unavailable (${s.lastError})`);
          }
        }),
      );
      this.maybeRecordHistory();
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private fresh(t: PerpTicker): boolean {
    return this.now() - t.at <= (this.o.staleMs ?? 120_000);
  }

  private shocked(t: PerpTicker): PerpTicker {
    const k = this.shocks.get(t.symbol);
    if (!k) return t;
    const m = (v?: number) => (v === undefined ? v : v * k);
    return { ...t, mark: m(t.mark), bid: m(t.bid), ask: m(t.ask) };
  }

  /** Fresh tickers for one coin across venues. */
  tickersFor(symbol: string): PerpTicker[] {
    const out: PerpTicker[] = [];
    for (const s of this.states.values()) {
      const t = s.tickers.get(symbol);
      if (t && this.fresh(t)) out.push(this.shocked(t));
    }
    return out;
  }

  ticker(venue: VenueId, symbol: string): PerpTicker | undefined {
    const t = this.states.get(venue)?.tickers.get(symbol);
    return t && this.fresh(t) ? this.shocked(t) : undefined;
  }

  /** Coin -> fresh tickers, for coins listed on at least `minVenues` venues. */
  bySymbol(minVenues = 2): Map<string, PerpTicker[]> {
    const all = new Map<string, PerpTicker[]>();
    for (const s of this.states.values()) {
      for (const t of s.tickers.values()) {
        if (!this.fresh(t)) continue;
        const list = all.get(t.symbol) ?? [];
        list.push(this.shocked(t));
        all.set(t.symbol, list);
      }
    }
    for (const [k, v] of all) if (v.length < minVenues) all.delete(k);
    return all;
  }

  health(): VenueHealth[] {
    return [...this.states.values()].map((s) => {
      const any = s.tickers.values().next().value as PerpTicker | undefined;
      const fresh = any ? this.fresh(any) : false;
      return {
        venue: s.feed.id,
        label: VENUE_LABEL[s.feed.id],
        up: fresh && s.failures === 0,
        markets: fresh ? s.tickers.size : 0,
        fundingOnly: Boolean(any && any.bid === undefined && any.mark === undefined),
        source: any?.source,
        lastOkAt: s.lastOkAt,
        lastError: s.lastError,
      };
    });
  }

  /** Order book for one coin on one venue, cached for 5 s. */
  book(venue: VenueId, symbol: string): Promise<Book> {
    const key = `${venue}:${symbol}`;
    const hit = this.books.get(key);
    if (hit && this.now() - hit.at < 5_000) return hit.p.then((b) => this.shockBook(b));
    const feed = this.states.get(venue)?.feed;
    if (!feed) return Promise.reject(new Error(`no feed for ${venue}`));
    const p = feed.book(symbol);
    this.books.set(key, { at: this.now(), p });
    p.catch(() => {
      this.books.delete(key);
      const s = this.states.get(venue);
      if (s) s.failedAt = this.now();
    });
    return p.then((b) => this.shockBook(b));
  }

  private shockBook(b: Book): Book {
    const k = this.shocks.get(b.symbol);
    if (!k) return b;
    return { ...b, bids: b.bids.map(([p, q]) => [p * k, q]), asks: b.asks.map(([p, q]) => [p * k, q]) };
  }

  /** DEMO ONLY: multiply one coin's prices on every venue (1 clears it). */
  setDemoShock(symbol: string, factor: number): void {
    if (factor === 1) this.shocks.delete(symbol);
    else this.shocks.set(symbol, factor);
  }

  get demoShockActive(): boolean {
    return this.shocks.size > 0;
  }

  /** True when this venue's tickers or an order book failed to load within `withinMs`. */
  shaky(venue: VenueId, withinMs = 600_000): boolean {
    const at = this.states.get(venue)?.failedAt;
    return at !== undefined && this.now() - at < withinMs;
  }

  /** DEMO ONLY: is this coin's price scripted right now? */
  isShocked(symbol: string): boolean {
    return this.shocks.has(symbol);
  }

  private maybeRecordHistory(): void {
    const dir = this.o.historyDir;
    const now = this.now();
    if (!dir || now - this.lastHistoryAt < (this.o.historyEveryMs ?? 600_000)) return;
    this.lastHistoryAt = now;
    const rows: string[] = [];
    for (const [symbol, list] of this.bySymbol(2)) {
      const v: Record<string, [number, number]> = {};
      for (const t of list) v[t.venue] = [t.rate, t.intervalH];
      rows.push(JSON.stringify({ t: now, s: symbol, v }));
    }
    if (!rows.length) return;
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, `${new Date(now).toISOString().slice(0, 10)}.jsonl`), `${rows.join('\n')}\n`);
    } catch (e) {
      this.o.log?.(`desk: could not record funding history (${(e as Error).message})`);
    }
  }
}
