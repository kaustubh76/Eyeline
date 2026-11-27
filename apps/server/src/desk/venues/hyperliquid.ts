import type { Book, FundingPrint, LotRule, PerpTicker, VenueFeed } from '../types.js';
import { Cached, nextHour, num, perCoin, postJson, type FeedOptions } from './common.js';

type Meta = [{ universe: { name: string; szDecimals: number; maxLeverage?: number; isDelisted?: boolean }[] }, { funding?: string; markPx?: string; oraclePx?: string; openInterest?: string; dayNtlVlm?: string; impactPxs?: [string, string] | null }[]];
type VenueRate = { fundingRate: string; nextFundingTime: number; fundingIntervalHours: number } | null;
/** [coin, [[venue, rate | null], ...]]; venues seen live: "BinPerp", "HlPerp", "BybitPerp". */
export type Predicted = [string, [string, VenueRate][]][];

/** "kPEPE" -> PEPE x1000; everything else is itself. */
export function hlCoin(name: string): { coin: string; mult: number } {
  const m = /^k([A-Z][A-Z0-9]*)$/.exec(name);
  return m ? { coin: m[1]!, mult: 1000 } : { coin: name, mult: 1 };
}

/**
 * Hyperliquid's public info API (mainnet, read-only). Its `predictedFundings`
 * also carries Binance's and Bybit's next funding with their interval hours,
 * which is how EYELINE sees Binance funding where binance.com is unreachable.
 */
export class HlPublic {
  readonly base: string;
  private readonly now: () => number;
  readonly meta: Cached<Meta>;
  readonly predicted: Cached<Predicted>;

  constructor(readonly o: FeedOptions = {}) {
    this.base = o.base ?? 'https://api.hyperliquid.xyz';
    this.now = o.now ?? Date.now;
    this.meta = new Cached(10_000, () => this.info<Meta>({ type: 'metaAndAssetCtxs' }), this.now);
    this.predicted = new Cached(20_000, () => this.info<Predicted>({ type: 'predictedFundings' }), this.now);
  }

  info<T>(body: Record<string, unknown>): Promise<T> {
    return postJson<T>(`${this.base}/info`, body, this.o);
  }

  /** One venue's predicted funding from `predictedFundings`, by coin (per-coin symbols). */
  async venueRates(venue: 'BinPerp' | 'BybitPerp' | 'HlPerp'): Promise<Map<string, { rate: number; intervalH: number; nextAt: number; name: string }>> {
    const out = new Map<string, { rate: number; intervalH: number; nextAt: number; name: string }>();
    for (const [name, venues] of await this.predicted.get()) {
      const v = venues.find(([n]) => n === venue)?.[1];
      const rate = num(v?.fundingRate);
      if (!v || rate === undefined) continue;
      out.set(hlCoin(name).coin, { rate, intervalH: v.fundingIntervalHours || 8, nextAt: v.nextFundingTime, name });
    }
    return out;
  }
}

/** Hyperliquid perps, public mainnet data. Funding is paid every hour. */
export class HyperliquidFeed implements VenueFeed {
  readonly id = 'hyperliquid' as const;
  private readonly now: () => number;
  private markets = new Map<string, { market: string; mult: number; szDecimals: number }>();

  constructor(readonly hl: HlPublic = new HlPublic()) {
    this.now = hl.o.now ?? Date.now;
  }

  async tickers(): Promise<PerpTicker[]> {
    const [meta, ctxs] = await this.hl.meta.get();
    const predicted = await this.hl.venueRates('HlPerp').catch(() => new Map<string, { nextAt: number }>());
    const at = this.now();
    const out: PerpTicker[] = [];
    meta.universe.forEach((u, i) => {
      const c = ctxs[i];
      const rate = num(c?.funding);
      if (u.isDelisted || !c || rate === undefined) return;
      const { coin, mult } = hlCoin(u.name);
      this.markets.set(coin, { market: u.name, mult, szDecimals: u.szDecimals });
      const mark = num(c.markPx);
      const oracle = num(c.oraclePx) ?? mark;
      const [bid, ask] = (c.impactPxs ?? []).map((x) => num(x));
      out.push({
        venue: 'hyperliquid',
        symbol: coin,
        market: u.name,
        mult,
        mark: mark && mark / mult,
        bid: bid && bid / mult,
        ask: ask && ask / mult,
        rate,
        intervalH: 1,
        nextAt: predicted.get(coin)?.nextAt ?? nextHour(at),
        oiUsd: (num(c.openInterest) ?? 0) * (oracle ?? 0) || undefined,
        vol24hUsd: num(c.dayNtlVlm),
        at,
        source: 'Hyperliquid',
      });
    });
    return out;
  }

  private async market(symbol: string) {
    if (!this.markets.has(symbol)) await this.tickers();
    const m = this.markets.get(symbol);
    if (!m) throw new Error(`${symbol} is not listed on Hyperliquid`);
    return m;
  }

  async book(symbol: string): Promise<Book> {
    const { market, mult } = await this.market(symbol);
    const r = await this.hl.info<{ levels: [{ px: string; sz: string }[], { px: string; sz: string }[]] }>({ type: 'l2Book', coin: market });
    const side = (l: { px: string; sz: string }[]) => perCoin(l.map((x) => [x.px, x.sz] as [string, string]), mult);
    return { venue: 'hyperliquid', symbol, bids: side(r.levels[0]), asks: side(r.levels[1]), at: this.now() };
  }

  async lot(symbol: string): Promise<LotRule | null> {
    const m = await this.market(symbol).catch(() => null);
    if (!m) return null;
    const step = 10 ** -m.szDecimals * m.mult;
    return { step, min: step, minNotionalUsd: 10 };
  }

  async fundingHistory(symbol: string, fromMs: number, toMs: number): Promise<FundingPrint[]> {
    const { market } = await this.market(symbol);
    const out: FundingPrint[] = [];
    let start = Math.floor(fromMs) + 1;
    for (let page = 0; page < 10 && start <= toMs; page++) {
      const r = await this.hl.info<{ fundingRate: string; time: number }[]>({ type: 'fundingHistory', coin: market, startTime: start, endTime: Math.floor(toMs) });
      for (const x of r) {
        const rate = num(x.fundingRate);
        if (rate !== undefined && x.time > fromMs && x.time <= toMs) out.push({ at: x.time, rate });
      }
      if (r.length < 500) break;
      start = r[r.length - 1]!.time + 1;
    }
    return out.sort((a, b) => a.at - b.at);
  }
}
