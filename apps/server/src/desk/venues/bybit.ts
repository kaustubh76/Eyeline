import type { Book, FundingPrint, LotRule, PerpTicker, VenueFeed } from '../types.js';
import { Cached, getJson, num, perCoin, splitMultiplier, type FeedOptions } from './common.js';

interface BybitTicker {
  symbol: string;
  markPrice?: string;
  bid1Price?: string;
  ask1Price?: string;
  fundingRate?: string;
  fundingIntervalHour?: string;
  nextFundingTime?: string;
  openInterestValue?: string;
  turnover24h?: string;
}

interface BybitInstrument {
  symbol: string;
  status?: string;
  fundingInterval?: number;
  lotSizeFilter?: { qtyStep?: string; minOrderQty?: string; minNotionalValue?: string };
}

type V5<T> = { retCode: number; retMsg?: string; result: T };

/** Bybit USDT linear perpetuals, public mainnet data. */
export class BybitFeed implements VenueFeed {
  readonly id = 'bybit' as const;
  private readonly base: string;
  private readonly now: () => number;
  private markets = new Map<string, { market: string; mult: number }>();
  private readonly instruments: Cached<Map<string, BybitInstrument>>;

  constructor(private readonly o: FeedOptions = {}) {
    this.base = o.base ?? 'https://api.bybit.com';
    this.now = o.now ?? Date.now;
    this.instruments = new Cached(3_600_000, () => this.loadInstruments(), this.now);
  }

  private async v5<T>(path: string): Promise<T> {
    const r = await getJson<V5<T>>(`${this.base}${path}`, this.o);
    if (r.retCode !== 0) throw new Error(`Bybit ${path.split('?')[0]}: ${r.retMsg ?? r.retCode}`);
    return r.result;
  }

  /** "SOLUSDT" -> SOL; dated futures and USDC perps are skipped. */
  static parse(market: string): { coin: string; mult: number } | null {
    if (!/^[A-Z0-9]+USDT$/.test(market)) return null;
    return splitMultiplier(market.slice(0, -4));
  }

  async tickers(): Promise<PerpTicker[]> {
    const r = await this.v5<{ list: BybitTicker[] }>('/v5/market/tickers?category=linear');
    const at = this.now();
    const out: PerpTicker[] = [];
    for (const t of r.list) {
      const p = BybitFeed.parse(t.symbol);
      const rate = num(t.fundingRate);
      if (!p || rate === undefined) continue;
      this.markets.set(p.coin, { market: t.symbol, mult: p.mult });
      const mark = num(t.markPrice);
      const bid = num(t.bid1Price);
      const ask = num(t.ask1Price);
      out.push({
        venue: 'bybit',
        symbol: p.coin,
        market: t.symbol,
        mult: p.mult,
        mark: mark && mark / p.mult,
        bid: bid && bid / p.mult,
        ask: ask && ask / p.mult,
        rate,
        intervalH: num(t.fundingIntervalHour) ?? 8,
        nextAt: num(t.nextFundingTime),
        oiUsd: num(t.openInterestValue),
        vol24hUsd: num(t.turnover24h),
        at,
        source: 'Bybit',
      });
    }
    return out;
  }

  private market(symbol: string): { market: string; mult: number } {
    return this.markets.get(symbol) ?? { market: `${symbol}USDT`, mult: 1 };
  }

  async book(symbol: string): Promise<Book> {
    const { market, mult } = this.market(symbol);
    const r = await this.v5<{ b: [string, string][]; a: [string, string][] }>(`/v5/market/orderbook?category=linear&symbol=${market}&limit=50`);
    return { venue: 'bybit', symbol, bids: perCoin(r.b, mult), asks: perCoin(r.a, mult), at: this.now() };
  }

  private async loadInstruments(): Promise<Map<string, BybitInstrument>> {
    const out = new Map<string, BybitInstrument>();
    let cursor = '';
    for (let page = 0; page < 5; page++) {
      const r = await this.v5<{ list: BybitInstrument[]; nextPageCursor?: string }>(
        `/v5/market/instruments-info?category=linear&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      for (const i of r.list) out.set(i.symbol, i);
      if (!r.nextPageCursor) break;
      cursor = r.nextPageCursor;
    }
    return out;
  }

  async lot(symbol: string): Promise<LotRule | null> {
    const { market, mult } = this.market(symbol);
    const i = (await this.instruments.get()).get(market);
    const step = num(i?.lotSizeFilter?.qtyStep);
    if (!i || step === undefined) return null;
    return { step: step * mult, min: (num(i.lotSizeFilter?.minOrderQty) ?? step) * mult, minNotionalUsd: num(i.lotSizeFilter?.minNotionalValue) };
  }

  async fundingHistory(symbol: string, fromMs: number, toMs: number): Promise<FundingPrint[]> {
    const { market } = this.market(symbol);
    const r = await this.v5<{ list: { fundingRate: string; fundingRateTimestamp: string }[] }>(
      `/v5/market/funding/history?category=linear&symbol=${market}&startTime=${Math.floor(fromMs) + 1}&endTime=${Math.floor(toMs)}&limit=200`,
    );
    return r.list
      .map((x) => ({ at: Number(x.fundingRateTimestamp), rate: Number(x.fundingRate) }))
      .filter((x) => Number.isFinite(x.at) && Number.isFinite(x.rate) && x.at > fromMs && x.at <= toMs)
      .sort((a, b) => a.at - b.at);
  }

  /** From Bybit's mark-price candles (the price its liquidations run on), the finest that fit 1000 candles. */
  async markCross(symbol: string, px: number, dir: 'below' | 'above', fromMs: number, toMs: number): Promise<number | null> {
    const { market, mult } = this.market(symbol);
    const spanMin = Math.max(1, (toMs - fromMs) / 60_000);
    const interval = [1, 5, 15, 60, 240].find((m) => spanMin / m <= 1000) ?? 240;
    const r = await this.v5<{ list: [string, string, string, string, string][] }>(
      `/v5/market/mark-price-kline?category=linear&symbol=${market}&interval=${interval}&start=${Math.floor(fromMs)}&end=${Math.floor(toMs)}&limit=1000`,
    );
    const hits = r.list
      .map(([t, , high, low]) => ({ at: Number(t), high: Number(high) / mult, low: Number(low) / mult }))
      .filter((k) => Number.isFinite(k.at) && k.at + interval * 60_000 > fromMs && k.at <= toMs && (dir === 'below' ? k.low <= px : k.high >= px))
      .sort((a, b) => a.at - b.at);
    return hits.length ? Math.max(hits[0]!.at, fromMs) : null;
  }
}
