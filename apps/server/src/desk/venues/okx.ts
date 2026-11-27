import type { Book, FundingPrint, LotRule, PerpTicker, VenueFeed } from '../types.js';
import { Cached, getJson, num, type FeedOptions } from './common.js';

type V5<T> = { code: string; msg?: string; data: T };

interface OkxTicker {
  instId: string;
  bidPx?: string;
  askPx?: string;
  volCcy24h?: string;
  last?: string;
}

interface OkxFunding {
  instId: string;
  fundingRate: string;
  fundingTime: string;
  nextFundingTime?: string;
}

interface OkxInstrument {
  instId: string;
  ctVal: string;
  lotSz: string;
  minSz: string;
  state?: string;
}

/** "SOL-USDT-SWAP" -> SOL. */
export function okxCoin(instId: string): string | null {
  const m = /^([A-Z0-9]+)-USDT-SWAP$/.exec(instId);
  return m ? m[1]! : null;
}

/**
 * OKX USDT-margined swaps, public data. Sizes are in contracts of `ctVal`
 * coins each; everything returned here is converted to coins. Unreachable
 * from the network this was built on: tested against OKX v5's documented
 * response shapes, and the board's breaker marks it down until it answers.
 */
export class OkxFeed implements VenueFeed {
  readonly id = 'okx' as const;
  private readonly base: string;
  private readonly now: () => number;
  private readonly instruments: Cached<Map<string, OkxInstrument>>;

  constructor(private readonly o: FeedOptions = {}) {
    this.base = o.base ?? 'https://www.okx.com';
    this.now = o.now ?? Date.now;
    this.instruments = new Cached(3_600_000, async () => {
      const r = await this.v5<OkxInstrument[]>('/api/v5/public/instruments?instType=SWAP');
      return new Map(r.map((i) => [i.instId, i]));
    }, this.now);
  }

  private async v5<T>(path: string): Promise<T> {
    const r = await getJson<V5<T>>(`${this.base}${path}`, this.o, 3000);
    if (r.code !== '0') throw new Error(`OKX ${path.split('?')[0]}: ${r.msg || r.code}`);
    return r.data;
  }

  async tickers(): Promise<PerpTicker[]> {
    const [tickers, marks, funding] = await Promise.all([
      this.v5<OkxTicker[]>('/api/v5/market/tickers?instType=SWAP'),
      this.v5<{ instId: string; markPx: string }[]>('/api/v5/public/mark-price?instType=SWAP'),
      this.v5<OkxFunding[]>('/api/v5/public/funding-rate?instId=ANY'),
    ]);
    const tick = new Map(tickers.map((t) => [t.instId, t]));
    const mark = new Map(marks.map((m) => [m.instId, num(m.markPx)]));
    const at = this.now();
    const out: PerpTicker[] = [];
    for (const f of funding) {
      const coin = okxCoin(f.instId);
      const rate = num(f.fundingRate);
      if (!coin || rate === undefined) continue;
      const t = tick.get(f.instId);
      const fundingTime = num(f.fundingTime);
      const next = num(f.nextFundingTime);
      const intervalH = fundingTime && next && next > fundingTime ? Math.round((next - fundingTime) / 3_600_000) : 8;
      out.push({
        venue: 'okx',
        symbol: coin,
        market: f.instId,
        mult: 1,
        mark: mark.get(f.instId),
        bid: num(t?.bidPx),
        ask: num(t?.askPx),
        rate,
        intervalH,
        nextAt: fundingTime,
        vol24hUsd: (num(t?.volCcy24h) ?? 0) * (num(t?.last) ?? 0) || undefined,
        at,
        source: 'OKX',
      });
    }
    return out;
  }

  private async ctVal(instId: string): Promise<number> {
    return num((await this.instruments.get()).get(instId)?.ctVal) ?? 1;
  }

  async book(symbol: string): Promise<Book> {
    const instId = `${symbol}-USDT-SWAP`;
    const [r, ct] = await Promise.all([this.v5<{ bids: string[][]; asks: string[][] }[]>(`/api/v5/market/books?instId=${instId}&sz=50`), this.ctVal(instId)]);
    const side = (l: string[][] | undefined) =>
      (l ?? []).map((x) => [Number(x[0]), Number(x[1]) * ct] as [number, number]).filter(([p, q]) => p > 0 && q > 0);
    return { venue: 'okx', symbol, bids: side(r[0]?.bids), asks: side(r[0]?.asks), at: this.now() };
  }

  async lot(symbol: string): Promise<LotRule | null> {
    const i = (await this.instruments.get()).get(`${symbol}-USDT-SWAP`);
    const ct = num(i?.ctVal);
    const lot = num(i?.lotSz);
    if (!i || !ct || !lot) return null;
    return { step: lot * ct, min: (num(i.minSz) ?? lot) * ct };
  }

  async fundingHistory(symbol: string, fromMs: number, toMs: number): Promise<FundingPrint[]> {
    const r = await this.v5<{ fundingTime: string; realizedRate?: string; fundingRate: string }[]>(
      `/api/v5/public/funding-rate-history?instId=${symbol}-USDT-SWAP&before=${Math.floor(fromMs)}&after=${Math.floor(toMs) + 1}&limit=100`,
    );
    return r
      .map((x) => ({ at: Number(x.fundingTime), rate: Number(x.realizedRate || x.fundingRate) }))
      .filter((x) => x.at > fromMs && x.at <= toMs && Number.isFinite(x.rate))
      .sort((a, b) => a.at - b.at);
  }
}
