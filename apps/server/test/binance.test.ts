import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BinanceFutures, roundStep } from '../src/exchange/binance.js';

type Handler = (u: URL, init?: RequestInit) => unknown | Response;

/** Fake Binance: routes by path; records every call. */
function fakeBinance(routes: Record<string, Handler>) {
  const calls: { url: URL; method: string; headers?: Record<string, string> }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    calls.push({ url: u, method: init?.method ?? 'GET', headers: init?.headers as Record<string, string> });
    const key = `${init?.method ?? 'GET'} ${u.pathname}`;
    const h = routes[key] ?? routes[u.pathname];
    if (!h) return new Response(JSON.stringify({ code: -5000, msg: `no route ${key}` }), { status: 404 });
    const out = h(u, init);
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const BASE_ROUTES: Record<string, Handler> = {
  '/fapi/v1/time': () => ({ serverTime: Date.now() }),
  '/fapi/v1/positionSide/dual': () => ({ dualSidePosition: false }),
  '/fapi/v1/exchangeInfo': () => ({
    symbols: [
      { symbol: 'SOLUSDT', filters: [{ filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01' }, { filterType: 'PRICE_FILTER', tickSize: '0.01' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] },
      { symbol: 'ETHUSDT', filters: [{ filterType: 'MARKET_LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.01' }, { filterType: 'MIN_NOTIONAL', notional: '20' }] },
    ],
  }),
  '/fapi/v1/premiumIndex': () => ({ markPrice: '1655.20' }),
  '/fapi/v1/symbolConfig': () => [{ symbol: 'SOLUSDT', leverage: 3 }],
  '/fapi/v1/leverage': () => ({ leverage: 3 }),
  '/fapi/v3/positionRisk': () => [
    { symbol: 'SOLUSDT', positionSide: 'BOTH', positionAmt: '12', entryPrice: '65.80', markPrice: '68.64', unRealizedProfit: '34.08', liquidationPrice: '44.20', notional: '823.68', positionInitialMargin: '274.56' },
  ],
  'POST /fapi/v1/order': () => ({ orderId: 4251, avgPrice: '68.61', executedQty: '6' }),
};

const make = (routes: Record<string, Handler> = {}) => {
  const fake = fakeBinance({ ...BASE_ROUTES, ...routes });
  const ex = new BinanceFutures({ apiKey: 'KEY', apiSecret: 'SECRET', accountBase: 'https://testnet.binancefuture.com', maxNotionalUsd: 500, leverage: 3, fetchImpl: fake.fetchImpl });
  return { ex, calls: fake.calls };
};

describe('BinanceFutures: safety rails', () => {
  it('refuses any account base that is not the testnet or demo trading', () => {
    for (const base of ['https://fapi.binance.com', 'https://testnet.binancefuture.com.evil.io', 'https://api.binance.com']) {
      expect(() => new BinanceFutures({ apiKey: 'k', apiSecret: 's', accountBase: base, maxNotionalUsd: 100 })).toThrow(/only signs orders/);
    }
    expect(() => new BinanceFutures({ apiKey: 'k', apiSecret: 's', accountBase: 'https://demo-fapi.binance.com', maxNotionalUsd: 100 })).not.toThrow();
  });

  it('signs with HMAC-SHA256 and sends reduce-only market orders with the card id as client order id', async () => {
    const { ex, calls } = make();
    const fill = await ex.reduce('SOL', 0.5, { clientOrderId: 'eyl-mng-abc-1' });
    expect(fill).toMatchObject({ ok: true, side: 'SELL', qty: 6, orderId: 4251, avgPrice: 68.61 });
    const order = calls.find((c) => c.method === 'POST' && c.url.pathname === '/fapi/v1/order')!;
    expect(order.url.host).toBe('testnet.binancefuture.com');
    expect(order.url.searchParams.get('reduceOnly')).toBe('true');
    expect(order.url.searchParams.get('type')).toBe('MARKET');
    expect(order.url.searchParams.get('newClientOrderId')).toBe('eyl-mng-abc-1');
    expect(order.headers?.['X-MBX-APIKEY']).toBe('KEY');
    const qs = order.url.search.slice(1).replace(/&signature=[a-f0-9]+$/, '');
    expect(order.url.searchParams.get('signature')).toBe(createHmac('sha256', 'SECRET').update(qs).digest('hex'));
  });

  it('uses positionSide instead of reduceOnly in hedge mode', async () => {
    const { ex, calls } = make({ '/fapi/v1/positionSide/dual': () => ({ dualSidePosition: true }) });
    await ex.reduce('SOL', 0.5);
    const order = calls.find((c) => c.method === 'POST' && c.url.pathname === '/fapi/v1/order')!;
    expect(order.url.searchParams.get('positionSide')).toBe('LONG');
    expect(order.url.searchParams.has('reduceOnly')).toBe(false);
  });

  it('places the protective stop through the Algo Order API', async () => {
    const { ex, calls } = make({ 'POST /fapi/v1/order': () => ({ orderId: 77, avgPrice: '1655.10', executedQty: '0.06' }), 'POST /fapi/v1/algoOrder': () => ({ algoId: 9001 }) });
    const fill = await ex.open('ETH', 'long', 100, 1610, { clientOrderId: 'eyl-call-1' });
    expect(fill).toMatchObject({ ok: true, side: 'BUY', qty: 0.06, stop: { placed: true, id: 9001, requested: 1610 }, leverage: 3 });
    const algo = calls.find((c) => c.url.pathname === '/fapi/v1/algoOrder')!;
    expect(Object.fromEntries(algo.url.searchParams)).toMatchObject({ algoType: 'CONDITIONAL', type: 'STOP_MARKET', side: 'SELL', triggerPrice: '1610', closePosition: 'true' });
    expect(calls.some((c) => c.url.pathname === '/fapi/v1/leverage')).toBe(true);
  });

  it('falls back to the legacy endpoint, and reports a stop that could not be placed (regression: silent failure)', async () => {
    const legacy = make({
      'POST /fapi/v1/order': (u) => (u.searchParams.get('type') === 'STOP_MARKET' ? { orderId: 88 } : { orderId: 77, avgPrice: '1655', executedQty: '0.06' }),
      'POST /fapi/v1/algoOrder': () => new Response(JSON.stringify({ code: -1000, msg: 'not supported' }), { status: 400 }),
    });
    expect((await legacy.ex.open('ETH', 'long', 100, 1610)).stop).toMatchObject({ placed: true, id: 88 });

    const broken = make({
      'POST /fapi/v1/order': (u) =>
        u.searchParams.get('type') === 'STOP_MARKET'
          ? new Response(JSON.stringify({ code: -4120, msg: 'Order type not supported for this endpoint.' }), { status: 400 })
          : { orderId: 77, avgPrice: '1655', executedQty: '0.06' },
      'POST /fapi/v1/algoOrder': () => new Response(JSON.stringify({ code: -1000, msg: 'not supported' }), { status: 400 }),
    });
    const fill = await broken.ex.open('ETH', 'long', 100, 1610);
    expect(fill.ok).toBe(true);
    expect(fill.stop).toMatchObject({ placed: false });
    expect(fill.stop?.error).toMatch(/not supported/);
  });

  it('never places a stop on the wrong side of price', async () => {
    const { ex, calls } = make({ 'POST /fapi/v1/order': () => ({ orderId: 77, avgPrice: '1655', executedQty: '0.06' }) });
    const fill = await ex.open('ETH', 'long', 100, 1700);
    expect(fill.stop).toMatchObject({ placed: false });
    expect(calls.some((c) => c.url.pathname === '/fapi/v1/algoOrder')).toBe(false);
  });

  it('caps the notional and lifts tiny opens to the venue minimum only within the cap', async () => {
    const { ex, calls } = make({ 'POST /fapi/v1/order': (u) => ({ orderId: 1, avgPrice: '1655.2', executedQty: u.searchParams.get('quantity') }) });
    const big = await ex.open('ETH', 'long', 5000);
    expect(big.qty * 1655.2).toBeLessThanOrEqual(500);
    const tiny = await ex.open('ETH', 'long', 5);
    expect(tiny.qty * 1655.2).toBeGreaterThanOrEqual(20);
    expect(calls.filter((c) => c.method === 'POST' && c.url.pathname === '/fapi/v1/order')).toHaveLength(2);
  });

  it('re-syncs the clock and retries once on -1021', async () => {
    let n = 0;
    const { ex } = make({ '/fapi/v3/positionRisk': () => (n++ === 0 ? new Response(JSON.stringify({ code: -1021, msg: 'Timestamp outside recvWindow' }), { status: 400 }) : []) });
    expect(await ex.getPositions()).toEqual([]);
    expect(n).toBe(2);
  });

  it('parses a v3 position with leverage from symbolConfig and ROE', async () => {
    const { ex } = make();
    const p = await ex.getPosition('SOL');
    expect(p).toMatchObject({ symbol: 'SOL', side: 'long', size: 12, leverage: 3, liqPrice: 44.2 });
    expect(p?.pnlPct).toBeCloseTo((34.08 / ((12 * 65.8) / 3)) * 100, 5);
  });

  it('rounds quantities down to the lot step', () => {
    expect(roundStep(6.0789, 0.01)).toBe(6.07);
    expect(roundStep(0.02929, 0.001)).toBe(0.029);
    expect(roundStep(17, 1)).toBe(17);
  });
});
