import type { Quote } from '@eyeline/conversation-kit';
import { describe, expect, it } from 'vitest';
import { FactChecker } from '../src/facts.js';

const market = (q: Partial<Quote>) => ({ getQuote: async (symbol: string): Promise<Quote> => ({ symbol, price: 3413, change24hPct: 1.2, source: 'Bybit', ...q }) });
const checker = (q: Partial<Quote> = {}) => new FactChecker(market(q), { events: [], label: 'test' });
const claim = (o: Record<string, unknown>) => ({ kind: 'claim' as const, speaker: 'other' as const, text: 'x', symbol: 'ETH', ...o }) as never;

describe('claim checks never say NO without data for the exact claim (CLM-07)', () => {
  it('a "price" nowhere near the live price (under half, over double) is ??, not NO', async () => {
    expect(await checker().check(claim({ topic: 'price', value: 2 }))).toMatchObject({ verdict: 'unverified', detail: 'ETH is 3,413' });
    expect(await checker().check(claim({ topic: 'price', value: 9000 }))).toMatchObject({ verdict: 'unverified' });
    // CLM-03 unchanged for a real price claim
    expect(await checker().check(claim({ topic: 'price', value: 2900 }))).toMatchObject({ verdict: 'contradicted' });
    expect(await checker().check(claim({ topic: 'price', value: 3400 }))).toMatchObject({ verdict: 'confirmed' });
  });

  it('a change over another window than 24h is ??, with the 24h figure for context', async () => {
    expect(await checker().check(claim({ topic: 'change', value: 8, sign: -1, window: 'other' }))).toMatchObject({ verdict: 'unverified', detail: 'ETH is ▲1.2% 24h (24h data only)' });
    expect(await checker().check(claim({ topic: 'change', value: 8, sign: -1 }))).toMatchObject({ verdict: 'contradicted' }); // CLM-02 unchanged
  });
});

describe('funding on one venue (CLM-01)', () => {
  it('judges "flat" per 8 h, so an hourly venue is not 8 times looser', async () => {
    // Hyperliquid-style hourly rate 0.0001%/1h = 0.0008%/8h: not flat, so a "negative" claim is a NO
    expect(await checker({ fundingPct: 0.0001, fundingIntervalH: 1, fundingSource: 'Hyperliquid' }).check(claim({ topic: 'funding', sign: -1 }))).toMatchObject({ verdict: 'contradicted' });
    // 0.00005%/1h = 0.0004%/8h: flat
    expect(await checker({ fundingPct: 0.00005, fundingIntervalH: 1 }).check(claim({ topic: 'funding', sign: -1 }))).toMatchObject({ verdict: 'unverified', detail: 'funding is 0.000%/1h (flat)' });
  });

  it('a tiny negative reads 0.000%, never -0.000%; a real rate keeps its sign', async () => {
    expect(await checker({ fundingPct: -0.0001, fundingIntervalH: 8 }).check(claim({ topic: 'funding', sign: -1 }))).toMatchObject({ verdict: 'unverified', detail: 'funding is 0.000%/8h (flat)' });
    expect(await checker({ fundingPct: 0.01, fundingIntervalH: 8 }).check(claim({ topic: 'funding', sign: -1 }))).toMatchObject({ verdict: 'contradicted', detail: 'funding is +0.010%/8h' });
  });
});
