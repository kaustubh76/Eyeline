import { createHmac } from 'node:crypto';
import { toPerpSymbol, type Position, type Quote, type Side } from '@eyeline/conversation-kit';
import type { Exchange, Fill } from './types.js';

export interface BinanceOptions {
  apiKey: string;
  apiSecret: string;
  /** Account base URL. Must be the futures testnet. */
  accountBase: string;
  /** Public market-data base URL (mainnet prices for conversation context). */
  publicBase: string;
  maxNotionalUsd: number;
  fetchImpl?: typeof fetch;
}

const TESTNET_HOST = 'testnet.binancefuture.com';

interface PositionRisk {
  symbol: string;
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  unRealizedProfit: string;
  liquidationPrice: string;
  leverage?: string;
}

/**
 * Binance USDⓈ-M Futures. Quotes come from the public mainnet API (what the
 * market really is); the account, positions and orders are on the futures
 * TESTNET only. Mainnet trading is not supported by design.
 */
export class BinanceFutures implements Exchange {
  readonly venue = 'Binance Futures testnet';
  private readonly f: typeof fetch;
  private stepCache = new Map<string, number>();
  private quoteCache = new Map<string, { at: number; q: Quote }>();

  constructor(private readonly o: BinanceOptions) {
    if (!new URL(o.accountBase).host.endsWith(TESTNET_HOST)) {
      throw new Error(`Refusing to trade on ${o.accountBase}: EYELINE only trades on the Binance futures testnet.`);
    }
    this.f = o.fetchImpl ?? fetch;
  }

  /* ------------------------------ public ------------------------------ */

  private async getJson<T>(base: string, path: string, params: Record<string, string> = {}): Promise<T> {
    const qs = new URLSearchParams(params).toString();
    const res = await this.f(`${base}${path}${qs ? `?${qs}` : ''}`);
    if (!res.ok) throw new Error(`${path} ${res.status}`);
    return (await res.json()) as T;
  }

  async getQuote(symbol: string): Promise<Quote | null> {
    const cached = this.quoteCache.get(symbol);
    if (cached && Date.now() - cached.at < 3000) return cached.q;
    const perp = toPerpSymbol(symbol);
    const tryBase = async (base: string) => {
      const [t, p] = await Promise.all([
        this.getJson<{ lastPrice: string; priceChangePercent: string }>(base, '/fapi/v1/ticker/24hr', { symbol: perp }),
        this.getJson<{ lastFundingRate: string }>(base, '/fapi/v1/premiumIndex', { symbol: perp }),
      ]);
      const mult = perp.startsWith('1000') ? 1 / 1000 : 1;
      return {
        symbol,
        price: Number(t.lastPrice) * mult,
        change24hPct: Number(t.priceChangePercent),
        fundingPct: Number(p.lastFundingRate) * 100,
      } satisfies Quote;
    };
    try {
      const q = await tryBase(this.o.publicBase).catch(() => tryBase(this.o.accountBase));
      this.quoteCache.set(symbol, { at: Date.now(), q });
      return q;
    } catch {
      return null;
    }
  }

  /* ------------------------------ signed ------------------------------ */

  private async signed<T>(method: 'GET' | 'POST', path: string, params: Record<string, string | number | boolean>): Promise<T> {
    const all = { ...params, timestamp: Date.now(), recvWindow: 5000 };
    const qs = new URLSearchParams(Object.entries(all).map(([k, v]) => [k, String(v)])).toString();
    const sig = createHmac('sha256', this.o.apiSecret).update(qs).digest('hex');
    const url = `${this.o.accountBase}${path}?${qs}&signature=${sig}`;
    const res = await this.f(url, { method, headers: { 'X-MBX-APIKEY': this.o.apiKey } });
    const body = (await res.json()) as T & { code?: number; msg?: string };
    if (!res.ok || (typeof body.code === 'number' && body.code < 0)) {
      throw new Error(`Binance ${path}: ${body.msg ?? res.status}`);
    }
    return body;
  }

  async getPositions(): Promise<Position[]> {
    const rows = await this.signed<PositionRisk[]>('GET', '/fapi/v2/positionRisk', {});
    return rows
      .map((r) => toPosition(r))
      .filter((p): p is Position => p !== null);
  }

  async getPosition(symbol: string): Promise<Position | null> {
    const perp = toPerpSymbol(symbol);
    const rows = await this.signed<PositionRisk[]>('GET', '/fapi/v2/positionRisk', { symbol: perp });
    const row = rows.find((r) => r.symbol === perp);
    return row ? toPosition(row) : null;
  }

  private async stepSize(perp: string): Promise<number> {
    const hit = this.stepCache.get(perp);
    if (hit) return hit;
    const info = await this.getJson<{ symbols: { symbol: string; filters: { filterType: string; stepSize?: string }[] }[] }>(
      this.o.accountBase,
      '/fapi/v1/exchangeInfo',
    );
    for (const s of info.symbols) {
      const lot = s.filters.find((x) => x.filterType === 'MARKET_LOT_SIZE') ?? s.filters.find((x) => x.filterType === 'LOT_SIZE');
      if (lot?.stepSize) this.stepCache.set(s.symbol, Number(lot.stepSize));
    }
    return this.stepCache.get(perp) ?? 0.001;
  }

  async reduce(symbol: string, fraction: number): Promise<Fill> {
    const perp = toPerpSymbol(symbol);
    try {
      const pos = await this.getPosition(symbol);
      if (!pos) return { ok: false, symbol, side: 'SELL', qty: 0, venue: this.venue, error: 'no open position' };
      const step = await this.stepSize(perp);
      const qty = roundStep(pos.size * Math.min(1, Math.max(0, fraction)), step);
      if (qty <= 0) return { ok: false, symbol, side: 'SELL', qty: 0, venue: this.venue, error: 'size too small' };
      const side = pos.side === 'long' ? 'SELL' : 'BUY';
      const r = await this.signed<{ orderId: number; avgPrice?: string }>('POST', '/fapi/v1/order', {
        symbol: perp,
        side,
        type: 'MARKET',
        quantity: qty,
        reduceOnly: true,
        newOrderRespType: 'RESULT',
      });
      return { ok: true, symbol, side, qty, avgPrice: r.avgPrice ? Number(r.avgPrice) : pos.mark, orderId: r.orderId, venue: this.venue };
    } catch (e) {
      return { ok: false, symbol, side: 'SELL', qty: 0, venue: this.venue, error: (e as Error).message };
    }
  }

  async open(symbol: string, side: Side, notionalUsd: number, stop?: number): Promise<Fill> {
    const perp = toPerpSymbol(symbol);
    const orderSide = side === 'long' ? 'BUY' : 'SELL';
    try {
      const notional = Math.min(notionalUsd, this.o.maxNotionalUsd);
      const [quote, step] = await Promise.all([this.getQuote(symbol), this.stepSize(perp)]);
      if (!quote) throw new Error('no price');
      const priceInContract = perp.startsWith('1000') ? quote.price * 1000 : quote.price;
      const qty = roundStep(notional / priceInContract, step);
      if (qty <= 0) throw new Error('size too small');
      const r = await this.signed<{ orderId: number; avgPrice?: string }>('POST', '/fapi/v1/order', {
        symbol: perp,
        side: orderSide,
        type: 'MARKET',
        quantity: qty,
        newOrderRespType: 'RESULT',
      });
      if (stop) {
        await this.signed('POST', '/fapi/v1/order', {
          symbol: perp,
          side: side === 'long' ? 'SELL' : 'BUY',
          type: 'STOP_MARKET',
          stopPrice: stop,
          closePosition: true,
          workingType: 'MARK_PRICE',
        }).catch(() => undefined);
      }
      return { ok: true, symbol, side: orderSide, qty, avgPrice: r.avgPrice ? Number(r.avgPrice) : quote.price, orderId: r.orderId, venue: this.venue };
    } catch (e) {
      return { ok: false, symbol, side: orderSide, qty: 0, venue: this.venue, error: (e as Error).message };
    }
  }
}

export function roundStep(qty: number, step: number): number {
  if (step <= 0) return qty;
  const decimals = Math.max(0, Math.round(-Math.log10(step)));
  return Number((Math.floor(qty / step + 1e-9) * step).toFixed(decimals));
}

function toPosition(r: PositionRisk): Position | null {
  const amt = Number(r.positionAmt);
  if (!amt) return null;
  const symbol = r.symbol.replace(/^1000/, '').replace(/USDT$/, '');
  const entry = Number(r.entryPrice);
  const mark = Number(r.markPrice);
  const leverage = r.leverage ? Number(r.leverage) : undefined;
  const pnl = Number(r.unRealizedProfit);
  const margin = leverage ? (Math.abs(amt) * entry) / leverage : Math.abs(amt) * entry;
  const liq = Number(r.liquidationPrice);
  return {
    symbol,
    side: amt > 0 ? 'long' : 'short',
    size: Math.abs(amt),
    entry,
    mark,
    leverage,
    liqPrice: liq > 0 ? liq : undefined,
    unrealizedPnl: pnl,
    pnlPct: margin > 0 ? (pnl / margin) * 100 : undefined,
  };
}
