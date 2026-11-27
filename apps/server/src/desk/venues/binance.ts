import type { Book, FundingPrint, LotRule, PerpTicker, VenueFeed } from '../types.js';
import { Cached, getJson, num, perCoin, splitMultiplier, type FeedOptions } from './common.js';
import type { HlPublic } from './hyperliquid.js';

interface Premium {
  symbol: string;
  markPrice: string;
  lastFundingRate: string;
  nextFundingTime: number;
}

/**
 * Binance USDⓈ-M perpetuals. Direct public data when fapi.binance.com answers;
 * where it doesn't (DNS-sinkholed on some networks), funding comes from
 * Hyperliquid's `predictedFundings`, labelled as such and without prices, so
 * Binance shows on the board but is never offered as a leg without a book.
 * EYELINE never routes around a block: it uses only what answers.
 */
export class BinanceFeed implements VenueFeed {
  readonly id = 'binance' as const;
  private readonly base: string;
  private readonly now: () => number;
  /** Direct API considered down until this time after a failure. */
  private directDownUntil = 0;
  private markets = new Map<string, { market: string; mult: number }>();
  private readonly intervals: Cached<Map<string, number>>;
  private readonly lots: Cached<Map<string, LotRule>>;

  constructor(
    private readonly o: FeedOptions & { hl?: HlPublic; directRetryMs?: number } = {},
  ) {
    this.base = o.base ?? 'https://fapi.binance.com';
    this.now = o.now ?? Date.now;
    this.intervals = new Cached(3_600_000, async () => {
      const rows = await getJson<{ symbol: string; fundingIntervalHours: number }[]>(`${this.base}/fapi/v1/fundingInfo`, this.o, 3000);
      return new Map(rows.map((r) => [r.symbol, r.fundingIntervalHours]));
    }, this.now);
    this.lots = new Cached(3_600_000, () => this.loadLots(), this.now);
  }

  /** True while the direct API is known to be unreachable. */
  get viaHyperliquid(): boolean {
    return this.now() < this.directDownUntil;
  }

  static parse(market: string): { coin: string; mult: number } | null {
    if (!/^[A-Z0-9]+USDT$/.test(market)) return null;
    return splitMultiplier(market.slice(0, -4));
  }

  private async direct(): Promise<PerpTicker[]> {
    const [premium, books, intervals] = await Promise.all([
      getJson<Premium[]>(`${this.base}/fapi/v1/premiumIndex`, this.o, 3000),
      getJson<{ symbol: string; bidPrice: string; askPrice: string }[]>(`${this.base}/fapi/v1/ticker/bookTicker`, this.o, 3000),
      this.intervals.get().catch(() => new Map<string, number>()),
    ]);
    const bookOf = new Map(books.map((b) => [b.symbol, b]));
    const at = this.now();
    const out: PerpTicker[] = [];
    for (const p of premium) {
      const parsed = BinanceFeed.parse(p.symbol);
      const rate = num(p.lastFundingRate);
      if (!parsed || rate === undefined) continue;
      this.markets.set(parsed.coin, { market: p.symbol, mult: parsed.mult });
      const b = bookOf.get(p.symbol);
      const div = (v: unknown) => {
        const n = num(v);
        return n && n / parsed.mult;
      };
      out.push({
        venue: 'binance',
        symbol: parsed.coin,
        market: p.symbol,
        mult: parsed.mult,
        mark: div(p.markPrice),
        bid: div(b?.bidPrice),
        ask: div(b?.askPrice),
        rate,
        intervalH: intervals.get(p.symbol) ?? 8,
        nextAt: p.nextFundingTime,
        at,
        source: 'Binance',
      });
    }
    return out;
  }

  private async viaHl(): Promise<PerpTicker[]> {
    if (!this.o.hl) throw new Error('Binance unreachable and no Hyperliquid fallback configured');
    const rates = await this.o.hl.venueRates('BinPerp');
    const at = this.now();
    return [...rates].map(([coin, r]) => ({
      venue: 'binance' as const,
      symbol: coin,
      market: `${coin}USDT`,
      mult: 1,
      rate: r.rate,
      intervalH: r.intervalH,
      nextAt: r.nextAt,
      at,
      source: 'Binance via Hyperliquid',
    }));
  }

  async tickers(): Promise<PerpTicker[]> {
    if (!this.viaHyperliquid) {
      try {
        return await this.direct();
      } catch (e) {
        this.directDownUntil = this.now() + (this.o.directRetryMs ?? 600_000);
        if (!this.o.hl) throw e;
      }
    }
    return this.viaHl();
  }

  private market(symbol: string) {
    return this.markets.get(symbol) ?? { market: `${symbol}USDT`, mult: 1 };
  }

  async book(symbol: string): Promise<Book> {
    if (this.viaHyperliquid) throw new Error('Binance order book unreachable from this network');
    const { market, mult } = this.market(symbol);
    const r = await getJson<{ bids: [string, string][]; asks: [string, string][] }>(`${this.base}/fapi/v1/depth?symbol=${market}&limit=50`, this.o, 3000);
    return { venue: 'binance', symbol, bids: perCoin(r.bids, mult), asks: perCoin(r.asks, mult), at: this.now() };
  }

  private async loadLots(): Promise<Map<string, LotRule>> {
    const r = await getJson<{ symbols: { symbol: string; filters: { filterType: string; stepSize?: string; minQty?: string; notional?: string }[] }[] }>(`${this.base}/fapi/v1/exchangeInfo`, this.o, 5000);
    const out = new Map<string, LotRule>();
    for (const s of r.symbols) {
      const lot = s.filters.find((f) => f.filterType === 'MARKET_LOT_SIZE') ?? s.filters.find((f) => f.filterType === 'LOT_SIZE');
      const step = num(lot?.stepSize);
      if (!step) continue;
      out.set(s.symbol, { step, min: num(lot?.minQty) ?? step, minNotionalUsd: num(s.filters.find((f) => f.filterType === 'MIN_NOTIONAL')?.notional) });
    }
    return out;
  }

  async lot(symbol: string): Promise<LotRule | null> {
    if (this.viaHyperliquid) return null;
    const { market, mult } = this.market(symbol);
    const l = (await this.lots.get().catch(() => null))?.get(market);
    return l ? { ...l, step: l.step * mult, min: l.min * mult } : null;
  }

  async fundingHistory(symbol: string, fromMs: number, toMs: number): Promise<FundingPrint[]> {
    const { market } = this.market(symbol);
    const r = await getJson<{ fundingRate: string; fundingTime: number }[]>(`${this.base}/fapi/v1/fundingRate?symbol=${market}&startTime=${Math.floor(fromMs) + 1}&endTime=${Math.floor(toMs)}&limit=1000`, this.o, 3000);
    return r.map((x) => ({ at: x.fundingTime, rate: Number(x.fundingRate) })).filter((x) => x.at > fromMs && x.at <= toMs && Number.isFinite(x.rate));
  }
}
