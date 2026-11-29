import { describe, expect, it } from 'vitest';
import { CueEngine } from '../src/engine.js';
import { G2_METRICS, LENS, layoutCard, lensSafe, renderCard } from '../src/format.js';
import { ConversationPipeline } from '../src/pipeline.js';
import { ScriptedStt } from '../src/stt.js';
import { resolveDue } from '../src/time.js';
import { isExecuting, type ContextProviders, type Position, type TranscriptSegment } from '../src/types.js';

const SOL_POS: Position = { symbol: 'SOL', side: 'long', size: 12, entry: 66.15, mark: 68.99, leverage: 3, liqPrice: 44.8, pnlPct: 12.9 };

function providers(): ContextProviders {
  return {
    market: {
      getQuote: async (s) => ({ symbol: s, price: s === 'SOL' ? 68.99 : 1681.4, change24hPct: -9.8, fundingPct: 0.01, fundingIntervalH: 8, source: 'Bybit' }),
    },
    positions: {
      getPosition: async (s) => (s === 'SOL' ? SOL_POS : null),
      getPositions: async () => [SOL_POS],
    },
    facts: {
      check: async (c) =>
        c.topic === 'funding' ? { verdict: 'contradicted', detail: 'funding is +0.010%/8h', source: 'Bybit' } : { verdict: 'unverified', detail: 'no source' },
    },
  };
}

function seg(text: string, speaker: TranscriptSegment['speaker'], at: number): TranscriptSegment {
  return { id: `s${at}`, text, isFinal: true, speaker, startMs: at, endMs: at + 1500 };
}

function fitsLens(text: string) {
  const lines = text.split('\n');
  expect(lines.length).toBeLessThanOrEqual(LENS.maxLines);
  for (const line of lines) expect(G2_METRICS.width(line)).toBeLessThanOrEqual(LENS.maxPx);
}

describe('CueEngine: context and calm', () => {
  it('shows your position when a coin is mentioned, without offering a trade', async () => {
    const t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t });
    await e.ingest(seg('Solana looks heavy here', 'other', 0));
    const card = e.current!;
    expect(card.kind).toBe('context');
    expect(card.tone).toBe('ambient');
    const text = renderCard(card);
    expect(text).toContain('SOL 68.99 ▼9.8%');
    expect(text).toContain('you LONG 3x +12.9%');
    expect(card.actions.some((a) => a.intent.type === 'reduce' || a.intent.type === 'open')).toBe(false);
    fitsLens(text);
  });

  it('is calm: a second non-urgent card waits for the gap and hold', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t, minGapMs: 6000, holdMs: 9000 });
    await e.ingest(seg('Solana looks heavy', 'other', 0));
    const first = e.current?.id;
    t = 2000;
    await e.ingest(seg('ETH looks fine though', 'other', 2000));
    expect(e.current?.id).toBe(first);
    t = 9500;
    e.pump();
    expect(e.current?.title).toContain('ETH');
  });

  it('lets an urgent contradicted claim interrupt', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t });
    await e.ingest(seg('Solana looks heavy', 'other', 0));
    t = 1000;
    await e.ingest(seg('Funding on SOL is negative right now', 'other', 1000));
    expect(e.current?.kind).toBe('claim');
    expect(e.current?.tone).toBe('attention');
    expect(renderCard(e.current!)).toContain('NO: funding is +0.010%/8h');
  });

  it('answers a question about your position truthfully and urgently', async () => {
    const e = new CueEngine({ providers: providers(), now: () => 0 });
    await e.ingest(seg('Are you still long Solana?', 'other', 0));
    expect(e.current?.kind).toBe('question');
    expect(renderCard(e.current!)).toContain('SOL LONG 3x');
  });

  it('does not repeat plain context after a richer card about the same coin', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t });
    await e.ingest(seg('Funding on SOL is negative right now', 'other', 0));
    expect(e.current?.kind).toBe('claim');
    t = 10_000;
    e.pump();
    expect(e.current).toBeNull();
  });

  it('mute holds back non-urgent cards but not urgent ones', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t });
    e.mute(60_000);
    await e.ingest(seg('Solana looks heavy', 'other', 0));
    expect(e.current).toBeNull();
    t = 1000;
    await e.ingest(seg('Are you still long Solana?', 'other', 1000));
    expect(e.current?.kind).toBe('question');
  });
});

describe('CueEngine: what you see is what you confirm', () => {
  async function trimCard() {
    let t = 0;
    const clock = { set: (v: number) => (t = v) };
    const e = new CueEngine({ providers: providers(), now: () => t });
    await e.ingest(seg("I'm going to trim half my SOL", 'self', 0));
    return { e, clock };
  }

  it('turns your own trim into a framed decision with a reduce-only intent', async () => {
    const { e, clock } = await trimCard();
    const card = e.current!;
    expect(card.kind).toBe('manage');
    expect(card.tone).toBe('decision');
    expect(layoutCard(card).title).toBe('▶ TRIM 50% SOL?');
    clock.set(1000);
    const r = e.act('click', { cardId: card.id, rev: card.rev, shownForMs: 1000 });
    expect(r).toMatchObject({ ok: true, intent: { type: 'reduce', symbol: 'SOL', fraction: 0.5 } });
    expect(e.ledger.intents).toHaveLength(1);
  });

  it('refuses a tap meant for a different card or revision', async () => {
    const { e, clock } = await trimCard();
    const card = e.current!;
    clock.set(1000);
    expect(e.act('click', { cardId: 'something-else', shownForMs: 1000 })).toEqual({ ok: false, reason: 'stale_card' });
    e.adjust(1); // swipe to 75%
    expect(e.act('click', { cardId: card.id, rev: card.rev, shownForMs: 1000 })).toEqual({ ok: false, reason: 'stale_card' });
    const now = e.current!;
    expect(now.title).toBe('TRIM 75% SOL?');
    expect(e.act('click', { cardId: now.id, rev: now.rev, shownForMs: 1000 })).toMatchObject({ ok: true, intent: { fraction: 0.75 } });
  });

  it('refuses a tap that lands before the card could be read', async () => {
    const { e } = await trimCard();
    const card = e.current!;
    expect(e.act('click', { cardId: card.id, rev: card.rev, shownForMs: 120 })).toEqual({ ok: false, reason: 'too_fast' });
    expect(e.current?.id).toBe(card.id);
  });

  it('withdraws an unconfirmed decision after its time and logs it', async () => {
    const { e, clock } = await trimCard();
    clock.set(31_000);
    e.pump();
    expect(e.current).toBeNull();
    expect(e.ledger.expired[0]?.item.title).toContain('TRIM 50% SOL');
  });

  it('swipe wraps around the size options', async () => {
    const { e } = await trimCard();
    const titles = [e.current!.title];
    for (let i = 0; i < 5; i++) titles.push(e.adjust(1)!.title);
    expect(titles).toEqual(['TRIM 50% SOL?', 'TRIM 75% SOL?', 'CLOSE SOL?', 'TRIM 25% SOL?', 'TRIM 33% SOL?', 'TRIM 50% SOL?']);
  });

  it("never offers the other person's call as an action: shows it as their trade and remembers it", async () => {
    const e = new CueEngine({ providers: providers(), now: () => 0, canExecute: true });
    await e.ingest(seg("I'm long ETH at 3,400", 'other', 0));
    const card = e.current!;
    expect(card.title).toBe('THEM: LONG ETH @ 3,400');
    expect(card.tone).toBe('ambient');
    expect(card.actions.some((a) => isExecuting(a.intent))).toBe(false);
    expect(e.ledger.calls[0]?.speaker).toBe('other');
  });

  it('offers notional sizes on your own call, within the cap given', async () => {
    const e = new CueEngine({ providers: providers(), now: () => 0, canExecute: true, notionals: [50, 100, 250], defaultNotional: 100 });
    await e.ingest(seg("I'm going long ETH here, stop at 1,630.", 'self', 0));
    const card = e.current!;
    expect(card.title).toBe('OPEN LONG ETH @ 1,681?');
    expect(card.lines[0]).toBe('$100 testnet | stop 1,630');
    expect(e.adjust(1)!.lines[0]).toBe('$250 testnet | stop 1,630');
    const r = e.act('click', { cardId: card.id, rev: card.rev + 1, shownForMs: 2000 });
    expect(r).toMatchObject({ ok: true, intent: { type: 'open', symbol: 'ETH', side: 'long', stop: 1630, notionalUsd: 250 } });
  });
});

describe('CueEngine regressions (found by the end-to-end run)', () => {
  it('your own trim takes over a question card instead of waiting behind it', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t });
    await e.ingest(seg('Are you still long Solana?', 'other', 0));
    expect(e.current?.kind).toBe('question');
    t = 2000;
    await e.ingest(seg("I am, but I'll trim half my SOL into this bounce.", 'self', 2000));
    expect(e.current?.kind).toBe('manage');
  });

  it('a low-priority status card yields to the first real cue', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t });
    e.push({ id: 'l', rev: 0, kind: 'status', tone: 'ambient', priority: 10, entityKey: 'status:LISTENING', title: 'LISTENING', lines: [], actions: [], createdAtMs: 0 });
    t = 500;
    await e.ingest(seg('Solana looks heavy here', 'other', 500));
    expect(e.current?.kind).toBe('context');
  });

  it('hears "sole" as SOL only next to trading words', async () => {
    const e = new CueEngine({ providers: providers(), now: () => 0 });
    await e.ingest(seg("I'll trim half my sole into this bounce.", 'unknown', 0));
    expect(e.current?.title).toBe('TRIM 50% SOL?');
    const f = new CueEngine({ providers: providers(), now: () => 0 });
    await f.ingest(seg('That was the sole reason we met.', 'other', 0));
    expect(f.current).toBeNull();
  });

  it('hears "EDH" (a spoken ETH, as Deepgram wrote it) as ETH only next to trading words', async () => {
    const e = new CueEngine({ providers: providers(), now: () => 0 });
    await e.ingest(seg("I'm going long EDH here. Stop at 1,500.", 'unknown', 0));
    expect(e.current?.kind).toBe('call');
    expect(e.current?.symbol).toBe('ETH');
    const f = new CueEngine({ providers: providers(), now: () => 0 });
    // In capitals it reads as a ticker (like LINK, NEAR): lowercase needs trading words.
    await f.ingest(seg('the edh deck in that card game is fun.', 'other', 0));
    expect(f.current).toBeNull();
  });
});

describe('CueEngine: unknown speakers (simulator, phone mic)', () => {
  it('still answers "are you still long" and still offers your own trim', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t });
    await e.ingest(seg('Are you still long Solana?', 'unknown', 0));
    expect(e.current?.kind).toBe('question');
    t = 20_000;
    e.dismiss();
    await e.ingest(seg("I'll trim half my SOL into this bounce", 'unknown', 20_000));
    expect(e.current?.kind).toBe('manage');
  });
});

describe('CueEngine: ledger', () => {
  it('records self calls and follow-ups with owners', async () => {
    const e = new CueEngine({ providers: providers(), now: () => 0, canExecute: true });
    await e.ingest(seg("I'm long ETH here, stop 1,630. I'll send you the deck by Thursday.", 'self', 0));
    expect(e.ledger.calls[0]?.item).toMatchObject({ symbol: 'ETH', side: 'long', stop: 1630 });
    expect(e.ledger.followups[0]?.item).toMatchObject({ due: 'by thursday', owner: 'you' });
  });

  it('merges a request and your promise into one follow-up', async () => {
    const e = new CueEngine({ providers: providers(), now: () => 0 });
    await e.ingest(seg('Can you send me the deck by Thursday?', 'other', 0));
    await e.ingest(seg("I'll send you the deck by Thursday.", 'self', 2000));
    expect(e.ledger.followups).toHaveLength(1);
    expect(e.ledger.followups[0]).toMatchObject({ speaker: 'self', item: { owner: 'you' } });
  });
});

describe('lens text', () => {
  it('keeps the glyphs G2 renders and drops the ones it does not', () => {
    expect(lensSafe('SOL ▼9.8% ● live ✓ done 🚀 “quoted” — dash')).toBe('SOL ▼9.8% ● live ok done "quoted" - dash');
  });

  it('truncates by rendered pixels, not characters', () => {
    const long = { id: 'x', rev: 0, kind: 'status' as const, tone: 'ambient' as const, priority: 1, entityKey: 'x', createdAtMs: 0, title: 'W'.repeat(60), lines: ['i'.repeat(200)], actions: [] };
    const f = layoutCard(long);
    expect(G2_METRICS.width(f.title)).toBeLessThanOrEqual(LENS.maxPx);
    expect(f.title.endsWith('...')).toBe(true);
    expect(G2_METRICS.width(f.body[0]!)).toBeLessThanOrEqual(LENS.maxPx);
  });
});

describe('ConversationPipeline', () => {
  it('attributes speakers from G2 frame roles on the audio clock', async () => {
    const stt = new ScriptedStt();
    const transcripts: TranscriptSegment[] = [];
    const p = new ConversationPipeline({ providers: providers(), stt, clock: 'manual', onTranscript: (s) => transcripts.push(s) });
    await p.start();
    const frame = new Uint8Array(3200); // 100 ms
    for (let i = 0; i < 20; i++) p.push(frame, 'other'); // 0-2000 ms: other person
    for (let i = 0; i < 20; i++) p.push(frame, 'self'); // 2000-4000 ms: wearer
    stt.say('Are you still long Solana?', 100, 1900);
    stt.say("Yeah, I'll trim half my SOL", 2100, 3900);
    await p.drain();
    expect(transcripts.map((t) => t.speaker)).toEqual(['other', 'self']);
    expect(p.engine.ledger.questions).toHaveLength(1);
    await p.stop();
  });

  it('keeps scripted speaker roles when there is no audio', async () => {
    const stt = new ScriptedStt();
    const p = new ConversationPipeline({ providers: providers(), stt, clock: 'manual' });
    await p.start();
    stt.say('Are you still long Solana?', 0, 1000, 'other');
    await p.drain();
    expect(p.engine.ledger.questions).toHaveLength(1);
    await p.stop();
  });

  it('routes speech during a hold to dictation, not to the cue engine', async () => {
    const stt = new ScriptedStt();
    const dictated: string[] = [];
    const p = new ConversationPipeline({ providers: providers(), stt, clock: 'manual', onDictation: (s) => dictated.push(s.text) });
    await p.start();
    const frame = new Uint8Array(3200);
    for (let i = 0; i < 10; i++) p.push(frame, 'self');
    p.beginHold();
    for (let i = 0; i < 20; i++) p.push(frame, 'self');
    p.endHold();
    stt.say("Yes, hedge half, I'll trim SOL later", 1000, 3000, 'self');
    await p.drain();
    expect(dictated).toEqual(["Yes, hedge half, I'll trim SOL later"]);
    expect(p.engine.current).toBeNull();
    await p.stop();
  });

  it('the wall clock moves cards on even when no audio arrives', async () => {
    const stt = new ScriptedStt();
    const p = new ConversationPipeline({ providers: providers(), stt, holdMs: 50 });
    await p.start();
    stt.say('Solana looks heavy', 0, 1000, 'other');
    await p.drain();
    expect(p.engine.current?.kind).toBe('context');
    await new Promise((r) => setTimeout(r, 80));
    p.engine.pump();
    expect(p.engine.current).toBeNull();
    await p.stop();
  });
});

describe('resolveDue', () => {
  const wed = new Date('2026-11-25T10:00:00'); // a Wednesday
  it('resolves weekdays, relative days and weeks to 09:00 local', () => {
    expect(resolveDue('by thursday', wed)?.toDateString()).toBe(new Date('2026-11-26T09:00:00').toDateString());
    expect(resolveDue('by wednesday', wed)?.toDateString()).toBe(new Date('2026-12-02T09:00:00').toDateString());
    expect(resolveDue('tomorrow', wed)?.getHours()).toBe(9);
    expect(resolveDue('next week', wed)?.toDateString()).toBe(new Date('2026-11-30T09:00:00').toDateString());
    expect(resolveDue('in 3 days', wed)?.toDateString()).toBe(new Date('2026-11-28T09:00:00').toDateString());
    expect(resolveDue('sometime', wed)).toBeNull();
  });
});
