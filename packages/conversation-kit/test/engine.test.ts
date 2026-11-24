import { describe, expect, it } from 'vitest';
import { CueEngine } from '../src/engine.js';
import { LENS, renderCard } from '../src/format.js';
import { ConversationPipeline } from '../src/pipeline.js';
import { ScriptedStt } from '../src/stt.js';
import type { ContextProviders, Position, TranscriptSegment } from '../src/types.js';

const SOL_POS: Position = { symbol: 'SOL', side: 'long', size: 12, entry: 231, mark: 241.3, leverage: 3, liqPrice: 168, pnlPct: 13.4 };

function providers(): ContextProviders {
  return {
    market: {
      getQuote: async (s) => ({ symbol: s, price: s === 'SOL' ? 241.3 : 3412, change24hPct: -2.1, fundingPct: 0.01 }),
    },
    positions: {
      getPosition: async (s) => (s === 'SOL' ? SOL_POS : null),
      getPositions: async () => [SOL_POS],
    },
    facts: {
      check: async (c) =>
        c.topic === 'funding'
          ? { verdict: 'contradicted', detail: 'funding is +0.010%', source: 'binance' }
          : { verdict: 'unverified', detail: 'no source' },
    },
  };
}

function seg(text: string, speaker: TranscriptSegment['speaker'], at: number): TranscriptSegment {
  return { id: `s${at}`, text, isFinal: true, speaker, startMs: at, endMs: at + 1500 };
}

describe('CueEngine', () => {
  it('shows a context card with your position when a coin is mentioned', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t });
    await e.ingest(seg('Solana looks heavy here', 'other', 0));
    expect(e.current?.kind).toBe('context');
    const text = renderCard(e.current!);
    expect(text).toContain('SOL 241.30');
    expect(text).toContain('YOU LONG 3x +13.4%');
    expect(text.split('\n').length).toBeLessThanOrEqual(LENS.maxLines);
    for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(LENS.cols);
    t = 1;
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
    expect(renderCard(e.current!)).toContain('NO: funding is +0.010%');
  });

  it('answers a question about your position truthfully and urgently', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t });
    await e.ingest(seg('Are you still long Solana?', 'other', 0));
    expect(e.current?.kind).toBe('question');
    expect(renderCard(e.current!)).toContain('SOL LONG 3x');
  });

  it('turns your own trim into a reduce-only intent only after a tap', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t });
    await e.ingest(seg("I'm going to trim half my SOL", 'self', 0));
    // the asset context card and the manage card both exist; manage has higher priority
    expect(e.current?.kind).toBe('manage');
    expect(e.act('click')).toEqual({ type: 'reduce', symbol: 'SOL', fraction: 0.5 });
    expect(e.ledger.intents).toHaveLength(1);
  });

  it("ignores the other person's 'call' as an action", async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t, canExecute: true });
    await e.ingest(seg("I'm long ETH at 3,400", 'other', 0));
    expect(e.ledger.calls).toHaveLength(0);
  });

  it('records self calls and follow-ups in the ledger', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t, canExecute: true });
    await e.ingest(seg("I'm long ETH here, stop 3,300. I'll send you the deck by Thursday.", 'self', 0));
    expect(e.ledger.calls[0]?.item).toMatchObject({ symbol: 'ETH', side: 'long', stop: 3300 });
    expect(e.ledger.followups[0]?.item.due).toBe('by thursday');
  });
});

describe('CueEngine regressions', () => {
  it('shows your own call immediately even while a context card is up', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t, canExecute: true });
    await e.ingest(seg('HYPE is everywhere, the hype unlock talk', 'other', 0));
    t = 3000;
    await e.ingest(seg("I'm going long ETH here, stop at 3,300.", 'self', 3000));
    expect(e.current?.kind).toBe('call');
    expect(e.act('click')).toMatchObject({ type: 'open', symbol: 'ETH', side: 'long', stop: 3300 });
  });

  it('merges a request and your promise into one follow-up', async () => {
    let t = 0;
    const e = new CueEngine({ providers: providers(), now: () => t });
    await e.ingest(seg('Can you send me the deck by Thursday?', 'other', 0));
    await e.ingest(seg("I'll send you the deck by Thursday.", 'self', 2000));
    expect(e.ledger.followups).toHaveLength(1);
    expect(e.ledger.followups[0]?.speaker).toBe('self');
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

  it('keeps scripted speaker roles when there is no audio', async () => {
    const stt = new ScriptedStt();
    const p = new ConversationPipeline({ providers: providers(), stt });
    await p.start();
    stt.say('Are you still long Solana?', 0, 1000, 'other');
    await p.drain();
    expect(p.engine.ledger.questions).toHaveLength(1);
    await p.stop();
  });
});

describe('ConversationPipeline', () => {
  it('attributes speakers from G2 frame roles on the audio clock', async () => {
    const stt = new ScriptedStt();
    const transcripts: TranscriptSegment[] = [];
    const p = new ConversationPipeline({ providers: providers(), stt, onTranscript: (s) => transcripts.push(s) });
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
});
