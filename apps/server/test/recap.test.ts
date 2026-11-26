import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyLedger, G2_METRICS, LENS } from '@eyeline/conversation-kit';
import { describe, expect, it } from 'vitest';
import { speakable, renderScript, type DemoScript } from '../src/demo.js';
import { chunkHtml, escapeHtml } from '../src/integrations/telegram-bot.js';
import { messageCard, relevance, smartReplies, withDictation } from '../src/integrations/telegram-inbox.js';
import type { InboxMessage } from '../src/integrations/telegram-user.js';
import { Pairing } from '../src/pairing.js';
import { asCommitment, buildRecap, followupHtml, recapLens, shortTask } from '../src/recap.js';
import { Store } from '../src/store.js';
import { parseClient } from '../src/validate.js';

const tmpStore = () => new Store(mkdtempSync(join(tmpdir(), 'eyeline-test-')));

describe('recap', () => {
  const ledger = emptyLedger();
  ledger.mentions.push({ symbol: 'SOL', speaker: 'other', tMs: 0, price: 60, source: 'Bybit' });
  ledger.followups.push({ tMs: 1, speaker: 'other', item: { text: 'Can you send me the deck by Thursday?', due: 'by thursday', owner: 'you' } });
  ledger.followups.push({ tMs: 2, speaker: 'other', item: { text: 'And intro me to Aisha next week.', due: 'next week', owner: 'you' } });
  ledger.followups.push({ tMs: 3, speaker: 'other', item: { text: "I'll send you the term sheet tomorrow.", due: 'tomorrow', owner: 'them' } });
  ledger.moves.push({ tMs: 4, speaker: 'other', item: { symbol: 'SOL', op: 'trim', fraction: 0.5, text: "I'm trimming half my SOL" } });
  ledger.moves.push({ tMs: 5, speaker: 'self', item: { symbol: 'SOL', op: 'trim', fraction: 0.5, text: "I'll trim half my SOL" } });
  const r = buildRecap({
    ledger,
    durationMs: 18 * 60_000,
    startedAt: new Date('2026-11-25T10:00:00'),
    meetingTitle: 'Coffee w/ Rahul',
    counterpart: { name: 'Rahul Mehta', telegram: '@rahul' },
    fills: [{ ok: true, symbol: 'ETH', side: 'BUY', qty: 0.06, avgPrice: 1655, orderId: 77, venue: 'Binance Futures testnet', stop: { requested: 1610, placed: false, error: 'rejected' } }],
    quotesNow: new Map([['SOL', { symbol: 'SOL', price: 66, source: 'Bybit' }]]),
    venue: 'Binance Futures testnet',
  });

  it('turns requests and promises into your commitments', () => {
    expect(asCommitment('Can you send me the deck by Thursday?', 'other')).toBe("I'll send you the deck by Thursday");
    expect(asCommitment("Done. I'll send you the deck by Thursday.", 'self')).toBe("I'll send you the deck by Thursday");
    expect(shortTask('And intro me to Aisha next week.', 'other')).toBe('intro Aisha');
    expect(shortTask("I'll send you the deck by Thursday.")).toBe('deck');
  });

  it('drafts a follow-up from what you owe, never from what they owe', () => {
    expect(r.followupMessage).toBe("Great to meet today, Rahul. As promised, I'll send you the deck by Thursday and intro you to Aisha next week.");
    expect(r.followups.map((f) => f.owner)).toEqual(['you', 'you', 'them']);
    expect(r.followups[0]?.dueIso?.slice(0, 10)).toBe('2026-11-26');
  });

  it("lists the other person's own trades under their calls; yours are your actions", () => {
    expect(r.theirCalls).toEqual(['TRIM 50% SOL: "I\'m trimming half my SOL"']);
    expect(r.yourCalls).toEqual([]);
  });

  it('reports price at mention vs now with its source, and a stop that was not set', () => {
    expect(r.coins[0]).toBe('SOL: 60.00 when mentioned -> 66.00 now (+10.0%) [Bybit]');
    expect(r.actions[0]).toContain('STOP NOT SET');
  });

  it('fits the lens', () => {
    const lens = recapLens(r, ['Telegram']);
    expect(lens.lines).toEqual(['1 trade | 0 calls | 0 NO', 'you owe: deck Thu, intro Aisha Mon', 'sent: Telegram']);
    for (const l of [lens.title, ...lens.lines]) expect(G2_METRICS.width(l)).toBeLessThanOrEqual(LENS.maxPx);
  });

  it('nudges a day later with price moves and what is still open', () => {
    const html = followupHtml(r, new Map([['SOL', { symbol: 'SOL', price: 72 }]]))!;
    expect(html).toContain('+20.0%');
    expect(html).toContain('Still open');
    expect(html).not.toContain('term sheet'); // theirs, not yours
  });
});

describe('telegram helpers', () => {
  it('chunks long HTML at line boundaries without splitting entities', () => {
    const line = `• ${escapeHtml('A & B <c> '.repeat(30))}`;
    const chunks = chunkHtml(Array(40).fill(line).join('\n'), 3900);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(3900);
      expect(/&[a-z]*$/.test(c)).toBe(false);
    }
    expect(chunks.join('\n')).toBe(Array(40).fill(line).join('\n'));
  });

  const msg = (over: Partial<InboxMessage> = {}): InboxMessage => ({
    key: '1:10',
    chatId: '1',
    msgId: 10,
    chatTitle: 'Desk',
    sender: 'Alex Kim',
    text: 'SOL just broke 70, want me to hedge?',
    date: 0,
    isPrivate: false,
    mentionsMe: false,
    ...over,
  });

  it('keeps calm during a conversation: only the counterpart, mentions and your coins break through', () => {
    const live = { live: true, counterpartIds: new Set(['99']), held: new Set(['SOL']) };
    expect(relevance(msg(), live)).toMatchObject({ show: true, reason: 'about your SOL' });
    expect(relevance(msg({ text: 'lunch?' }), live).show).toBe(false);
    expect(relevance(msg({ chatId: '99', text: 'running 5 min late' }), live)).toMatchObject({ show: true, priority: 70 });
    expect(relevance(msg({ text: 'lunch?' }), { ...live, live: false }).show).toBe(true);
    for (const m of [msg(), msg({ chatId: '99' }), msg({ mentionsMe: true })]) expect(relevance(m, live).priority).toBeLessThan(80);
  });

  it('suggests context-aware replies without any AI', () => {
    const r = smartReplies(msg(), { live: true, counterpartIds: new Set(), held: new Set(), minutesLeft: 22 });
    expect(r[0]).toBe('In a meeting - back in ~20 min');
    expect(r).toContain('Yes, go ahead');
  });

  it('a message card sends exactly the reply on screen, as an executing action', () => {
    const c = messageCard(msg(), ['Yes, go ahead', 'Call you after'], 55, 0);
    expect(c.lines).toEqual(['"SOL just broke 70, want me to hedge?"', '> Yes, go ahead']);
    expect(c.actions[0]?.intent).toMatchObject({ type: 'custom', name: 'send_reply', payload: { text: 'Yes, go ahead', executes: true } });
    const d = withDictation(c, '1:10', 'Hedge half, back at 4');
    expect(d.lines[1]).toBe('> Hedge half, back at 4');
    expect(d.rev).toBe(c.rev + 1);
  });
});

describe('pairing', () => {
  it('issues a device token on the right code, accepts the token later', () => {
    const p = new Pairing(tmpStore(), '123456');
    const r = p.pair('1.1.1.1', 'dev-a', { code: '123456' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(p.pair('1.1.1.1', 'dev-a', { token: r.token })).toMatchObject({ ok: true });
    expect(p.pair('1.1.1.1', 'dev-b', { token: r.token })).toMatchObject({ ok: false });
  });

  it('locks an address out after five wrong codes', () => {
    let t = 0;
    const p = new Pairing(tmpStore(), '123456', () => t);
    for (let i = 0; i < 5; i++) expect(p.pair('2.2.2.2', 'x', { code: '000000' }).ok).toBe(false);
    expect(p.pair('2.2.2.2', 'x', { code: '123456' })).toEqual({ ok: false, reason: 'locked' });
    expect(p.pair('3.3.3.3', 'x', { code: '123456' }).ok).toBe(true);
    t = 11 * 60_000;
    expect(p.pair('2.2.2.2', 'x', { code: '123456' }).ok).toBe(true);
  });
});

describe('client message validation', () => {
  it('accepts well-formed messages and drops everything else', () => {
    expect(parseClient('{"t":"input","gesture":"click","cardId":"mng-1","rev":2,"shownForMs":900}')).toMatchObject({ t: 'input', gesture: 'click', rev: 2 });
    expect(parseClient('{"t":"input","gesture":"rm -rf"}')).toBeNull();
    expect(parseClient('{"t":"hello","deviceId":"../etc"}')).toBeNull();
    expect(parseClient('not json')).toBeNull();
    expect(parseClient('{"t":"menu","item":"toggle"}')).toEqual({ t: 'menu', item: 'toggle' });
  });
});

describe('demo script', () => {
  it('speaks prices the way people do', () => {
    expect(speakable(1607.3)).toBe('1,610');
    expect(speakable(68.84)).toBe('69');
    expect(speakable(6.48)).toBe('6.48');
  });

  it('fills tokens from the live market so the lines always fit today', async () => {
    const market = { getQuote: async (s: string) => ({ symbol: s, price: s === 'ETH' ? 1655 : 68.6, fundingPct: 0.008 }) };
    const script: DemoScript = {
      title: 't',
      steps: [
        { at: 0, speaker: 'self', text: "I'm going long ETH here, stop at {stop:ETH:-3%}." },
        { at: 1, speaker: 'other', text: 'Funding on SOL is {funding:SOL:wrong} right now, {crowd:SOL:wrong} are crowded.' },
      ],
    };
    const out = await renderScript(script, market);
    expect(out.steps[0]?.text).toBe("I'm going long ETH here, stop at 1,610.");
    expect(out.steps[1]?.text).toBe('Funding on SOL is negative right now, shorts are crowded.');
  });
});
