import { venueSymbol } from '@eyeline/conversation-kit';
import { fetchJson, HttpError } from '../http.js';

/** What one venue knows about a coin right now. Prices are per coin. */
export interface PartialQuote {
  price?: number;
  change24hPct?: number;
  /** Percent per funding interval. */
  fundingPct?: number;
  fundingIntervalH?: number;
}

export interface MarketSource {
  readonly name: string;
  /** Short label shown on the lens ("Bybit"). */
  readonly label: string;
  /** Synthetic data (testnet, snapshot) is shown but never used for verdicts. */
  readonly synthetic: boolean;
  /** null = this venue doesn't list the coin; throws = the venue is unreachable. */
  quote(symbol: string): Promise<PartialQuote | null>;
}

export interface SourceOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** Binance USDⓈ-M futures public data (mainnet). Geo-blocked in some regions. */
export class BinanceFuturesSource implements MarketSource {
  readonly name = 'binance-futures';
  readonly label = 'Binance';
  readonly synthetic = false;
  private intervals: Map<string, number> | null = null;
  constructor(
    private readonly o: SourceOptions & { base?: string } = {},
  ) {}

  private get base() {
    return this.o.base ?? 'https://fapi.binance.com';
  }

  private async interval(id: string): Promise<number> {
    if (!this.intervals) {
      this.intervals = new Map();
      const rows = await fetchJson<{ symbol: string; fundingIntervalHours: number }[]>(`${this.base}/fapi/v1/fundingInfo`, this.o).catch(() => []);
      for (const r of rows) this.intervals.set(r.symbol, r.fundingIntervalHours);
    }
    return this.intervals.get(id) ?? 8;
  }

  async quote(symbol: string): Promise<PartialQuote | null> {
    const { id, mult } = venueSymbol(symbol, 'binance');
    try {
      const [t, p] = await Promise.all([
        fetchJson<{ lastPrice: string; priceChangePercent: string }>(`${this.base}/fapi/v1/ticker/24hr?symbol=${id}`, this.o),
        fetchJson<{ lastFundingRate: string }>(`${this.base}/fapi/v1/premiumIndex?symbol=${id}`, this.o),
      ]);
      const price = num(t.lastPrice);
      return {
        price: price !== undefined ? price / mult : undefined,
        change24hPct: num(t.priceChangePercent),
        fundingPct: num(p.lastFundingRate) !== undefined ? num(p.lastFundingRate)! * 100 : undefined,
        fundingIntervalH: await this.interval(id),
      };
    } catch (e) {
      if (e instanceof HttpError && e.status === 400) return null; // symbol not listed
      throw e;
    }
  }
}

/** Bybit linear perpetuals (public v5 market data). */
export class BybitSource implements MarketSource {
  readonly name = 'bybit';
  readonly label = 'Bybit';
  readonly synthetic = false;
  private intervals = new Map<string, number>();
  constructor(private readonly o: SourceOptions = {}) {}

  private async interval(id: string): Promise<number> {
    const hit = this.intervals.get(id);
    if (hit) return hit;
    const j = await fetchJson<{ result?: { list?: { fundingInterval?: number | string }[] } }>(
      `https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=${id}`,
      this.o,
    ).catch(() => null);
    const minutes = num(j?.result?.list?.[0]?.fundingInterval);
    const h = minutes ? minutes / 60 : 8;
    this.intervals.set(id, h);
    return h;
  }

  async quote(symbol: string): Promise<PartialQuote | null> {
    const { id, mult } = venueSymbol(symbol, 'bybit');
    const j = await fetchJson<{ retCode: number; result?: { list?: { lastPrice: string; price24hPcnt: string; fundingRate?: string }[] } }>(
      `https://api.bybit.com/v5/market/tickers?category=linear&symbol=${id}`,
      this.o,
    );
    const row = j.retCode === 0 ? j.result?.list?.[0] : undefined;
    if (!row) return null;
    const price = num(row.lastPrice);
    const chg = num(row.price24hPcnt);
    const f = num(row.fundingRate);
    return {
      price: price !== undefined ? price / mult : undefined,
      change24hPct: chg !== undefined ? chg * 100 : undefined,
      fundingPct: f !== undefined ? f * 100 : undefined,
      fundingIntervalH: f !== undefined ? await this.interval(id) : undefined,
    };
  }
}

/** Hyperliquid mainnet /info: one call returns every perp, so it is cached briefly. */
export class HyperliquidSource implements MarketSource {
  readonly name = 'hyperliquid';
  readonly label = 'Hyperliquid';
  readonly synthetic = false;
  private cache: { at: number; ctx: Map<string, { markPx?: string; prevDayPx?: string; funding?: string }> } | null = null;
  private inflight: Promise<void> | null = null;
  constructor(private readonly o: SourceOptions & { base?: string } = {}) {}

  private async load(): Promise<void> {
    const j = await fetchJson<[{ universe: { name: string }[] }, { markPx?: string; prevDayPx?: string; funding?: string }[]]>(
      `${this.o.base ?? 'https://api.hyperliquid.xyz'}/info`,
      { ...this.o, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'metaAndAssetCtxs' }) },
    );
    const ctx = new Map<string, { markPx?: string; prevDayPx?: string; funding?: string }>();
    j[0].universe.forEach((u, i) => ctx.set(u.name, j[1][i] ?? {}));
    this.cache = { at: Date.now(), ctx };
  }

  async quote(symbol: string): Promise<PartialQuote | null> {
    if (!this.cache || Date.now() - this.cache.at > 3000) {
      this.inflight ??= this.load().finally(() => (this.inflight = null));
      await this.inflight;
    }
    const { id, mult } = venueSymbol(symbol, 'hyperliquid');
    const c = this.cache?.ctx.get(id);
    if (!c) return null;
    const mark = num(c.markPx);
    const prev = num(c.prevDayPx);
    const f = num(c.funding);
    return {
      price: mark !== undefined ? mark / mult : undefined,
      change24hPct: mark !== undefined && prev ? (mark / prev - 1) * 100 : undefined,
      fundingPct: f !== undefined ? f * 100 : undefined,
      fundingIntervalH: 1,
    };
  }
}

/** Binance spot via the public market-data mirror (no funding). */
export class BinanceSpotSource implements MarketSource {
  readonly name = 'binance-spot';
  readonly label = 'Binance spot';
  readonly synthetic = false;
  constructor(private readonly o: SourceOptions = {}) {}

  async quote(symbol: string): Promise<PartialQuote | null> {
    const { id } = venueSymbol(symbol, 'spot');
    try {
      const t = await fetchJson<{ lastPrice: string; priceChangePercent: string }>(`https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${id}`, this.o);
      return { price: num(t.lastPrice), change24hPct: num(t.priceChangePercent) };
    } catch (e) {
      if (e instanceof HttpError && e.status === 400) return null;
      throw e;
    }
  }
}

/**
 * Binance futures TESTNET mark price. Its mark tracks the real index, but its
 * funding is a flat placeholder - so the whole source is marked synthetic.
 */
export class TestnetSource implements MarketSource {
  readonly name = 'binance-testnet';
  readonly label = 'testnet';
  readonly synthetic = true;
  constructor(private readonly o: SourceOptions & { base: string }) {}

  async quote(symbol: string): Promise<PartialQuote | null> {
    const { id, mult } = venueSymbol(symbol, 'binance');
    try {
      const p = await fetchJson<{ markPrice: string }>(`${this.o.base}/fapi/v1/premiumIndex?symbol=${id}`, this.o);
      const mark = num(p.markPrice);
      return mark !== undefined ? { price: mark / mult } : null;
    } catch (e) {
      if (e instanceof HttpError && e.status === 400) return null;
      throw e;
    }
  }
}

/**
 * Prices captured from Bybit on 2026-11-25 (price, 24h %, funding %/8h). Used
 * only offline (tests, demos without network) and always marked synthetic.
 */
export const SNAPSHOT_2026_11_25: Record<string, [number, number, number]> = {
  BTC: [59115.3, -2.68, 0.00137], ETH: [1657.46, -2.26, 0.01], SOL: [68.66, -3.99, 0.0098], BNB: [541.08, -2.57, 0.00143],
  XRP: [0.9141, -3.44, 0.00559], DOGE: [0.05453, -3.86, -0.00466], HYPE: [58.781, -7.2, 0.01], ARB: [0.10869, -4.74, 0.00296],
  OP: [0.06786, -3.95, 0.00108], AVAX: [6.485, -4.65, -0.00625], LINK: [8.735, -3.61, 0.00215], SUI: [0.6404, -4.79, -0.00917],
  APT: [0.3614, -5.47, 0.00428], PEPE: [0.000003, -1.13, 0.008], WIF: [0.1197, -4.55, 0.005], TIA: [0.3185, -5.94, 0.0018],
  INJ: [5.748, -7.34, -0.01498], NEAR: [2.834, -4.68, 0.01], ENA: [0.09677, -4.24, 0.00131], JUP: [0.2185, -7.3, 0.00167],
  TAO: [178.17, -6.06, 0.005], ADA: [0.1421, -4.89, -0.00296], DOT: [0.6474, -4.57, -0.00971], TRX: [0.3075, -0.84, -0.00539],
  LTC: [40.43, -2.46, 0.01], SEI: [0.0324, -4.48, -0.04053], AAVE: [92.84, -5.35, -0.0013], UNI: [4.605, -5.09, 0.01],
  PENDLE: [1.2282, -6.55, -0.0009], ONDO: [0.2732, -5.5, -0.00455], WLD: [0.2324, -3.21, -0.02815], XLM: [0.1223, -6.5, -0.03972],
};

export class SnapshotSource implements MarketSource {
  readonly name = 'snapshot';
  readonly label = 'snapshot';
  readonly synthetic = true;
  constructor(private readonly table: Record<string, [number, number, number]> = SNAPSHOT_2026_11_25) {}
  async quote(symbol: string): Promise<PartialQuote | null> {
    const row = this.table[symbol];
    return row ? { price: row[0], change24hPct: row[1], fundingPct: row[2], fundingIntervalH: 8 } : null;
  }
}

export function buildSources(names: string[], o: SourceOptions & { testnetBase?: string }): MarketSource[] {
  const out: MarketSource[] = [];
  for (const n of names) {
    if (n === 'binance-futures') out.push(new BinanceFuturesSource(o));
    else if (n === 'bybit') out.push(new BybitSource(o));
    else if (n === 'hyperliquid') out.push(new HyperliquidSource(o));
    else if (n === 'binance-spot') out.push(new BinanceSpotSource(o));
  }
  return out;
}
