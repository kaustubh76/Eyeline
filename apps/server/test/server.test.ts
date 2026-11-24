import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BinanceFutures, roundStep } from '../src/exchange/binance.js';
import { MockExchange } from '../src/exchange/mock.js';
import { FactChecker, windowFor } from '../src/facts.js';
import { buildRecap, followupHtml, recapLens } from '../src/recap.js';
import { emptyLedger } from '@eyeline/conversation-kit';

describe('BinanceFutures safety', () => {
  it('refuses any account base that is not the futures testnet', () => {
    expect(
      () =>
        new BinanceFutures({
          apiKey: 'k',
          apiSecret: 's',
          accountBase: 'https://fapi.binance.com',
          publicBase: 'https://fapi.binance.com',
          maxNotionalUsd: 100,
        }),
    ).toThrow(/testnet/);
  });

  it('signs requests with HMAC-SHA256 and sends reduce-only market orders', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const u = new URL(url);
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (u.pathname === '/fapi/v2/positionRisk') {
        return json([{ symbol: 'SOLUSDT', positionAmt: '12', entryPrice: '231', markPrice: '241.3', unRealizedProfit: '123.6', liquidationPrice: '168.2', leverage: '3' }]);
      }
      if (u.pathname === '/fapi/v1/exchangeInfo') {
        return json({ symbols: [{ symbol: 'SOLUSDT', filters: [{ filterType: 'MARKET_LOT_SIZE', stepSize: '0.01' }] }] });
      }
      if (u.pathname === '/fapi/v1/order') return json({ orderId: 42, avgPrice: '241.25' });
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const ex = new BinanceFutures({
      apiKey: 'KEY',
      apiSecret: 'SECRET',
      accountBase: 'https://testnet.binancefuture.com',
      publicBase: 'https://fapi.binance.com',
      maxNotionalUsd: 100,
      fetchImpl,
    });
    const fill = await ex.reduce('SOL', 0.5);
    expect(fill).toMatchObject({ ok: true, side: 'SELL', qty: 6, orderId: 42 });

    const order = calls.find((c) => new URL(c.url).pathname === '/fapi/v1/order')!;
    const u = new URL(order.url);
    expect(u.host).toBe('testnet.binancefuture.com');
    expect(u.searchParams.get('reduceOnly')).toBe('true');
    expect(u.searchParams.get('type')).toBe('MARKET');
    expect((order.init?.headers as Record<string, string>)['X-MBX-APIKEY']).toBe('KEY');
    const qs = u.search.slice(1).replace(/&signature=[a-f0-9]+$/, '');
    const expected = createHmac('sha256', 'SECRET').update(qs).digest('hex');
    expect(u.searchParams.get('signature')).toBe(expected);
  });

  it('parses a position into side, leverage and ROE', async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify([{ symbol: 'ETHUSDT', positionAmt: '-0.5', entryPrice: '3400', markPrice: '3300', unRealizedProfit: '50', liquidationPrice: '4100', leverage: '5' }]),
      )) as unknown as typeof fetch;
    const ex = new BinanceFutures({ apiKey: 'k', apiSecret: 's', accountBase: 'https://testnet.binancefuture.com', publicBase: 'x', maxNotionalUsd: 1, fetchImpl });
    const p = await ex.getPosition('ETH');
    expect(p).toMatchObject({ symbol: 'ETH', side: 'short', size: 0.5, leverage: 5, liqPrice: 4100 });
    expect(p?.pnlPct).toBeCloseTo((50 / ((0.5 * 3400) / 5)) * 100, 5);
  });

  it('rounds quantities down to the lot step', () => {
    expect(roundStep(6.0789, 0.01)).toBe(6.07);
    expect(roundStep(0.02929, 0.001)).toBe(0.029);
    expect(roundStep(17, 1)).toBe(17);
  });
});

describe('FactChecker', () => {
  const now = new Date('2026-11-24T12:00:00Z');
  const facts = new FactChecker(
    new MockExchange(),
    { label: 'test list', events: [{ symbol: 'HYPE', date: '2026-12-02' }] },
    () => now,
    'mock',
  );

  it('contradicts a wrong funding sign and confirms a right one', async () => {
    const base = { kind: 'claim' as const, topic: 'funding' as const, symbol: 'SOL', speaker: 'other' as const, text: '' };
    expect((await facts.check({ ...base, sign: -1 })).verdict).toBe('contradicted');
    expect((await facts.check({ ...base, sign: 1 })).verdict).toBe('confirmed');
  });

  it('checks unlock timing against the window', async () => {
    const base = { kind: 'claim' as const, topic: 'unlock' as const, symbol: 'HYPE', speaker: 'other' as const, text: '' };
    expect((await facts.check({ ...base, when: 'next week' })).verdict).toBe('confirmed');
    expect((await facts.check({ ...base, when: 'tomorrow' })).verdict).toBe('contradicted');
  });

  it('never says NO about a coin it has no data for', async () => {
    const r = await facts.check({ kind: 'claim', topic: 'unlock', symbol: 'SOL', speaker: 'other', text: '', when: 'next week' });
    expect(r.verdict).toBe('unverified');
  });

  it('maps spoken time hints to windows', () => {
    const [a, b] = windowFor('next week', now);
    expect((a - now.getTime()) / 86_400_000).toBeCloseTo(4);
    expect((b - now.getTime()) / 86_400_000).toBeCloseTo(15);
  });
});

describe('recap', () => {
  it('reports price at mention vs now and fits the lens', () => {
    const ledger = emptyLedger();
    ledger.mentions.push({ symbol: 'SOL', speaker: 'other', tMs: 0, price: 200 });
    ledger.followups.push({ tMs: 1, speaker: 'self', item: { text: "I'll send the deck", due: 'by thursday' } });
    const r = buildRecap({
      ledger,
      durationMs: 600_000,
      startedAt: new Date('2026-11-24T10:00:00Z'),
      withWhom: 'Rahul',
      fills: [],
      quotesNow: new Map([['SOL', { symbol: 'SOL', price: 220 }]]),
    });
    expect(r.tokens[0]).toContain('+10.0%');
    expect(r.title).toContain('Rahul');
    const lens = recapLens(r, ['Telegram']);
    expect(lens.lines.length).toBeLessThanOrEqual(4);
    expect(followupHtml(r, new Map([['SOL', { symbol: 'SOL', price: 240 }]]))).toContain('+20.0%');
  });
});
