import type { MarketProvider } from '@eyeline/conversation-kit';
import { emptyLedger } from '@eyeline/conversation-kit';
import { describe, expect, it } from 'vitest';
import { DemoExchange } from '../src/exchange/demo.js';
import { buildRecap } from '../src/recap.js';

describe('RCP-02: the recap title', () => {
  it('reads YYYY-MM-DD HH:MM UTC, the clock its id uses, wherever the server runs', () => {
    const r = buildRecap({ ledger: emptyLedger(), durationMs: 12 * 60_000, startedAt: new Date('2026-11-29T07:05:00Z'), meetingTitle: 'Coffee w/ Rahul', fills: [], quotesNow: new Map(), venue: 'demo' });
    expect(r.title).toBe('Coffee w/ Rahul | 2026-11-29 07:05 UTC | 12 min');
    expect(r.id.startsWith('2026-11-29')).toBe(true);
  });
});

describe('the demo book', () => {
  const market = (synthetic = false): MarketProvider => ({ getQuote: async (s) => ({ symbol: s, price: s === 'ETH' ? 3413 : s === 'BTC' ? 95_000 : 241.3, synthetic }) });

  it('opens with real lot steps: $100 of ETH at 3,413 is 0.029 ETH, not 0.02', async () => {
    const f = await new DemoExchange(market()).open('ETH', 'long', 100);
    expect(f).toMatchObject({ ok: true, qty: 0.029 });
  });

  it('says when its marks are the offline snapshot', async () => {
    const live = new DemoExchange(market(false));
    await live.getPositions();
    expect(live.venue).toBe('Demo book (live prices)');
    const offline = new DemoExchange(market(true));
    await offline.getPositions();
    expect(offline.venue).toBe('Demo book (snapshot prices)');
  });
});
