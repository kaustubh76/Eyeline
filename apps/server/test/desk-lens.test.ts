import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detect, G2_METRICS, LENS, LENS_GLYPHS, layoutCard, withVariant, type Card } from '@eyeline/conversation-kit';
import { FactChecker } from '../src/facts.js';
import { FundingBoard } from '../src/desk/board.js';
import { carryCard, deskViewCard, flipCard, fundingAcross, guardCard, held, pairDecisionCard, usd } from '../src/desk/cards.js';
import { bestCarry } from '../src/desk/carry.js';
import { PaperBook, PaperVenue } from '../src/desk/paper.js';
import { PairBook, PairExecutor, pairHealth } from '../src/desk/pairs.js';
import type { Book, FundingPrint, LotRule, PerpTicker, VenueFeed, VenueId } from '../src/desk/types.js';
import { DeribitTestnet, assertDeribitTestnet } from '../src/exchange/deribit.js';
import { Store } from '../src/store.js';

const NOW = Date.now();
const tk = (venue: VenueId, rate: number, intervalH: number, mark = 70.85): PerpTicker => ({ venue, symbol: 'SOL', market: 'SOL', mult: 1, bid: mark - 0.01, ask: mark + 0.01, mark, rate, intervalH, at: Date.now(), source: venue });

class Feed implements VenueFeed {
  constructor(
    readonly id: VenueId,
    private readonly t: () => PerpTicker,
  ) {}
  async tickers() {
    return [this.t()];
  }
  async book(symbol: string): Promise<Book> {
    const m = this.t().mark!;
    return { venue: this.id, symbol, bids: [[m - 0.01, 5000]], asks: [[m + 0.01, 5000]], at: Date.now() };
  }
  async lot(): Promise<LotRule> {
    return { step: 0.01, min: 0.01 };
  }
  async fundingHistory(): Promise<FundingPrint[]> {
    return [];
  }
}

const ALLOWED = new RegExp(`^[\\x20-\\x7E${LENS_GLYPHS}]*$`, 'u');

/** Every line of every variant: within 530 px, only glyphs G2 renders, at most 3 body lines. */
function expectFits(card: Card) {
  const all = card.variants?.length ? card.variants.map((_, i) => withVariant(card, i)) : [card];
  for (const c of all) {
    const f = layoutCard(c, NOW);
    for (const line of [f.title, ...f.body, f.hint]) {
      expect(G2_METRICS.width(line), line).toBeLessThanOrEqual(LENS.maxPx);
      expect(line, line).toMatch(ALLOWED);
      expect(line.endsWith('...'), `cut: ${line}`).toBe(false);
    }
    expect(f.body.length).toBeLessThanOrEqual(LENS.maxBodyLines);
  }
}

async function fixture() {
  const board = new FundingBoard([new Feed('bybit', () => tk('bybit', 0.0004, 8)), new Feed('hyperliquid', () => tk('hyperliquid', -0.00002, 1))]);
  await board.refresh();
  const store = new Store(mkdtempSync(join(tmpdir(), 'eyeline-lens-')));
  const paper = new PaperBook(store);
  const v = { bybit: new PaperVenue('bybit', board, paper), hyperliquid: new PaperVenue('hyperliquid', board, paper) } as Record<VenueId, PaperVenue>;
  const exec = new PairExecutor((x) => v[x], new PairBook(store), board, null);
  const carry = bestCarry('SOL', board.tickersFor('SOL'))!;
  const o = await exec.open(carry, 200, { clientId: 'c1', actor: 'lens' });
  if (!o.ok) throw new Error(o.error);
  return { board, v, carry, pair: o.pair };
}

describe('desk cards on the lens', () => {
  it('carry, pair decision, guard, flip and the desk view all fit 530 px with verified glyphs', async () => {
    const { board, v, carry, pair } = await fixture();
    expectFits(carryCard(carry, NOW, { sizeUsd: 200, realized24hAprPct: 48 }));
    const decision = pairDecisionCard(carry, NOW, { shortLabel: 'Deribit testnet', longLabel: 'HL testnet', startUsd: 200, maxLegUsd: 500, byVoice: true });
    expectFits(decision);
    expect(layoutCard(decision, NOW).title).toBe('▶ OPEN SOL CARRY $200/LEG?');
    expect(layoutCard(decision, NOW).hint).toBe('tap open | 2x no | swipe size');
    board.setDemoShock('SOL', 1.25);
    const h = pairHealth(pair, { short: await v.bybit.position('SOL'), long: await v.hyperliquid.position('SOL') }, board);
    expect(h.level).toBe('urgent');
    const g = guardCard(h, NOW, { demo: true });
    expectFits(g);
    expect(g.priority).toBeGreaterThanOrEqual(80); // urgent: interrupts
    expect(layoutCard(g, NOW).hint).toBe('tap trim both 25% | 2x keep | swipe size');
    expect(g.lines.join(' ')).toContain('DEMO PRICE');
    board.setDemoShock('SOL', 1);
    expectFits(flipCard({ ...h, carryNowAprPct: -6.4, netUsd: 37.12, fundingUsd: 40.3 }, NOW + 2 * 86_400_000));
    expectFits(deskViewCard([h, h, h], NOW, { fundingTodayUsd: 12.5 }));
    expectFits(deskViewCard([], NOW, { fundingTodayUsd: 0, best: carry }));
  });

  it('money actions are executing intents, so the confirm checks apply', async () => {
    const { carry } = await fixture();
    const d = pairDecisionCard(carry, NOW, { shortLabel: 'Bybit paper', longLabel: 'HL paper', startUsd: 300, maxLegUsd: 500 });
    const tap = d.actions.find((a) => a.gesture === 'click')!;
    expect(tap.intent).toMatchObject({ type: 'custom', name: 'desk_open', payload: { executes: true, usd: 300 } });
    expect(d.variants!.map((x) => x.title)).toEqual(['OPEN SOL CARRY $100/LEG?', 'OPEN SOL CARRY $200/LEG?', 'OPEN SOL CARRY $300/LEG?', 'OPEN SOL CARRY $500/LEG?']);
    // the cap holds whatever was said
    expect(pairDecisionCard(carry, NOW, { shortLabel: 'a', longLabel: 'b', startUsd: 2000, maxLegUsd: 500 }).title).toBe('OPEN SOL CARRY $500/LEG?');
  });

  it('formats', () => {
    expect(usd(0.42)).toBe('+$0.42');
    expect(usd(-41.3)).toBe('-$41.30');
    expect(usd(1234)).toBe('+$1.2k');
    expect(held(40 * 60_000)).toBe('40m');
    expect(held(5 * 3_600_000)).toBe('5h');
    expect(held(51 * 3_600_000)).toBe('2d 3h');
    const lines = fundingAcross([tk('bybit', 0.0001, 8), tk('hyperliquid', -0.00001, 1), tk('deribit', 0, 8), tk('binance', 0.00007, 8)]);
    expect(lines[0]).toBe('Bybit +0.010% | Binance +0.007% | Deribit 0.000%');
    expect(lines[1]).toBe('HL -0.008%');
  });
});

/* ------------------------------ funding fact check across venues ------------------------------ */

describe('funding claims checked against every live venue', () => {
  const checker = (rows: { venue: string; pct8h: number }[]) => {
    const f = new FactChecker({ getQuote: async () => null }, { events: [], label: '' });
    f.useFundingBoard(() => rows);
    return f;
  };
  const claim = (sign: 1 | -1) => ({ kind: 'claim' as const, topic: 'funding' as const, symbol: 'SOL', sign, speaker: 'other' as const, text: 'funding on SOL is negative' });

  it('NO only when every live venue says the opposite, naming the extremes', async () => {
    const r = await checker([{ venue: 'Bybit', pct8h: 0.01 }, { venue: 'Binance', pct8h: 0.007 }, { venue: 'HL', pct8h: 0.004 }]).check(claim(-1));
    expect(r).toEqual({ verdict: 'contradicted', detail: 'funding is positive on 3 of 3 venues', source: 'Bybit +0.010% | HL +0.004% /8h' });
  });

  it('venues that disagree give ??, never NO', async () => {
    const r = await checker([{ venue: 'Bybit', pct8h: 0.01 }, { venue: 'HL', pct8h: -0.008 }]).check(claim(-1));
    expect(r.verdict).toBe('unverified');
    expect(r.detail).toBe('venues disagree: 1 of 2 negative');
  });

  it('"funding is crazy" is a checkable claim', () => {
    expect(detect('Funding on SOL is crazy right now', 'other').find((d) => d.kind === 'claim')).toMatchObject({ topic: 'funding', sign: 1, symbol: 'SOL' });
  });
});

/* ------------------------------ Deribit testnet ------------------------------ */

function deribitFetch(handler: (method: string, params: URLSearchParams) => unknown): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    const method = u.pathname.replace('/api/v2/', '');
    calls.push(`${method}?${u.searchParams.toString()}`);
    const r = handler(method, u.searchParams);
    if (r instanceof Error) return new Response(JSON.stringify({ error: { message: r.message } }), { status: 400 });
    return new Response(JSON.stringify({ result: r }), { status: 200 });
  }) as typeof fetch & { calls: string[] };
  f.calls = calls;
  return f;
}

describe('Deribit testnet leg', () => {
  it('refuses anything but test.deribit.com', () => {
    expect(() => assertDeribitTestnet('https://www.deribit.com')).toThrow(/only trades the Deribit testnet/);
    expect(() => new DeribitTestnet({ clientId: 'a', clientSecret: 'b', base: 'https://www.deribit.com', maxNotionalUsd: 500 })).toThrow();
  });

  it('places a market order by coin amount on the lot grid, labelled with the card id; a repeat returns the same fill', async () => {
    const filled: Record<string, unknown> = {};
    const f = deribitFetch((m, p) => {
      if (m === 'public/auth') return { access_token: 't', expires_in: 900 };
      if (m === 'public/get_instruments') return [{ instrument_name: 'SOL_USDC-PERPETUAL', min_trade_amount: 0.1, contract_size: 0.1, taker_commission: 0.00035 }];
      if (m === 'private/get_order_state_by_label') return filled[p.get('label')!] ? [filled[p.get('label')!]] : [];
      if (m === 'private/sell') {
        const o = { order_id: 'USDC-1', order_state: 'filled', filled_amount: Number(p.get('amount')), average_price: 70.84, label: p.get('label') };
        filled[p.get('label')!] = o;
        return { order: o, trades: [{ price: 70.84, amount: Number(p.get('amount')), fee: 0.0049 }] };
      }
      return new Error(`unexpected ${m}`);
    });
    const d = new DeribitTestnet({ clientId: 'a', clientSecret: 'b', maxNotionalUsd: 500, fetchImpl: f });
    const r = await d.market('SOL', 'sell', 2.83, { clientId: 'pair-abc-s' });
    expect(r).toMatchObject({ ok: true, qty: 2.8, avgPx: 70.84, orderId: 'USDC-1', mode: 'testnet' });
    expect(f.calls.find((c) => c.startsWith('private/sell'))).toContain('amount=2.8');
    expect(f.calls.find((c) => c.startsWith('private/sell'))).toContain('label=pair-abc-s');
    const again = await d.market('SOL', 'sell', 2.83, { clientId: 'pair-abc-s' });
    expect(again.orderId).toBe('USDC-1');
    expect(f.calls.filter((c) => c.startsWith('private/sell'))).toHaveLength(1);
  });

  it('says plainly why an order failed', async () => {
    const f = deribitFetch((m) => {
      if (m === 'public/auth') return { access_token: 't', expires_in: 900 };
      if (m === 'public/get_instruments') return [{ instrument_name: 'SOL_USDC-PERPETUAL', min_trade_amount: 0.1, contract_size: 0.1 }];
      if (m === 'private/get_order_state_by_label') return [];
      return new Error('not_enough_funds');
    });
    const d = new DeribitTestnet({ clientId: 'a', clientSecret: 'b', maxNotionalUsd: 500, fetchImpl: f });
    expect((await d.market('SOL', 'buy', 1, { clientId: 'x' })).error).toBe('not enough test USDC on Deribit');
    expect((await d.market('DOGWIF', 'buy', 1, { clientId: 'y' })).error).toMatch(/no USDC perpetual/);
  });
});
