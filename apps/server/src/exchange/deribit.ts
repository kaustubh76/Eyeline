/**
 * Deribit TESTNET (test.deribit.com) for one leg of a desk pair: linear USDC
 * perpetuals ("SOL_USDC-PERPETUAL"), market orders by coin amount, reduce-only
 * on the way out. Deribit is Coinbase's derivatives venue; its testnet is a
 * full matching engine with test funds.
 *
 * Refuses any host but the testnet. The API key needs only trade scope;
 * withdrawals are never called.
 */
import { HttpError } from '../http.js';
import type { LegFill, LegPosition, LegVenue, LotRule, OrderSide } from '../desk/types.js';
import type { SelfCheck } from './types.js';

export const DERIBIT_TESTNET = 'https://test.deribit.com';

export function assertDeribitTestnet(base: string): void {
  if (new URL(base).host !== 'test.deribit.com') throw new Error(`EYELINE only trades the Deribit testnet, not ${new URL(base).host}`);
}

export interface DeribitOptions {
  clientId: string;
  clientSecret: string;
  base?: string;
  /** Per-leg cap in USD for opening orders. */
  maxNotionalUsd: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface Order {
  order_id: string;
  order_state: string;
  filled_amount?: number;
  average_price?: number;
  label?: string;
  direction?: 'buy' | 'sell';
}

interface Trade {
  price: number;
  amount: number;
  fee?: number;
}

interface Instrument {
  instrument_name: string;
  min_trade_amount: number;
  contract_size: number;
  taker_commission?: number;
}

export class DeribitError extends Error {}

/** Deribit labels are at most 64 characters. */
const label = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);

export class DeribitTestnet implements LegVenue {
  readonly id = 'deribit' as const;
  readonly mode = 'testnet' as const;
  readonly label = 'Deribit testnet';
  readonly venue = 'Deribit testnet';
  private readonly base: string;
  private readonly f: typeof fetch;
  private readonly now: () => number;
  private token: { value: string; until: number } | null = null;
  private instruments: Map<string, Instrument> | null = null;

  constructor(private readonly o: DeribitOptions) {
    this.base = o.base ?? DERIBIT_TESTNET;
    assertDeribitTestnet(this.base);
    this.f = o.fetchImpl ?? fetch;
    this.now = o.now ?? Date.now;
  }

  private async call<T>(method: string, params: Record<string, string | number | boolean>, auth: boolean): Promise<T> {
    const url = new URL(`${this.base}/api/v2/${method}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = {};
    if (auth) headers['Authorization'] = `Bearer ${await this.auth()}`;
    const res = await this.f(url, { headers, signal: AbortSignal.timeout(this.o.timeoutMs ?? 8000) });
    const body = (await res.json().catch(() => null)) as { result?: T; error?: { message?: string; data?: { reason?: string } } } | null;
    if (!res.ok || !body || body.result === undefined) {
      const why = body?.error ? `${body.error.message ?? 'error'}${body.error.data?.reason ? `: ${body.error.data.reason}` : ''}` : `${res.status}`;
      throw new DeribitError(`Deribit ${method}: ${why}`);
    }
    return body.result;
  }

  private async auth(): Promise<string> {
    if (this.token && this.now() < this.token.until) return this.token.value;
    const r = await this.call<{ access_token: string; expires_in: number }>('public/auth', { grant_type: 'client_credentials', client_id: this.o.clientId, client_secret: this.o.clientSecret }, false);
    this.token = { value: r.access_token, until: this.now() + Math.max(60, r.expires_in - 60) * 1000 };
    return r.access_token;
  }

  private instrument(symbol: string) {
    return `${symbol}_USDC-PERPETUAL`;
  }

  private async spec(symbol: string): Promise<Instrument | undefined> {
    if (!this.instruments) {
      const list = await this.call<Instrument[]>('public/get_instruments', { currency: 'USDC', kind: 'future' }, false);
      this.instruments = new Map(list.map((i) => [i.instrument_name, i]));
    }
    return this.instruments.get(this.instrument(symbol));
  }

  async lot(symbol: string): Promise<LotRule | null> {
    const i = await this.spec(symbol).catch(() => undefined);
    if (!i) return null;
    return { step: Math.max(i.contract_size, i.min_trade_amount), min: i.min_trade_amount, taker: i.taker_commission };
  }

  async selfCheck(): Promise<SelfCheck> {
    try {
      await this.auth();
      const s = await this.call<{ equity?: number; available_funds?: number }>('private/get_account_summary', { currency: 'USDC' }, true);
      const equity = s.equity ?? 0;
      return { ok: true, lines: [`Deribit testnet | USDC ${equity.toFixed(2)}`], ...(equity <= 0 ? { todo: 'deposit test USDC at test.deribit.com (Deposit -> USDC)' } : {}) };
    } catch (e) {
      return { ok: false, lines: [`Deribit testnet | ${(e as Error).message.slice(0, 160)}`] };
    }
  }

  async market(symbol: string, side: OrderSide, qty: number, o: { reduceOnly?: boolean; clientId?: string } = {}): Promise<LegFill> {
    const fail = (error: string): LegFill => ({ ok: false, venue: 'deribit', symbol, side, qty: 0, clientId: o.clientId, mode: 'testnet', error });
    try {
      const lab = o.clientId ? label(o.clientId) : undefined;
      if (lab) {
        // One card, one fill: an order already sent under this label is returned, not repeated.
        const seen = await this.call<Order[]>('private/get_order_state_by_label', { currency: 'USDC', label: lab }, true).catch(() => []);
        const done = seen.find((x) => (x.filled_amount ?? 0) > 0);
        if (done) return { ok: true, venue: 'deribit', symbol, side, qty: done.filled_amount!, avgPx: done.average_price, orderId: done.order_id, clientId: o.clientId, mode: 'testnet' };
      }
      const spec = await this.spec(symbol);
      if (!spec) return fail(`${symbol} has no USDC perpetual on the Deribit testnet`);
      const step = Math.max(spec.contract_size, spec.min_trade_amount);
      const amount = Number((Math.floor(qty / step + 1e-9) * step).toFixed(8));
      if (amount < spec.min_trade_amount) return fail('size below the minimum lot');
      const r = await this.call<{ order: Order; trades: Trade[] }>(
        `private/${side}`,
        { instrument_name: this.instrument(symbol), amount, type: 'market', ...(o.reduceOnly ? { reduce_only: true } : {}), ...(lab ? { label: lab } : {}) },
        true,
      );
      const filled = r.order.filled_amount ?? r.trades.reduce((a, t) => a + t.amount, 0);
      if (!(filled > 0)) return fail(`not filled (${r.order.order_state})`);
      const notional = r.trades.reduce((a, t) => a + t.price * t.amount, 0);
      if (!o.reduceOnly && notional > this.o.maxNotionalUsd * 1.05) {
        // Should not happen (sizes come from the capped desk); say so if it did.
        return { ok: true, venue: 'deribit', symbol, side, qty: filled, avgPx: r.order.average_price, orderId: r.order.order_id, clientId: o.clientId, mode: 'testnet', error: 'filled above the cap' };
      }
      const fee = r.trades.reduce((a, t) => a + (t.fee ?? 0), 0);
      return { ok: true, venue: 'deribit', symbol, side, qty: filled, avgPx: r.order.average_price ?? (filled ? notional / filled : undefined), feeUsd: fee, orderId: r.order.order_id, clientId: o.clientId, mode: 'testnet' };
    } catch (e) {
      const m = e instanceof DeribitError || e instanceof HttpError ? e.message : String((e as Error)?.message ?? e);
      if (/not_enough_funds/i.test(m)) return fail('not enough test USDC on Deribit');
      if (/invalid_credentials|unauthorized/i.test(m)) return fail('Deribit testnet key rejected');
      return fail(m.replace(/^Deribit private\/\w+: /, '').slice(0, 80));
    }
  }

  async position(symbol: string): Promise<LegPosition | null> {
    const p = await this.call<{ size: number; direction: 'buy' | 'sell' | 'zero'; average_price: number; mark_price: number; estimated_liquidation_price?: number | null; leverage?: number; floating_profit_loss?: number }>(
      'private/get_position',
      { instrument_name: this.instrument(symbol) },
      true,
    );
    if (!p.size) return null;
    const qty = p.direction === 'sell' ? -Math.abs(p.size) : Math.abs(p.size);
    return { qty, entry: p.average_price, mark: p.mark_price, liqPx: p.estimated_liquidation_price ?? undefined, leverage: p.leverage, upnlUsd: p.floating_profit_loss };
  }
}
