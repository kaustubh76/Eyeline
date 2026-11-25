import { createHmac } from 'node:crypto';
import { ASSETS, venueSymbol, type Position, type Side } from '@eyeline/conversation-kit';
import { clockOffset, fetchJson, HttpError, sleep } from '../http.js';
import { roundStep } from './binance.js';
import type { Exchange, Fill, OrderOptions, SelfCheck, StopResult } from './types.js';

/** Account endpoints EYELINE will ever sign Bybit requests for. Mainnet is not on the list. */
export const BYBIT_NON_MAINNET_HOSTS = ['api-testnet.bybit.com', 'api-demo.bybit.com'];
export const BYBIT_TESTNET_BASE = 'https://api-testnet.bybit.com';
const RECV_WINDOW = '5000';

export interface BybitOptions {
  apiKey: string;
  apiSecret: string;
  /** Bybit testnet (default) or demo trading. Anything else throws. */
  base?: string;
  maxNotionalUsd: number;
  leverage?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Delay between fill lookups after a market order (tests use 0). */
  fillPollMs?: number;
}

interface Envelope<T> {
  retCode: number;
  retMsg: string;
  result: T;
  time?: number;
}

interface PositionRow {
  symbol: string;
  side: 'Buy' | 'Sell' | '';
  size: string;
  avgPrice: string;
  markPrice: string;
  liqPrice: string;
  leverage: string;
  unrealisedPnl: string;
  positionIM?: string;
  positionIdx: number;
}

interface OrderRow {
  orderId: string;
  orderLinkId?: string;
  orderStatus?: string;
  avgPrice?: string;
  cumExecQty?: string;
}

interface Instrument {
  qtyStep: number;
  minQty: number;
  minNotional: number;
  tick: number;
  maxLeverage: number;
}

export class BybitError extends Error {
  constructor(
    message: string,
    readonly retCode: number,
  ) {
    super(message);
  }
}

export function assertBybitNonMainnet(base: string): void {
  const u = new URL(base);
  if (u.protocol !== 'https:' || !BYBIT_NON_MAINNET_HOSTS.includes(u.host)) {
    throw new Error(`Refusing to trade on ${base}: EYELINE only signs Bybit orders for the testnet / demo trading.`);
  }
}

/** Bybit's orderLinkId allows [A-Za-z0-9_-], 36 chars. Deterministic, so one card can never fill twice. */
export function bybitLinkId(clientOrderId: string): string {
  return clientOrderId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 36);
}

/** "1000PEPEUSDT" -> "PEPE"; "SOLUSDT" -> "SOL". */
export function fromBybitSymbol(id: string): string {
  for (const a of ASSETS) if (a.venues?.bybit?.id === id) return a.symbol;
  return id.replace(/USDT$/, '');
}

/**
 * Bybit USDT perpetuals on the TESTNET (or demo trading), for an AI
 * sub-account authorized with `npm run bybit:login`. Positions and orders
 * only; market data for facts comes from real venues elsewhere.
 */
export class BybitTestnet implements Exchange {
  readonly venue: string;
  readonly label = 'testnet';
  readonly demo = false;
  private readonly base: string;
  private readonly f: typeof fetch;
  private timeOffset = 0;
  private synced = false;
  private instruments = new Map<string, Instrument>();
  private leverageOf = new Map<string, number>();

  constructor(private readonly o: BybitOptions) {
    this.base = o.base ?? BYBIT_TESTNET_BASE;
    assertBybitNonMainnet(this.base);
    this.f = o.fetchImpl ?? fetch;
    this.venue = new URL(this.base).host.startsWith('api-demo') ? 'Bybit demo trading' : 'Bybit testnet';
  }

  /* ------------------------------ plumbing ------------------------------ */

  private async request<T>(url: string, init: RequestInit): Promise<T> {
    let env: Envelope<T>;
    try {
      env = await fetchJson<Envelope<T>>(url, { ...init, timeoutMs: this.o.timeoutMs ?? 6000, fetchImpl: this.f });
    } catch (e) {
      const b = e instanceof HttpError ? (e.body as Partial<Envelope<T>> | undefined) : undefined;
      if (b && typeof b.retCode === 'number') throw new BybitError(`Bybit ${new URL(url).pathname}: ${b.retMsg} (${b.retCode})`, b.retCode);
      throw e;
    }
    if (!env || typeof env.retCode !== 'number') throw new Error(`Bybit ${new URL(url).pathname}: unexpected response`);
    if (env.retCode !== 0) throw new BybitError(`Bybit ${new URL(url).pathname}: ${env.retMsg} (${env.retCode})`, env.retCode);
    return env.result;
  }

  private publicGet<T>(path: string, params: Record<string, string>): Promise<T> {
    return this.request<T>(`${this.base}${path}?${new URLSearchParams(params).toString()}`, { method: 'GET' });
  }

  async syncTime(): Promise<void> {
    this.timeOffset = await clockOffset(async () => {
      const env = await fetchJson<Envelope<{ timeNano?: string }>>(`${this.base}/v5/market/time`, { timeoutMs: this.o.timeoutMs ?? 6000, fetchImpl: this.f });
      return Number(env.time) || Number(env.result?.timeNano) / 1e6;
    });
    this.synced = true;
  }

  /** V5 HMAC: sign = hex(HMAC_SHA256(secret, timestamp + apiKey + recvWindow + (query | json body))). */
  async signed<T>(method: 'GET' | 'POST', path: string, params: Record<string, string | number | boolean | undefined>, retried = false): Promise<T> {
    if (!this.synced) await this.syncTime();
    const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
    const ts = String(Date.now() + this.timeOffset);
    let url = `${this.base}${path}`;
    let body: string | undefined;
    let payload = '';
    if (method === 'GET') {
      payload = new URLSearchParams(Object.entries(clean).map(([k, v]) => [k, String(v)])).toString();
      if (payload) url += `?${payload}`;
    } else {
      body = JSON.stringify(clean);
      payload = body;
    }
    const sign = createHmac('sha256', this.o.apiSecret).update(ts + this.o.apiKey + RECV_WINDOW + payload).digest('hex');
    const headers: Record<string, string> = { 'X-BAPI-API-KEY': this.o.apiKey, 'X-BAPI-TIMESTAMP': ts, 'X-BAPI-RECV-WINDOW': RECV_WINDOW, 'X-BAPI-SIGN': sign };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      return await this.request<T>(url, { method, headers, body });
    } catch (e) {
      if (e instanceof BybitError && e.retCode === 10002 && !retried) {
        await this.syncTime();
        return this.signed<T>(method, path, params, true);
      }
      throw e;
    }
  }

  private async instrument(id: string): Promise<Instrument> {
    const hit = this.instruments.get(id);
    if (hit) return hit;
    const r = await this.publicGet<{ list: { lotSizeFilter?: Record<string, string>; priceFilter?: Record<string, string>; leverageFilter?: Record<string, string> }[] }>('/v5/market/instruments-info', { category: 'linear', symbol: id });
    const i = r.list?.[0];
    if (!i) throw new Error(`${id} is not listed on ${this.venue}`);
    const inst: Instrument = {
      qtyStep: Number(i.lotSizeFilter?.['qtyStep'] ?? 0.001),
      minQty: Number(i.lotSizeFilter?.['minOrderQty'] ?? 0),
      minNotional: Number(i.lotSizeFilter?.['minNotionalValue'] ?? 5),
      tick: Number(i.priceFilter?.['tickSize'] ?? 0.01),
      maxLeverage: Number(i.leverageFilter?.['maxLeverage'] ?? 0),
    };
    this.instruments.set(id, inst);
    return inst;
  }

  private async markPrice(id: string): Promise<number> {
    const r = await this.publicGet<{ list: { markPrice?: string }[] }>('/v5/market/tickers', { category: 'linear', symbol: id });
    const mark = Number(r.list?.[0]?.markPrice);
    if (!Number.isFinite(mark) || mark <= 0) throw new Error(`no mark price for ${id}`);
    return mark;
  }

  private async rows(id?: string): Promise<PositionRow[]> {
    const r = await this.signed<{ list: PositionRow[] }>('GET', '/v5/position/list', id ? { category: 'linear', symbol: id } : { category: 'linear', settleCoin: 'USDT' });
    return r.list ?? [];
  }

  /** One-way mode answers with a single positionIdx-0 row per symbol; hedge mode with rows 1 (long) and 2 (short). */
  private async positionIdxFor(id: string, side: Side): Promise<number> {
    const rows = await this.rows(id);
    const hedge = rows.some((r) => r.positionIdx === 1 || r.positionIdx === 2);
    return hedge ? (side === 'long' ? 1 : 2) : 0;
  }

  /** Market orders fill at once; read the average price and quantity back. */
  private async fillOf(id: string, orderId: string): Promise<{ qty?: number; avg?: number }> {
    const wait = this.o.fillPollMs ?? 250;
    for (let i = 0; i < 6; i++) {
      for (const path of ['/v5/order/realtime', '/v5/order/history']) {
        const r = await this.signed<{ list: OrderRow[] }>('GET', path, { category: 'linear', symbol: id, orderId }).catch(() => ({ list: [] as OrderRow[] }));
        const row = r.list?.find((x) => x.orderId === orderId);
        const qty = Number(row?.cumExecQty);
        const avg = Number(row?.avgPrice);
        if (row && qty > 0 && avg > 0) return { qty, avg };
        if (row && /Rejected|Cancelled|Deactivated/.test(row.orderStatus ?? '')) return {};
      }
      if (wait > 0) await sleep(wait);
    }
    return {};
  }

  /** Create a market order; a duplicate orderLinkId (110072) returns the original order instead of a second one. */
  private async placeOrder(params: Record<string, string | number | boolean | undefined>): Promise<string> {
    try {
      const r = await this.signed<{ orderId: string }>('POST', '/v5/order/create', params);
      return r.orderId;
    } catch (e) {
      if (e instanceof BybitError && e.retCode === 110072 && params['orderLinkId']) {
        for (const path of ['/v5/order/realtime', '/v5/order/history']) {
          const r = await this.signed<{ list: OrderRow[] }>('GET', path, { category: 'linear', symbol: params['symbol'] as string, orderLinkId: params['orderLinkId'] as string }).catch(() => ({ list: [] as OrderRow[] }));
          const row = r.list?.[0];
          if (row?.orderId) return row.orderId;
        }
      }
      throw e;
    }
  }

  /* ------------------------------ account ------------------------------ */

  async selfCheck(): Promise<SelfCheck> {
    const lines: string[] = [];
    try {
      await this.syncTime();
      lines.push(`clock offset ${this.timeOffset} ms`);
      const key = await this.signed<{ readOnly?: number; permissions?: Record<string, string[]>; expiredAt?: string; deadlineDay?: number }>('GET', '/v5/user/query-api', {});
      const perms = Object.values(key.permissions ?? {}).flat();
      if (key.readOnly) lines.push('key is READ-ONLY: trading disabled');
      if (perms.some((p) => /withdraw/i.test(p))) lines.push('WARNING: key can withdraw (EYELINE never calls it)');
      if (key.expiredAt) lines.push(`key expires ${key.expiredAt.slice(0, 10)}${key.deadlineDay !== undefined ? ` (${key.deadlineDay} d)` : ''}`);
      const w = await this.signed<{ list: { totalAvailableBalance?: string; coin?: { coin: string; walletBalance?: string }[] }[] }>('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' });
      const acct = w.list?.[0];
      const usdt = Number(acct?.coin?.find((c) => c.coin === 'USDT')?.walletBalance ?? 0);
      lines.push(`USDT ${usdt.toFixed(2)}`);
      // Bybit answers 10024 ("not available to you due to regulatory restrictions")
      // to every order from an account it restricts, before it reads the parameters.
      // Reading keys and balances still works, so only an order shows it. A quantity
      // of 0 can never be placed, which makes this probe safe; better here than on camera.
      const blocked = await this.signed('POST', '/v5/order/create', { category: 'linear', symbol: 'BTCUSDT', side: 'Buy', orderType: 'Market', qty: '0' }).then(
        () => false,
        (e) => e instanceof BybitError && e.retCode === 10024,
      );
      if (blocked) {
        lines.push('orders blocked for this account (Bybit compliance, 10024)');
        return { ok: false, lines };
      }
      const pos = await this.getPositions();
      lines.push(`${pos.length} open position${pos.length === 1 ? '' : 's'}`);
      // Usable (the book reads fine), but no order can fill until it has test funds.
      return { ok: !key.readOnly, lines, ...(usdt <= 0 && !key.readOnly ? { todo: 'transfer test USDT from your testnet main account to this AI sub-account' } : {}) };
    } catch (e) {
      lines.push(`error: ${shortError(e)}`);
      return { ok: false, lines };
    }
  }

  private toPosition(r: PositionRow): Position | null {
    const size = Number(r.size);
    if (!size || !r.side) return null;
    const entry = Number(r.avgPrice);
    const mark = Number(r.markPrice);
    const pnl = Number(r.unrealisedPnl);
    const leverage = Number(r.leverage) > 0 ? Number(r.leverage) : undefined;
    const im = Number(r.positionIM);
    const margin = leverage ? (size * entry) / leverage : im > 0 ? im : size * entry;
    const liq = Number(r.liqPrice);
    return {
      symbol: fromBybitSymbol(r.symbol),
      side: r.side === 'Buy' ? 'long' : 'short',
      size,
      entry,
      mark,
      leverage,
      liqPrice: liq > 0 ? liq : undefined,
      unrealizedPnl: Number.isFinite(pnl) ? pnl : undefined,
      pnlPct: margin > 0 && Number.isFinite(pnl) ? (pnl / margin) * 100 : undefined,
    };
  }

  async getPositions(): Promise<Position[]> {
    return (await this.rows()).map((r) => this.toPosition(r)).filter((p): p is Position => p !== null);
  }

  async getPosition(symbol: string): Promise<Position | null> {
    const row = await this.openRow(venueSymbol(symbol, 'bybit').id);
    return row ? this.toPosition(row) : null;
  }

  private async openRow(id: string): Promise<PositionRow | undefined> {
    const rows = (await this.rows(id)).filter((r) => r.symbol === id && Number(r.size) > 0 && r.side);
    rows.sort((a, b) => Number(b.size) - Number(a.size));
    return rows[0];
  }

  /* ------------------------------ actions ------------------------------ */

  async reduce(symbol: string, fraction: number, o: OrderOptions = {}): Promise<Fill> {
    const id = venueSymbol(symbol, 'bybit').id;
    try {
      const row = await this.openRow(id);
      if (!row) return { ok: false, symbol, side: 'SELL', qty: 0, venue: this.venue, error: 'no open position' };
      const side = row.side === 'Buy' ? 'Sell' : 'Buy';
      const f = await this.instrument(id);
      const size = Number(row.size);
      const whole = fraction >= 0.999;
      const qty = whole ? size : roundStep(size * Math.min(1, Math.max(0, fraction)), f.qtyStep);
      if (qty <= 0 || qty < f.minQty) return { ok: false, symbol, side: side === 'Sell' ? 'SELL' : 'BUY', qty: 0, venue: this.venue, error: 'size below the minimum lot' };
      const orderId = await this.placeOrder({
        category: 'linear',
        symbol: id,
        side,
        orderType: 'Market',
        qty: whole ? row.size : String(qty),
        reduceOnly: true,
        positionIdx: row.positionIdx,
        orderLinkId: o.clientOrderId ? bybitLinkId(o.clientOrderId) : undefined,
      });
      const fill = await this.fillOf(id, orderId);
      return { ok: true, symbol, side: side === 'Sell' ? 'SELL' : 'BUY', qty: fill.qty ?? qty, avgPrice: fill.avg ?? Number(row.markPrice), orderId, clientOrderId: o.clientOrderId, venue: this.venue };
    } catch (e) {
      return { ok: false, symbol, side: 'SELL', qty: 0, venue: this.venue, error: shortError(e) };
    }
  }

  async open(symbol: string, side: Side, notionalUsd: number, stop?: number, o: OrderOptions = {}): Promise<Fill> {
    const id = venueSymbol(symbol, 'bybit').id;
    const orderSide = side === 'long' ? 'Buy' : 'Sell';
    const fillSide = side === 'long' ? 'BUY' : 'SELL';
    try {
      const notional = Math.min(notionalUsd, this.o.maxNotionalUsd);
      const [mark, f, positionIdx] = await Promise.all([this.markPrice(id), this.instrument(id), this.positionIdxFor(id, side)]);
      const leverage = await this.ensureLeverage(id, f);
      let qty = roundStep(notional / mark, f.qtyStep);
      if (qty * mark < f.minNotional) qty = roundStep(f.minNotional / mark + f.qtyStep, f.qtyStep);
      if (qty < f.minQty) qty = f.minQty;
      if (qty * mark > this.o.maxNotionalUsd * 1.01) throw new Error(`venue minimum ${f.minNotional} USDT exceeds the cap`);
      if (qty <= 0) throw new Error('size below the minimum lot');
      const orderId = await this.placeOrder({
        category: 'linear',
        symbol: id,
        side: orderSide,
        orderType: 'Market',
        qty: String(qty),
        positionIdx,
        orderLinkId: o.clientOrderId ? bybitLinkId(o.clientOrderId) : undefined,
      });
      const fill = await this.fillOf(id, orderId);
      const avg = fill.avg ?? mark;
      const stopResult = stop !== undefined ? await this.placeStop(id, side, stop, avg, f.tick, positionIdx) : undefined;
      return { ok: true, symbol, side: fillSide, qty: fill.qty ?? qty, avgPrice: avg, orderId, clientOrderId: o.clientOrderId, venue: this.venue, stop: stopResult, notionalUsd: (fill.qty ?? qty) * avg, leverage };
    } catch (e) {
      return { ok: false, symbol, side: fillSide, qty: 0, venue: this.venue, error: shortError(e) };
    }
  }

  /** Set the configured leverage once per symbol; 110043 means it already is. Reports what the venue really uses. */
  private async ensureLeverage(id: string, f: Instrument): Promise<number | undefined> {
    const hit = this.leverageOf.get(id);
    if (hit) return hit;
    const want = Math.max(1, Math.min(this.o.leverage ?? 3, f.maxLeverage || Infinity));
    try {
      await this.signed('POST', '/v5/position/set-leverage', { category: 'linear', symbol: id, buyLeverage: String(want), sellLeverage: String(want) });
      this.leverageOf.set(id, want);
    } catch (e) {
      if (e instanceof BybitError && e.retCode === 110043) this.leverageOf.set(id, want);
      else {
        const current = Number((await this.rows(id).catch(() => []))[0]?.leverage);
        if (current > 0) this.leverageOf.set(id, current);
      }
    }
    return this.leverageOf.get(id);
  }

  /** Protective stop on the whole position (position-level stop-loss, triggered by mark price). */
  private async placeStop(id: string, side: Side, stop: number, price: number, tick: number, positionIdx: number): Promise<StopResult> {
    if ((side === 'long' && stop >= price) || (side === 'short' && stop <= price)) {
      return { requested: stop, placed: false, error: `stop is on the wrong side of ${price}` };
    }
    const trigger = roundStep(stop, tick);
    try {
      await this.signed('POST', '/v5/position/trading-stop', { category: 'linear', symbol: id, tpslMode: 'Full', positionIdx, stopLoss: String(trigger), slTriggerBy: 'MarkPrice' });
      return { requested: trigger, placed: true };
    } catch (e) {
      return { requested: trigger, placed: false, error: shortError(e) };
    }
  }
}

function shortError(e: unknown): string {
  // 10024: Bybit's compliance block ("not available to you due to regulatory restrictions").
  if (e instanceof BybitError && e.retCode === 10024) return 'Bybit: blocked for this account (regulatory, 10024)';
  const m = (e as Error)?.message ?? String(e);
  if (/not enough|insufficient/i.test(m)) return 'not enough testnet USDT in the AI sub-account';
  return m.replace(/^Bybit \/v5\/[a-z/-]+:\s*/i, '').slice(0, 80);
}
