import { describe, expect, it } from 'vitest';
import { FactChecker } from '../src/facts.js';
import { MarketChain } from '../src/market/chain.js';
import { HyperliquidSource, SnapshotSource, type MarketSource, type PartialQuote } from '../src/market/sources.js';

function source(name: string, impl: (s: string) => Promise<PartialQuote | null>, synthetic = false): MarketSource & { calls: number } {
  const s = { name, label: name, synthetic, calls: 0, quote: async (sym: string) => (s.calls++, impl(sym)) };
  return s;
}

describe('MarketChain', () => {
  it('skips a dead venue (sinkholed host) and records where each field came from', async () => {
    const dead = source('binance', async () => {
      throw new Error('ETIMEDOUT');
    });
    const spot = source('spot', async () => ({ price: 68.6, change24hPct: -3.4 }));
    const perps = source('bybit', async () => ({ price: 68.7, change24hPct: -3.3, fundingPct: 0.008, fundingIntervalH: 8 }));
    let t = 0;
    const chain = new MarketChain([dead, spot, perps], [], { now: () => t, cacheMs: 0 });
    const q = await chain.getQuote('SOL');
    expect(q).toMatchObject({ price: 68.6, source: 'spot', fundingPct: 0.008, fundingSource: 'bybit', synthetic: false, fundingSynthetic: false });
    t = 1000;
    await chain.getQuote('SOL');
    expect(dead.calls).toBe(1); // breaker open: not asked again
    expect(chain.health()[0]).toMatchObject({ up: false, failures: 1 });
    t = 20_000;
    await chain.getQuote('SOL');
    expect(dead.calls).toBe(2); // retried after back-off
  });

  it('treats "coin not listed" as an answer, not a failure', async () => {
    const venue = source('bybit', async (s) => (s === 'SOL' ? { price: 1 } : null));
    const chain = new MarketChain([venue], [], { cacheMs: 0 });
    expect(await chain.getQuote('NOPE')).toBeNull();
    expect(chain.health()[0]?.up).toBe(true);
  });

  it('falls back to synthetic data only when no real venue answers, and says so', async () => {
    const dead = source('bybit', async () => {
      throw new Error('offline');
    });
    const chain = new MarketChain([dead], [new SnapshotSource()], { cacheMs: 0 });
    const q = await chain.getQuote('SOL');
    expect(q).toMatchObject({ source: 'snapshot', synthetic: true, fundingSynthetic: true });
  });

  it('Hyperliquid: one /info call serves every coin, kPEPE is per 1,000', async () => {
    let posts = 0;
    const fetchImpl = (async () => {
      posts++;
      return new Response(
        JSON.stringify([
          { universe: [{ name: 'SOL' }, { name: 'kPEPE' }] },
          [
            { markPx: '68.99', prevDayPx: '76.37', funding: '-0.0000207' },
            { markPx: '0.003', prevDayPx: '0.003', funding: '0.0000125' },
          ],
        ]),
      );
    }) as unknown as typeof fetch;
    const hl = new HyperliquidSource({ fetchImpl });
    const sol = await hl.quote('SOL');
    const pepe = await hl.quote('PEPE');
    expect(posts).toBe(1);
    expect(sol).toMatchObject({ price: 68.99, fundingIntervalH: 1 });
    expect(sol?.fundingPct).toBeCloseTo(-0.00207, 8);
    expect(sol?.change24hPct).toBeCloseTo((68.99 / 76.37 - 1) * 100, 6);
    expect(pepe?.price).toBeCloseTo(0.000003, 12);
  });
});

describe('FactChecker: never a verdict from fake data', () => {
  const unlocks = { label: 'test list', events: [{ symbol: 'HYPE', date: '2026-12-02' }] };
  const now = () => new Date('2026-11-24T12:00:00Z');
  const market = (q: Record<string, unknown> | null) => ({ getQuote: async () => (q ? { symbol: 'SOL', price: 68.6, ...q } : null) });
  const funding = { kind: 'claim' as const, topic: 'funding' as const, symbol: 'SOL', speaker: 'other' as const, text: '' };

  it('contradicts a wrong funding sign from a real venue, and names the venue', async () => {
    const f = new FactChecker(market({ fundingPct: 0.008, fundingIntervalH: 8, fundingSource: 'Bybit', fundingSynthetic: false }), unlocks, now);
    expect(await f.check({ ...funding, sign: -1 })).toEqual({ verdict: 'contradicted', detail: 'funding is +0.008%/8h', source: 'Bybit' });
    expect((await f.check({ ...funding, sign: 1 })).verdict).toBe('confirmed');
  });

  it('refuses to judge from testnet or snapshot funding (regression: placeholder funding)', async () => {
    const f = new FactChecker(market({ fundingPct: 0.01, fundingSource: 'testnet', fundingSynthetic: true }), unlocks, now);
    expect((await f.check({ ...funding, sign: -1 })).verdict).toBe('unverified');
  });

  it('checks 24h change and price only against live data', async () => {
    const live = new FactChecker(market({ change24hPct: -9.8, source: 'Bybit' }), unlocks, now);
    const change = { kind: 'claim' as const, topic: 'change' as const, symbol: 'SOL', speaker: 'other' as const, text: '', value: 3, sign: -1 as const };
    expect(await live.check(change)).toMatchObject({ verdict: 'contradicted', detail: 'SOL is ▼9.8% 24h', source: 'Bybit' });
    const fake = new FactChecker(market({ change24hPct: -9.8, synthetic: true }), unlocks, now);
    expect((await fake.check(change)).verdict).toBe('unverified');
  });

  it('checks unlock timing against the window, and never says NO about a coin it has no data for', async () => {
    const f = new FactChecker(market(null), unlocks, now);
    const base = { kind: 'claim' as const, topic: 'unlock' as const, symbol: 'HYPE', speaker: 'other' as const, text: '' };
    expect((await f.check({ ...base, when: 'next week' })).verdict).toBe('confirmed');
    expect((await f.check({ ...base, when: 'tomorrow' })).verdict).toBe('contradicted');
    expect((await f.check({ ...base, symbol: 'SOL', when: 'next week' })).verdict).toBe('unverified');
  });
});
