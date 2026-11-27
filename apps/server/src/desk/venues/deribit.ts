import type { Book, FundingPrint, LotRule, PerpTicker, VenueFeed } from '../types.js';
import { Cached, getJson, nextHour, num, perCoin, type FeedOptions } from './common.js';

interface Summary {
  instrument_name: string;
  mark_price?: number;
  bid_price?: number | null;
  ask_price?: number | null;
  funding_8h?: number;
  open_interest?: number;
  volume_usd?: number;
}

interface Instrument {
  instrument_name: string;
  min_trade_amount: number;
  contract_size: number;
  taker_commission?: number;
  is_active?: boolean;
}

/** "1000PEPE_USDC-PERPETUAL" -> PEPE x1000; only linear USDC perpetuals are used. */
export function deribitCoin(name: string): { coin: string; mult: number } | null {
  const m = /^(1000000|10000|1000)?([A-Z][A-Z0-9]*)_USDC-PERPETUAL$/.exec(name);
  return m ? { coin: m[2]!, mult: m[1] ? Number(m[1]) : 1 } : null;
}

/**
 * Deribit (Coinbase's derivatives venue) linear USDC perpetuals, public data.
 * Funding accrues continuously and is realized hourly; `funding_8h` is the
 * trailing 8-hour rate, used as the 8-hour-equivalent here.
 */
export class DeribitFeed implements VenueFeed {
  readonly id = 'deribit' as const;
  private readonly base: string;
  private readonly now: () => number;
  private markets = new Map<string, { market: string; mult: number }>();
  private readonly instruments: Cached<Map<string, Instrument>>;

  constructor(private readonly o: FeedOptions = {}) {
    this.base = o.base ?? 'https://www.deribit.com';
    this.now = o.now ?? Date.now;
    this.instruments = new Cached(3_600_000, async () => {
      const r = await this.rpc<Instrument[]>('public/get_instruments?currency=USDC&kind=future');
      return new Map(r.map((i) => [i.instrument_name, i]));
    }, this.now);
  }

  private async rpc<T>(path: string): Promise<T> {
    const r = await getJson<{ result?: T; error?: { message?: string } }>(`${this.base}/api/v2/${path}`, this.o);
    if (r.result === undefined) throw new Error(`Deribit ${path.split('?')[0]}: ${r.error?.message ?? 'no result'}`);
    return r.result;
  }

  async tickers(): Promise<PerpTicker[]> {
    const rows = await this.rpc<Summary[]>('public/get_book_summary_by_currency?currency=USDC&kind=future');
    const at = this.now();
    const out: PerpTicker[] = [];
    for (const s of rows) {
      const p = deribitCoin(s.instrument_name);
      const rate = num(s.funding_8h);
      if (!p || rate === undefined) continue;
      this.markets.set(p.coin, { market: s.instrument_name, mult: p.mult });
      const div = (v: unknown) => {
        const n = num(v);
        return n && n / p.mult;
      };
      const mark = num(s.mark_price);
      out.push({
        venue: 'deribit',
        symbol: p.coin,
        market: s.instrument_name,
        mult: p.mult,
        mark: div(mark),
        bid: div(s.bid_price),
        ask: div(s.ask_price),
        rate,
        intervalH: 8,
        nextAt: nextHour(at),
        continuous: true,
        oiUsd: (num(s.open_interest) ?? 0) * (mark ?? 0) || undefined,
        vol24hUsd: num(s.volume_usd),
        at,
        source: 'Deribit',
      });
    }
    return out;
  }

  market(symbol: string): { market: string; mult: number } {
    return this.markets.get(symbol) ?? { market: `${symbol}_USDC-PERPETUAL`, mult: 1 };
  }

  async book(symbol: string): Promise<Book> {
    const { market, mult } = this.market(symbol);
    const r = await this.rpc<{ bids: [number, number][]; asks: [number, number][] }>(`public/get_order_book?instrument_name=${market}&depth=50`);
    return { venue: 'deribit', symbol, bids: perCoin(r.bids, mult), asks: perCoin(r.asks, mult), at: this.now() };
  }

  async lot(symbol: string): Promise<LotRule | null> {
    const { market, mult } = this.market(symbol);
    const i = (await this.instruments.get()).get(market);
    if (!i) return null;
    const step = Math.max(i.contract_size, i.min_trade_amount) * mult;
    return { step, min: i.min_trade_amount * mult, taker: i.taker_commission };
  }

  async fundingHistory(symbol: string, fromMs: number, toMs: number): Promise<FundingPrint[]> {
    const { market } = this.market(symbol);
    const r = await this.rpc<{ timestamp: number; interest_1h: number }[]>(
      `public/get_funding_rate_history?instrument_name=${market}&start_timestamp=${Math.floor(fromMs) + 1}&end_timestamp=${Math.floor(toMs)}`,
    );
    return r.filter((x) => x.timestamp > fromMs && x.timestamp <= toMs && Number.isFinite(x.interest_1h)).map((x) => ({ at: x.timestamp, rate: x.interest_1h }));
  }
}
