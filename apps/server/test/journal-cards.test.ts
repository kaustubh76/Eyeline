import { G2_METRICS, isExecuting, layoutCard, LENS, LENS_GLYPHS, type Card } from '@eyeline/conversation-kit';
import { describe, expect, it } from 'vitest';
import type { AnchorStatus, PinCode, PinResult } from '../src/anchor-service.js';
import { deskViewCard } from '../src/desk/cards.js';
import { journalCard, notPinnedCard, pinnedCard, pinningCard, wrapLens } from '../src/journal-cards.js';

const NOW = Date.parse('2026-11-27T12:05:00Z');
const ALLOWED = new RegExp(`^[\\x20-\\x7E${LENS_GLYPHS}]*$`, 'u');

/** Within 530 px of the G2 font, verified glyphs only, at most 3 body lines; never a decision, nothing on it executes. */
function expectFits(card: Card) {
  const f = layoutCard(card, NOW);
  for (const line of [f.title, ...f.body, f.hint]) {
    expect(G2_METRICS.width(line), line).toBeLessThanOrEqual(LENS.maxPx);
    expect(line, line).toMatch(ALLOWED);
    expect(line.endsWith('...'), `cut: ${line}`).toBe(false);
  }
  expect(f.body.length).toBeLessThanOrEqual(LENS.maxBodyLines);
  expect(card.tone).not.toBe('decision');
  for (const a of card.actions) expect(isExecuting(a.intent)).toBe(false);
}

const HEAD = '5a32dc00ee'.padEnd(64, '0');
const base: AnchorStatus = {
  mode: 'journal',
  address: '0xc05A91031e1F580071035573dbb0485B35CDF005',
  role: 'owner',
  everyMin: 15,
  today: { day: '2026-11-27', entries: 174, chainOk: true, head: HEAD, pinned: 168 },
  last: { tx: `0x95be03a1${'f'.repeat(56)}`, url: 'https://sepolia.basescan.org/tx/0x95', at: '2026-11-27T11:05:08.000Z', heads: [{ day: '2026-11-27', seq: 168, head: HEAD }], block: 64_278_200, time: '2026-11-27T11:05:10.000Z' },
  pending: 6,
  next: [{ day: '2026-11-27', seq: 174, head: HEAD }],
  alarms: [],
  budget: { used: 9, cap: 1500 },
};
/** 00:02 UTC: nothing today yet, yesterday's last entries not pinned. */
const afterMidnight: AnchorStatus = { ...base, today: { day: '2026-11-28', entries: 0, chainOk: true, pinned: 0 }, pending: 4, next: [{ day: '2026-11-27', seq: 178, head: HEAD }] };
/** A pin that carries two days: yesterday's tail and today's first entries. */
const twoDays: AnchorStatus = { ...afterMidnight, today: { day: '2026-11-28', entries: 3, chainOk: true, head: HEAD, pinned: 0 }, pending: 7, next: [{ day: '2026-11-27', seq: 1178, head: HEAD }, { day: '2026-11-28', seq: 1003, head: HEAD }] };
const states: AnchorStatus[] = [
  base,
  { ...base, last: { ...base.last!, block: undefined, time: undefined } },
  { ...base, role: 'follower', heldBy: 90162 },
  { ...base, pending: 0, next: [], today: { ...base.today, pinned: 174 } },
  { ...base, mode: 'demo', address: '0xDe70000000000000000000000000000000000002' },
  { ...base, mode: 'off', reason: 'demo mode (EYELINE_MOCK): JOURNAL_ANCHOR=demo pins with the demo wallet', address: undefined },
  { ...base, mode: 'off', reason: 'no Coinbase key: set COINBASE_API_KEY_ID/SECRET, then npm run wallet:setup', today: { day: '2026-11-27', entries: 0, chainOk: true, pinned: 0 }, last: undefined },
  { ...base, alarms: [{ day: '2026-11-27', reason: 'entry #66 no longer matches its anchor (the day was rewritten)' }] },
  { ...base, last: undefined, today: { ...base.today, entries: 1, pinned: 0 }, pending: 1 },
  { ...base, today: { ...base.today, entries: 1234, pinned: 1200 }, pending: 34, role: 'follower', heldBy: 1234567 },
  afterMidnight,
  twoDays,
  { ...twoDays, inflight: [{ day: '2026-11-27', seq: 1170, head: HEAD }] },
  { ...base, everyMin: 30 },
];
const pinned: PinResult = {
  ok: true,
  code: 'pinned',
  detail: 'block 64280000',
  record: { v: 1, at: '2026-11-27T12:05:41.000Z', tx: `0x9bd9baf1${'e'.repeat(56)}`, from: base.address!, heads: [{ day: '2026-11-27', seq: 174, head: HEAD }] },
  block: 64_280_000,
  time: '2026-11-27T12:05:42.000Z',
  feeWei: 153_000_000_000n,
};

describe('the decision journal on the lens', () => {
  it('every state fits the G2 lens, and nothing on it is a decision or executes', () => {
    for (const s of states) {
      expectFits(journalCard(s, NOW));
      expectFits(pinningCard(s, NOW));
    }
    expectFits(pinnedCard(pinned, base, NOW));
    expectFits(pinnedCard(pinned, { ...base, mode: 'demo' }, NOW));
    const long = "Coinbase rejected the API key (401): check COINBASE_API_KEY_ID and COINBASE_API_SECRET, and that the key's IP allowlist (if it has one) holds this machine's IPv4 address";
    const codes: PinCode[] = ['nothing_new', 'off', 'no_gas', 'budget', 'out_of_step', 'not_mined', 'no_answer', 'too_soon', 'demo_limit', 'error', 'sent'];
    for (const code of codes) expectFits(notPinnedCard({ ok: false, code, detail: long }, NOW));
  });

  it('says how much is pinned, the last block, the cadence and the wallet; a tap pins now', () => {
    const f = layoutCard(journalCard(base, NOW), NOW);
    expect(f.title).toBe('JOURNAL: 174 ENTRIES TODAY, 168 PINNED');
    expect(f.body).toEqual(['last pin block 64,278,200 | 11:05 UTC', '6 newer not pinned | auto every 15 min', 'wallet 0xc05A…F005 | Base Sepolia testnet']);
    expect(f.hint).toBe('tap pin now | 2x close');
    expect(layoutCard(journalCard(states[2]!, NOW), NOW).body[1]).toBe('6 newer not pinned | pid 90162 pins every 15 min');
    const p = layoutCard(pinnedCard(pinned, base, NOW), NOW);
    expect(p.title).toBe('PINNED ON BASE: BLOCK 64,280,000');
    expect(p.body).toEqual(['2026-11-27 entries 1-174 | 12:05:42 UTC', 'tx 0x9bd9baf1… | fee 0.000000153 ETH', 'check it: npm run journal:proof']);
    expect(layoutCard(pinnedCard(pinned, { ...base, mode: 'demo' }, NOW), NOW).body[2]).toBe('DEMO wallet: a throwaway, not the proof');
    expect(layoutCard(journalCard(states[5]!, NOW), NOW).hint).toBe('2x close'); // pinning off: no pin action
    expect(layoutCard(journalCard(states[7]!, NOW), NOW).title).toBe('JOURNAL ALARM: 2026-11-27');
  });

  it("just after midnight: yesterday's tail is still to pin, and a pin names every day it carries", () => {
    const j = layoutCard(journalCard(afterMidnight, NOW), NOW);
    expect(j.title).toBe('JOURNAL: NO ENTRIES TODAY');
    expect(j.body[1]).toBe('4 newer not pinned | auto every 15 min');
    expect(j.hint).toBe('tap pin now | 2x close');
    expect(layoutCard(pinningCard(afterMidnight, NOW), NOW).body[0]).toBe('2026-11-27 entries 1-178 | head 5a32dc00ee…');
    expect(layoutCard(pinningCard(twoDays, NOW), NOW).body[0]).toBe('11-27 1-1178, 11-28 1-1003');
    // A request in flight is what goes out first, exactly as it was.
    expect(layoutCard(pinningCard({ ...twoDays, inflight: [{ day: '2026-11-27', seq: 1170, head: HEAD }] }, NOW), NOW).body[0]).toBe('2026-11-27 entries 1-1170 | head 5a32dc00ee…');
    const both: PinResult = { ...pinned, record: { ...pinned.record!, heads: twoDays.next } };
    expectFits(pinnedCard(both, twoDays, NOW));
    expect(layoutCard(pinnedCard(both, twoDays, NOW), NOW).body[0]).toBe('11-27 1-1178, 11-28 1-1003 | 12:05:42 UTC');
    // The cadence shown is the real one (stretched to last the month's budget).
    expect(layoutCard(journalCard({ ...base, everyMin: 30 }, NOW), NOW).body[1]).toBe('6 newer not pinned | auto every 30 min');
  });

  it('each state is a new card (a tap on it is never stale), sticky until it expires', () => {
    const a = journalCard(base, NOW);
    const b = pinningCard(base, NOW);
    expect(a.id).not.toBe(b.id);
    expect(a).toMatchObject({ kind: 'view', entityKey: 'view:journal', sticky: true, expiresAtMs: NOW + 60_000 });
    expect(b.kind).toBe('result');
  });

  it('the Desk view opens it with a tap', () => {
    const c = deskViewCard([], NOW, { fundingTodayUsd: 0, journal: true });
    expect(layoutCard(c, NOW).hint).toBe('tap journal | 2x close');
    expect(c.actions[0]!.intent).toEqual({ type: 'custom', name: 'journal_view' });
    expect(layoutCard(deskViewCard([], NOW, { fundingTodayUsd: 0 }), NOW).hint).toBe('2x close');
  });

  it('long reasons wrap across lens lines instead of being cut mid-line', () => {
    const w = wrapLens('word '.repeat(80).trim(), 2);
    expect(w).toHaveLength(2);
    for (const l of w) expect(G2_METRICS.width(l)).toBeLessThanOrEqual(LENS.maxPx);
    expect(wrapLens('short', 2)).toEqual(['short']);
  });
});
