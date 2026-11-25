import { createHmac } from 'node:crypto';
import { fromPerpSymbol, toPerpSymbol, type Position, type Side } from '@eyeline/conversation-kit';
import { clockOffset, fetchJson, HttpError } from '../http.js';
import type { Exchange, Fill, OrderOptions, SelfCheck, StopResult } from './types.js';

/** Account endpoints EYELINE will ever sign requests for. Mainnet is not on the list. */
export const NON_MAINNET_HOSTS = ['testnet.binancefuture.com', 'demo-fapi.binance.com'];
export const TESTNET_CANDIDATES = ['https://testnet.binancefuture.com', 'https://demo-fapi.binance.com'];

export interface BinanceOptions {
  apiKey: string;
  apiSecret: string;
  /** Account base URL: futures testnet or demo trading. */
  accountBase: string;
  maxNotionalUsd: number;
  leverage?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface PositionRow {
  symbol: string;
  positionSide?: string;
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  unRealizedProfit: string;
  liquidationPrice: string;
  leverage?: string;
  notional?: string;
  positionInitialMargin?: string;
  initialMargin?: string;
}

interface SymbolFilters {
  step: number;
  minQty: number;
  tick: number;
  minNotional: number;
}

export function assertNonMainnet(base: string): void {
  const host = new URL(base).host;
  if (!NON_MAINNET_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
    throw new Error(`Refusing to trade on ${base}: EYELINE only signs orders for the Binance futures testnet / demo trading.`);
  }
}

/**
 * Binance USDⓈ-M Futures on the TESTNET (or demo trading). Positions and
 * orders only - market data for facts comes from real venues elsewhere.
 */
export class BinanceFutures implements Exchange {
  readonly venue: string;
  readonly label = 'testnet';
  readonly demo = false;
  private readonly f: typeof fetch;
  private timeOffset = 0;
  private dualSide: boolean | null = null;
  private filters = new Map<string, SymbolFilters>();
  private leverageSet = new Set<string>();
  private leverageOf = new Map<string, number>();

  constructor(private readonly o: BinanceOptions) {
    assertNonMainnet(o.accountBase);
    this.f = o.fetchImpl ?? fetch;
    this.venue = new URL(o.accountBase).host.startsWith('demo') ? 'Binance demo trading' : 'Binance Futures testnet';
  }

  /** Which non-mainnet base accepts these keys (testnet keys vs demo-trading keys). */
  static async detectBase(o: Omit<BinanceOptions, 'accountBase'>, candidates = TESTNET_CANDIDATES): Promise<string | null> {
    for (const base of candidates) {
      const ex = new BinanceFutures({ ...o, accountBase: base });
      try {
        await ex.syncTime();
        await ex.signed('GET', '/fapi/v2/balance', {});
        return base;
      } catch {
        /* try the next one */
      }
    }
    return null;
  }

  /* ------------------------------ plumbing ------------------------------ */

  private get base() {
    return this.o.accountBase;
  }

  private publicGet<T>(path: string): Promise<T> {
    return fetchJson<T>(`${this.base}${path}`, { timeoutMs: this.o.timeoutMs ?? 6000, fetchImpl: this.f });
  }

  async syncTime(): Promise<void> {
    this.timeOffset = await clockOffset(async () => (await this.publicGet<{ serverTime: number }>('/fapi/v1/time')).serverTime);
  }

  async signed<T>(method: 'GET' | 'POST' | 'DELETE', path: string, params: Record<string, string | number | boolean>, retried = false): Promise<T> {
    const all = { ...params, timestamp: Date.now() + this.timeOffset, recvWindow: 5000 };
    const qs = new URLSearchParams(Object.entries(all).map(([k, v]) => [k, String(v)])).toString();
    const sig = createHmac('sha256', this.o.apiSecret).update(qs).digest('hex');
    const url = `${this.base}${path}?${qs}&signature=${sig}`;
    try {
      const body = await fetchJson<T & { code?: number; msg?: string }>(url, {
        method,
        headers: { 'X-MBX-APIKEY': this.o.apiKey },
        timeoutMs: this.o.timeoutMs ?? 6000,
        fetchImpl: this.f,
      });
      if (body && typeof body === 'object' && typeof (body as { code?: number }).code === 'number' && (body as { code: number }).code < 0) {
        throw new HttpError(`Binance ${path}: ${(body as { msg?: string }).msg}`, 400, body);
      }
      return body;
    } catch (e) {
      const code = e instanceof HttpError ? (e.body as { code?: number } | undefined)?.code : undefined;
      if (code === -1021 && !retried) {
        await this.syncTime();
        return this.signed<T>(method, path, params, true);
      }
      throw e;
    }
  }

  private async isDualSide(): Promise<boolean> {
    if (this.dualSide === null) {
      const j = await this.signed<{ dualSidePosition: boolean }>('GET', '/fapi/v1/positionSide/dual', {}).catch(() => ({ dualSidePosition: false }));
      this.dualSide = Boolean(j.dualSidePosition);
    }
    return this.dualSide;
  }

  private async symbolFilters(perp: string): Promise<SymbolFilters> {
    const hit = this.filters.get(perp);
    if (hit) return hit;
    const info = await this.publicGet<{ symbols: { symbol: string; filters: Record<string, string>[] }[] }>('/fapi/v1/exchangeInfo');
    for (const s of info.symbols) {
      const by = (t: string) => s.filters.find((x) => x['filterType'] === t);
      const lot = by('MARKET_LOT_SIZE') ?? by('LOT_SIZE');
      this.filters.set(s.symbol, {
        step: Number(lot?.['stepSize'] ?? 0.001),
        minQty: Number(lot?.['minQty'] ?? 0),
        tick: Number(by('PRICE_FILTER')?.['tickSize'] ?? 0.01),
        minNotional: Number(by('MIN_NOTIONAL')?.['notional'] ?? 5),
      });
    }
    return this.filters.get(perp) ?? { step: 0.001, minQty: 0, tick: 0.01, minNotional: 5 };
  }

  private async markPrice(perp: string): Promise<number> {
    const p = await this.publicGet<{ markPrice: string }>(`/fapi/v1/premiumIndex?symbol=${perp}`);
    const mark = Number(p.markPrice);
    if (!Number.isFinite(mark) || mark <= 0) throw new Error('no mark price');
    return mark;
  }

  private async leverageFor(perp: string): Promise<number | undefined> {
    const hit = this.leverageOf.get(perp);
    if (hit) return hit;
    const rows = await this.signed<{ symbol: string; leverage: number | string }[]>('GET', '/fapi/v1/symbolConfig', { symbol: perp }).catch(() => []);
    const lev = Number(rows.find((r) => r.symbol === perp)?.leverage);
    if (Number.isFinite(lev) && lev > 0) this.leverageOf.set(perp, lev);
    return this.leverageOf.get(perp);
  }

  /* ------------------------------ account ------------------------------ */

  async selfCheck(): Promise<SelfCheck> {
    const lines: string[] = [];
    try {
      await this.syncTime();
      lines.push(`clock offset ${this.timeOffset} ms`);
      const bal = await this.signed<{ asset: string; availableBalance: string }[]>('GET', '/fapi/v2/balance', {});
      const usdt = bal.find((b) => b.asset === 'USDT');
      lines.push(`USDT available ${usdt ? Number(usdt.availableBalance).toFixed(2) : '0'}`);
      lines.push(`position mode ${(await this.isDualSide()) ? 'hedge' : 'one-way'}`);
      const pos = await this.getPositions();
      lines.push(`${pos.length} open position${pos.length === 1 ? '' : 's'}`);
      return { ok: true, lines, ...(Number(usdt?.availableBalance ?? 0) <= 0 ? { todo: 'get test USDT from the futures testnet faucet' } : {}) };
    } catch (e) {
      lines.push(`error: ${(e as Error).message}`);
      return { ok: false, lines };
    }
  }

  private async rows(symbol?: string): Promise<PositionRow[]> {
    const params: Record<string, string> = symbol ? { symbol } : {};
    try {
      return await this.signed<PositionRow[]>('GET', '/fapi/v3/positionRisk', params);
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return this.signed<PositionRow[]>('GET', '/fapi/v2/positionRisk', params);
      throw e;
    }
  }

  private async toPosition(r: PositionRow): Promise<Position | null> {
    const amt = Number(r.positionAmt);
    if (!amt) return null;
    const entry = Number(r.entryPrice);
    const mark = Number(r.markPrice);
    const pnl = Number(r.unRealizedProfit);
    let leverage = r.leverage ? Number(r.leverage) : await this.leverageFor(r.symbol);
    const im = Number(r.positionInitialMargin ?? r.initialMargin);
    if (!leverage && im > 0 && r.notional) leverage = Math.round(Math.abs(Number(r.notional)) / im);
    const margin = leverage ? (Math.abs(amt) * entry) / leverage : Math.abs(amt) * entry;
    const liq = Number(r.liquidationPrice);
    const side: Side = r.positionSide === 'LONG' ? 'long' : r.positionSide === 'SHORT' ? 'short' : amt > 0 ? 'long' : 'short';
    return {
      symbol: fromPerpSymbol(r.symbol),
      side,
      size: Math.abs(amt),
      entry,
      mark,
      leverage,
      liqPrice: liq > 0 ? liq : undefined,
      unrealizedPnl: pnl,
      pnlPct: margin > 0 ? (pnl / margin) * 100 : undefined,
    };
  }

  async getPositions(): Promise<Position[]> {
    const rows = await this.rows();
    const out = await Promise.all(rows.map((r) => this.toPosition(r)));
    return out.filter((p): p is Position => p !== null);
  }

  async getPosition(symbol: string): Promise<Position | null> {
    const perp = toPerpSymbol(symbol);
    const rows = (await this.rows(perp)).filter((r) => r.symbol === perp && Number(r.positionAmt) !== 0);
    rows.sort((a, b) => Math.abs(Number(b.positionAmt)) - Math.abs(Number(a.positionAmt)));
    return rows[0] ? this.toPosition(rows[0]) : null;
  }

  /* ------------------------------ actions ------------------------------ */

  async reduce(symbol: string, fraction: number, o: OrderOptions = {}): Promise<Fill> {
    const perp = toPerpSymbol(symbol);
    try {
      const pos = await this.getPosition(symbol);
      if (!pos) return { ok: false, symbol, side: 'SELL', qty: 0, venue: this.venue, error: 'no open position' };
      const side = pos.side === 'long' ? 'SELL' : 'BUY';
      const f = await this.symbolFilters(perp);
      const whole = fraction >= 0.999;
      const qty = whole ? pos.size : roundStep(pos.size * Math.min(1, Math.max(0, fraction)), f.step);
      if (qty <= 0 || qty < f.minQty) return { ok: false, symbol, side, qty: 0, venue: this.venue, error: 'size below the minimum lot' };
      const hedge = await this.isDualSide();
      const r = await this.signed<{ orderId: number; avgPrice?: string; executedQty?: string }>('POST', '/fapi/v1/order', {
        symbol: perp,
        side,
        type: 'MARKET',
        quantity: qty,
        newOrderRespType: 'RESULT',
        ...(hedge ? { positionSide: pos.side === 'long' ? 'LONG' : 'SHORT' } : { reduceOnly: true }),
        ...(o.clientOrderId ? { newClientOrderId: o.clientOrderId } : {}),
      });
      if (whole) await this.cancelStops(perp);
      const avg = Number(r.avgPrice);
      return { ok: true, symbol, side, qty: Number(r.executedQty) || qty, avgPrice: avg > 0 ? avg : pos.mark, orderId: r.orderId, clientOrderId: o.clientOrderId, venue: this.venue };
    } catch (e) {
      return { ok: false, symbol, side: 'SELL', qty: 0, venue: this.venue, error: shortError(e) };
    }
  }

  async open(symbol: string, side: Side, notionalUsd: number, stop?: number, o: OrderOptions = {}): Promise<Fill> {
    const perp = toPerpSymbol(symbol);
    const orderSide = side === 'long' ? 'BUY' : 'SELL';
    try {
      const notional = Math.min(notionalUsd, this.o.maxNotionalUsd);
      const [mark, f, hedge] = await Promise.all([this.markPrice(perp), this.symbolFilters(perp), this.isDualSide()]);
      const lev = this.o.leverage ?? 3;
      if (!this.leverageSet.has(perp)) {
        await this.signed('POST', '/fapi/v1/leverage', { symbol: perp, leverage: lev }).catch(() => undefined);
        this.leverageSet.add(perp);
        this.leverageOf.set(perp, lev);
      }
      let qty = roundStep(notional / mark, f.step);
      if (qty * mark < f.minNotional) qty = roundStep(f.minNotional / mark + f.step, f.step);
      if (qty * mark > this.o.maxNotionalUsd * 1.01) throw new Error(`venue minimum ${f.minNotional} USDT exceeds the cap`);
      if (qty <= 0 || qty < f.minQty) throw new Error('size below the minimum lot');
      const r = await this.signed<{ orderId: number; avgPrice?: string; executedQty?: string }>('POST', '/fapi/v1/order', {
        symbol: perp,
        side: orderSide,
        type: 'MARKET',
        quantity: qty,
        newOrderRespType: 'RESULT',
        ...(hedge ? { positionSide: side === 'long' ? 'LONG' : 'SHORT' } : {}),
        ...(o.clientOrderId ? { newClientOrderId: o.clientOrderId } : {}),
      });
      const avg = Number(r.avgPrice) > 0 ? Number(r.avgPrice) : mark;
      const stopResult = stop !== undefined ? await this.placeStop(perp, side, stop, avg, f.tick, hedge) : undefined;
      return {
        ok: true,
        symbol,
        side: orderSide,
        qty: Number(r.executedQty) || qty,
        avgPrice: avg,
        orderId: r.orderId,
        clientOrderId: o.clientOrderId,
        venue: this.venue,
        stop: stopResult,
        notionalUsd: qty * avg,
        leverage: lev,
      };
    } catch (e) {
      return { ok: false, symbol, side: orderSide, qty: 0, venue: this.venue, error: shortError(e) };
    }
  }

  /** Protective stop for the whole position. Algo Order API first (current), legacy endpoint second. */
  private async placeStop(perp: string, side: Side, stop: number, price: number, tick: number, hedge: boolean): Promise<StopResult> {
    if ((side === 'long' && stop >= price) || (side === 'short' && stop <= price)) {
      return { requested: stop, placed: false, error: `stop is on the wrong side of ${price}` };
    }
    const trigger = roundStep(stop, tick);
    const common = {
      symbol: perp,
      side: side === 'long' ? 'SELL' : 'BUY',
      type: 'STOP_MARKET',
      closePosition: true,
      workingType: 'MARK_PRICE',
      ...(hedge ? { positionSide: side === 'long' ? 'LONG' : 'SHORT' } : {}),
    };
    try {
      const r = await this.signed<{ algoId?: number }>('POST', '/fapi/v1/algoOrder', { algoType: 'CONDITIONAL', triggerPrice: trigger, ...common });
      return { requested: trigger, placed: true, id: r.algoId };
    } catch (algoErr) {
      try {
        const r = await this.signed<{ orderId?: number }>('POST', '/fapi/v1/order', { stopPrice: trigger, ...common });
        return { requested: trigger, placed: true, id: r.orderId };
      } catch (legacyErr) {
        return { requested: trigger, placed: false, error: shortError(legacyErr ?? algoErr) };
      }
    }
  }

  /** After a full close, a closePosition stop has nothing left to protect. */
  private async cancelStops(perp: string): Promise<void> {
    await this.signed('DELETE', '/fapi/v1/algoOpenOrders', { symbol: perp }).catch(() => undefined);
    await this.signed('DELETE', '/fapi/v1/allOpenOrders', { symbol: perp }).catch(() => undefined);
  }
}

export function roundStep(qty: number, step: number): number {
  if (step <= 0) return qty;
  const decimals = Math.max(0, Math.round(-Math.log10(step)));
  return Number((Math.floor(qty / step + 1e-9) * step).toFixed(decimals));
}

function shortError(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  return m.replace(/^.*?Binance \/fapi\/v\d\/[a-zA-Z]+:\s*/, '').replace(/^[a-z.-]+\/fapi\/v\d\/[a-zA-Z]+:\s*/, '').slice(0, 80);
}
