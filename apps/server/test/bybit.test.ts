import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { bybitLinkId, BybitTestnet, fromBybitSymbol } from '../src/exchange/bybit.js';

type Body = Record<string, unknown>;
type Handler = (u: URL, body: Body | undefined) => unknown;
interface Call {
  url: URL;
  method: string;
  headers: Record<string, string>;
  rawBody?: string;
  body?: Body;
}

const ok = (result: unknown) => ({ retCode: 0, retMsg: 'OK', result, time: Date.now() });
const err = (retCode: number, retMsg: string) => ({ retCode, retMsg, result: {}, time: Date.now() });

/** Fake Bybit V5: routes by "METHOD /path" or "/path"; a handler may return a full envelope or just the result. */
function fakeBybit(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    const rawBody = typeof init?.body === 'string' ? init.body : undefined;
    const body = rawBody ? (JSON.parse(rawBody) as Body) : undefined;
    calls.push({ url: u, method, headers: (init?.headers ?? {}) as Record<string, string>, rawBody, body });
    const h = routes[`${method} ${u.pathname}`] ?? routes[u.pathname];
    const out = h ? h(u, body) : err(10404, `no route ${method} ${u.pathname}`);
    const env = out && typeof out === 'object' && 'retCode' in out ? out : ok(out);
    return new Response(JSON.stringify(env), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const INSTRUMENTS: Record<string, unknown> = {
  SOLUSDT: { lotSizeFilter: { qtyStep: '0.1', minOrderQty: '0.1', minNotionalValue: '5' }, priceFilter: { tickSize: '0.01' }, leverageFilter: { maxLeverage: '100' } },
  ETHUSDT: { lotSizeFilter: { qtyStep: '0.01', minOrderQty: '0.01', minNotionalValue: '5' }, priceFilter: { tickSize: '0.01' }, leverageFilter: { maxLeverage: '100' } },
};
const MARKS: Record<string, string> = { SOLUSDT: '68.64', ETHUSDT: '1655.20' };
const SOL_LONG = { symbol: 'SOLUSDT', side: 'Buy', size: '12', avgPrice: '65.80', markPrice: '68.64', liqPrice: '44.20', leverage: '3', unrealisedPnl: '34.08', positionIM: '263.20', positionIdx: 0 };
const flat = (symbol: string, positionIdx = 0) => ({ symbol, side: '', size: '0', avgPrice: '', markPrice: MARKS[symbol] ?? '0', liqPrice: '', leverage: '10', unrealisedPnl: '0', positionIM: '', positionIdx });

const BASE: Record<string, Handler> = {
  '/v5/market/time': () => ({ retCode: 0, retMsg: 'OK', result: { timeSecond: String(Math.floor(Date.now() / 1000)) }, time: Date.now() }),
  '/v5/market/instruments-info': (u) => ({ list: INSTRUMENTS[u.searchParams.get('symbol') ?? ''] ? [INSTRUMENTS[u.searchParams.get('symbol')!]] : [] }),
  '/v5/market/tickers': (u) => ({ list: [{ symbol: u.searchParams.get('symbol'), markPrice: MARKS[u.searchParams.get('symbol') ?? ''] }] }),
  '/v5/position/list': (u) => {
    const s = u.searchParams.get('symbol');
    if (!s) return { list: [SOL_LONG] };
    return { list: s === 'SOLUSDT' ? [SOL_LONG] : [flat(s)] };
  },
  'POST /v5/position/set-leverage': () => err(110043, 'Set leverage not modified'),
  // like the venue: a quantity of 0 is a parameter error (the self-check's compliance probe)
  'POST /v5/order/create': (_u, b) => (b?.['qty'] === '0' ? err(10001, 'Qty invalid') : { orderId: 'ord-1' }),
  '/v5/order/realtime': (u) => ({ list: [{ orderId: u.searchParams.get('orderId'), orderStatus: 'Filled', avgPrice: '68.61', cumExecQty: '6' }] }),
  'POST /v5/position/trading-stop': () => ({}),
  '/v5/user/query-api': () => ({ readOnly: 0, permissions: { ContractTrade: ['Order', 'Position'], Wallet: ['AccountTransfer'] }, expiredAt: '2027-02-23T07:00:00Z', deadlineDay: 89 }),
  '/v5/account/wallet-balance': () => ({ list: [{ totalAvailableBalance: '1000', coin: [{ coin: 'USDT', walletBalance: '1000' }] }] }),
};

const make = (routes: Record<string, Handler> = {}) => {
  const fake = fakeBybit({ ...BASE, ...routes });
  const ex = new BybitTestnet({ apiKey: 'KEY', apiSecret: 'SECRET', maxNotionalUsd: 500, leverage: 3, fetchImpl: fake.fetchImpl, fillPollMs: 0 });
  return { ex, calls: fake.calls };
};
const creates = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && c.url.pathname === '/v5/order/create');
const sig = (c: Call, payload: string) => createHmac('sha256', 'SECRET').update(c.headers['X-BAPI-TIMESTAMP']! + 'KEY' + '5000' + payload).digest('hex');

describe('BybitTestnet: safety rails', () => {
  it('refuses any host that is not the Bybit testnet or demo trading', () => {
    for (const base of ['https://api.bybit.com', 'https://api.bytick.com', 'https://api-testnet.bybit.com.evil.io', 'http://api-testnet.bybit.com', 'https://api2-testnet.bybit.com']) {
      expect(() => new BybitTestnet({ apiKey: 'k', apiSecret: 's', base, maxNotionalUsd: 100 })).toThrow(/only signs Bybit orders/);
    }
    expect(() => new BybitTestnet({ apiKey: 'k', apiSecret: 's', maxNotionalUsd: 100 })).not.toThrow();
    expect(() => new BybitTestnet({ apiKey: 'k', apiSecret: 's', base: 'https://api-demo.bybit.com', maxNotionalUsd: 100 })).not.toThrow();
  });

  it('signs V5 requests (GET query and POST body) and sends reduce-only market orders with the card id', async () => {
    const { ex, calls } = make();
    const fill = await ex.reduce('SOL', 0.5, { clientOrderId: 'eyl-mng:abc.1/x' });
    expect(fill).toMatchObject({ ok: true, side: 'SELL', qty: 6, avgPrice: 68.61, orderId: 'ord-1', venue: 'Bybit testnet' });
    const [order] = creates(calls);
    expect(order!.url.host).toBe('api-testnet.bybit.com');
    expect(order!.body).toEqual({ category: 'linear', symbol: 'SOLUSDT', side: 'Sell', orderType: 'Market', qty: '6', reduceOnly: true, positionIdx: 0, orderLinkId: 'eyl-mng_abc_1_x' });
    expect(order!.headers['X-BAPI-API-KEY']).toBe('KEY');
    expect(order!.headers['X-BAPI-RECV-WINDOW']).toBe('5000');
    expect(order!.headers['X-BAPI-SIGN']).toBe(sig(order!, order!.rawBody!));
    const get = calls.find((c) => c.url.pathname === '/v5/position/list')!;
    expect(get.headers['X-BAPI-SIGN']).toBe(sig(get, get.url.search.slice(1)));
  });

  it('closes the whole position with its exact size, and reports a trim below the lot without sending', async () => {
    const { ex, calls } = make();
    expect((await ex.reduce('SOL', 1)).ok).toBe(true);
    expect(creates(calls)[0]!.body).toMatchObject({ qty: '12', reduceOnly: true });
    const tiny = make({ '/v5/position/list': () => ({ list: [{ ...SOL_LONG, size: '0.1' }] }) });
    const fill = await tiny.ex.reduce('SOL', 0.25);
    expect(fill).toMatchObject({ ok: false, error: 'size below the minimum lot' });
    expect(creates(tiny.calls)).toHaveLength(0);
  });

  it('does nothing when there is no position to reduce', async () => {
    const { ex, calls } = make({ '/v5/position/list': (u) => ({ list: [flat(u.searchParams.get('symbol') ?? 'SOLUSDT')] }) });
    expect(await ex.reduce('SOL', 0.5)).toMatchObject({ ok: false, error: 'no open position' });
    expect(creates(calls)).toHaveLength(0);
  });

  it('uses the right positionIdx in hedge mode', async () => {
    const hedge = { '/v5/position/list': () => ({ list: [{ ...SOL_LONG, positionIdx: 1 }, flat('SOLUSDT', 2)] }) };
    const a = make(hedge);
    await a.ex.reduce('SOL', 0.5);
    expect(creates(a.calls)[0]!.body).toMatchObject({ side: 'Sell', positionIdx: 1, reduceOnly: true });
    const b = make({ '/v5/position/list': () => ({ list: [flat('ETHUSDT', 1), flat('ETHUSDT', 2)] }) });
    await b.ex.open('ETH', 'short', 100);
    expect(creates(b.calls)[0]!.body).toMatchObject({ side: 'Sell', positionIdx: 2 });
  });

  it('opens a capped market order, sets leverage, and places the stop on the position', async () => {
    const { ex, calls } = make({ '/v5/order/realtime': (u) => ({ list: [{ orderId: u.searchParams.get('orderId'), orderStatus: 'Filled', avgPrice: '1655.10', cumExecQty: '0.06' }] }) });
    const fill = await ex.open('ETH', 'long', 100, 1610, { clientOrderId: 'eyl-call-1' });
    expect(fill).toMatchObject({ ok: true, side: 'BUY', qty: 0.06, avgPrice: 1655.1, leverage: 3, stop: { placed: true, requested: 1610 } });
    expect(creates(calls)[0]!.body).toEqual({ category: 'linear', symbol: 'ETHUSDT', side: 'Buy', orderType: 'Market', qty: '0.06', positionIdx: 0, orderLinkId: 'eyl-call-1' });
    expect(calls.find((c) => c.url.pathname === '/v5/position/set-leverage')!.body).toMatchObject({ buyLeverage: '3', sellLeverage: '3' });
    expect(calls.find((c) => c.url.pathname === '/v5/position/trading-stop')!.body).toEqual({ category: 'linear', symbol: 'ETHUSDT', tpslMode: 'Full', positionIdx: 0, stopLoss: '1610', slTriggerBy: 'MarkPrice' });
  });

  it('never places a stop on the wrong side of price, and reports a stop the venue refused (never silent)', async () => {
    const wrong = make();
    const w = await wrong.ex.open('SOL', 'long', 100, 70);
    expect(w).toMatchObject({ ok: true, stop: { placed: false } });
    expect(wrong.calls.some((c) => c.url.pathname === '/v5/position/trading-stop')).toBe(false);

    const refused = make({ 'POST /v5/position/trading-stop': () => err(10001, 'StopLoss:6000000 set for Buy position should lower than base_price') });
    const r = await refused.ex.open('SOL', 'long', 100, 60);
    expect(r.ok).toBe(true);
    expect(r.stop).toMatchObject({ placed: false });
    expect(r.stop?.error).toMatch(/StopLoss/);
  });

  it('caps the notional and lifts tiny opens to the venue minimum only within the cap', async () => {
    const { ex, calls } = make({ '/v5/order/realtime': () => ({ list: [] }), '/v5/order/history': () => ({ list: [] }) });
    const big = await ex.open('ETH', 'long', 5000);
    expect(big.qty * 1655.2).toBeLessThanOrEqual(500);
    const tiny = await ex.open('SOL', 'long', 2);
    expect(tiny.qty * 68.64).toBeGreaterThanOrEqual(5);
    expect(tiny.qty * 68.64).toBeLessThanOrEqual(500);
    expect(creates(calls)).toHaveLength(2);
  });

  it('returns the original order on a duplicate orderLinkId instead of sending a second one', async () => {
    const { ex, calls } = make({
      'POST /v5/order/create': () => err(110072, 'OrderLinkedID is duplicate'),
      '/v5/order/realtime': (u) => ({ list: [{ orderId: 'ord-original', orderLinkId: u.searchParams.get('orderLinkId') ?? 'x', orderStatus: 'Filled', avgPrice: '68.60', cumExecQty: '6' }] }),
    });
    const fill = await ex.reduce('SOL', 0.5, { clientOrderId: 'eyl-mng-1' });
    expect(fill).toMatchObject({ ok: true, orderId: 'ord-original', qty: 6 });
    expect(creates(calls)).toHaveLength(1);
  });

  it('re-syncs the clock and retries once on 10002', async () => {
    let n = 0;
    const { ex, calls } = make({ '/v5/position/list': () => (n++ === 0 ? err(10002, 'invalid request, please check your server timestamp') : { list: [] }) });
    expect(await ex.getPositions()).toEqual([]);
    expect(n).toBe(2); // retried once
    // The behaviour, not the sample count: clockOffset takes a second sample when a round trip
    // is slow, which a busy machine can make even an instant fake endpoint.
    const paths = calls.map((c) => c.url.pathname).filter((p) => p === '/v5/market/time' || p === '/v5/position/list');
    const first = paths.indexOf('/v5/position/list');
    const retry = paths.indexOf('/v5/position/list', first + 1);
    expect(paths.slice(0, first)).toContain('/v5/market/time'); // synced before the first signed call
    expect(retry).toBeGreaterThan(first);
    expect(paths.slice(first + 1, retry)).toContain('/v5/market/time'); // re-synced between the rejection and the retry
  });

  it('turns venue errors into short, readable reasons', async () => {
    const { ex } = make({ 'POST /v5/order/create': () => err(110007, 'ab not enough for new order') });
    expect(await ex.open('SOL', 'long', 100)).toMatchObject({ ok: false, error: 'not enough testnet USDT in the AI sub-account' });
    // Seen live: Bybit's compliance block, whose full text is a 300-character "Dear User..." paragraph.
    const blocked = make({ 'POST /v5/order/create': () => err(10024, 'Dear User, The product or service you are seeking to access is not available to you due to regulatory restrictions.') });
    expect(await blocked.ex.reduce('SOL', 0.5)).toMatchObject({ ok: false, error: 'Bybit: blocked for this account (regulatory, 10024)' });
  });
});

describe('BybitTestnet: book and self-check', () => {
  it('parses a position with leverage, liquidation price and ROE', async () => {
    const { ex } = make();
    const p = await ex.getPosition('SOL');
    expect(p).toMatchObject({ symbol: 'SOL', side: 'long', size: 12, entry: 65.8, mark: 68.64, leverage: 3, liqPrice: 44.2, unrealizedPnl: 34.08 });
    expect(p?.pnlPct).toBeCloseTo((34.08 / ((12 * 65.8) / 3)) * 100, 5);
    expect(await ex.getPositions()).toHaveLength(1);
  });

  it('maps venue symbols back to coins', () => {
    expect(fromBybitSymbol('1000PEPEUSDT')).toBe('PEPE');
    expect(fromBybitSymbol('SOLUSDT')).toBe('SOL');
    expect(bybitLinkId('eyl-a.b:c/d'.repeat(5))).toMatch(/^[A-Za-z0-9_-]{1,36}$/);
  });

  it('reports key expiry, balance and positions; read-only keys and empty wallets are called out', async () => {
    const good = await make().ex.selfCheck();
    expect(good.ok).toBe(true);
    expect(good.lines.join(' | ')).toMatch(/key expires 2027-02-23 \(89 d\) \| USDT 1000\.00 \| 1 open position/);

    const ro = await make({ '/v5/user/query-api': () => ({ readOnly: 1, permissions: {} }) }).ex.selfCheck();
    expect(ro.ok).toBe(false);
    expect(ro.lines.join(' ')).toMatch(/READ-ONLY/);

    const risky = await make({ '/v5/user/query-api': () => ({ readOnly: 0, permissions: { Wallet: ['Withdraw'] } }), '/v5/account/wallet-balance': () => ({ list: [{ coin: [] }] }) }).ex.selfCheck();
    expect(risky.lines.join(' ')).toMatch(/WARNING: key can withdraw/);
    expect(risky.lines.join(' ')).toMatch(/USDT 0\.00/);
    // still usable (the book reads), but the doctor and the boot log say what to do first
    expect(risky.ok).toBe(true);
    expect(risky.todo).toMatch(/transfer test USDT/);
    expect(good.todo).toBeUndefined();

    // a restricted account reads fine but every order gets 10024: caught at boot, never on camera
    const blocked = make({ 'POST /v5/order/create': () => err(10024, 'not available to you due to regulatory restrictions') });
    const b = await blocked.ex.selfCheck();
    expect(b.ok).toBe(false);
    expect(b.lines.join(' ')).toMatch(/orders blocked for this account \(Bybit compliance, 10024\)/);
    const probe = creates(blocked.calls)[0]!;
    expect(probe.body).toMatchObject({ qty: '0' }); // never a placeable order
  });
});
