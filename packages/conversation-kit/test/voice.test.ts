import { describe, expect, it } from 'vitest';
import { ConversationPipeline } from '../src/pipeline.js';
import { ChunkedStt, ScriptedStt, slicePcm } from '../src/stt.js';
import { isExecuting, type Card, type ContextProviders, type Position, type SpeakerRole, type TranscriptSegment } from '../src/types.js';
import { checkLine, cosine, enrollStats, l2normalize, VOICE, voiceLabel, VoiceTrack, type ScoredChunk, type SpeakerEmbedder, type Voiceprint, type VoiceVerdict } from '../src/voice.js';

/* ------------------------------ synthetic voices ------------------------------ */

const WEARER_HZ = 150;
const OTHER_HZ = 350;

/** s16le mono 16 kHz sine: a "voice" whose pitch is its identity. */
function tone(hz: number, ms: number, amp = 0.3): Uint8Array {
  const n = Math.round((16_000 * ms) / 1000);
  const b = new Uint8Array(n * 2);
  const v = new DataView(b.buffer);
  for (let i = 0; i < n; i++) v.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(Math.sin((2 * Math.PI * hz * i) / 16_000) * amp * 32767))), true);
  return b;
}
const silence = (ms: number) => new Uint8Array(Math.round((16_000 * ms) / 1000) * 2);

/** Dominant pitch of a synthetic voice, from zero crossings (silence dilutes it). */
function pitchHz(pcm: Uint8Array): number {
  const n = Math.floor(pcm.byteLength / 2);
  const v = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
  let crossings = 0;
  for (let i = 1; i < n; i++) if (v.getInt16((i - 1) * 2, true) < 0 !== v.getInt16(i * 2, true) < 0) crossings++;
  return crossings / 2 / (n / 16_000);
}

/**
 * A fake speaker model: the pitch (from zero crossings) becomes an angle, so
 * 150 Hz and 350 Hz are orthogonal (similarity 0) and a voice matches itself (1).
 * If audio and timestamps drift apart, a sentence gets the wrong voice's audio
 * and the label flips: clock bugs fail loudly.
 */
function pitchEmbedder(o: { delayMs?: number; fail?: boolean } = {}): SpeakerEmbedder & { calls: number } {
  const e = {
    id: 'fake-pitch',
    dim: 4,
    calls: 0,
    async embed(pcm: Uint8Array): Promise<Float32Array> {
      e.calls++;
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
      if (o.fail) throw new Error('model crashed');
      const n = Math.floor(pcm.byteLength / 2);
      const v = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
      let crossings = 0;
      for (let i = 1; i < n; i++) if (v.getInt16((i - 1) * 2, true) < 0 !== v.getInt16(i * 2, true) < 0) crossings++;
      const hz = crossings / 2 / (n / 16_000);
      const theta = ((hz - 100) / 400) * Math.PI;
      return l2normalize(Float32Array.from([Math.cos(theta), Math.sin(theta), 0, 0]));
    },
  };
  return e;
}

async function printOf(hz: number): Promise<Voiceprint> {
  return { centroid: await pitchEmbedder().embed(tone(hz, 2000)), accept: VOICE.accept, reject: VOICE.reject };
}

/** Push audio in 100 ms frames, like the glasses do. Returns the clock after it. */
function feed(push: (pcm: Uint8Array, tMs: number) => void, pcm: Uint8Array, atMs: number): number {
  let t = atMs;
  for (let o = 0; o < pcm.byteLength; o += 3200, t += 100) push(pcm.subarray(o, o + 3200), t);
  return t;
}

/* ------------------------------ the track ------------------------------ */

describe('VoiceTrack', () => {
  it('scores speech while it is spoken; each stretch takes its own voice', async () => {
    const track = new VoiceTrack({ embedder: pitchEmbedder(), print: await printOf(WEARER_HZ) });
    let t = feed((p, ms) => track.push(p, ms), tone(WEARER_HZ, 2000), 0);
    t = feed((p, ms) => track.push(p, ms), silence(500), t);
    t = feed((p, ms) => track.push(p, ms), tone(OTHER_HZ, 2000), t);
    feed((p, ms) => track.push(p, ms), silence(500), t);
    await track.settle(0, 5000);
    expect(track.query(0, 2000)).toMatchObject({ verdict: 'self' });
    expect(track.query(2500, 4500)).toMatchObject({ verdict: 'other' });
    expect(track.query(2500, 4500).sim).toBeLessThan(0.1);
  });

  it('cuts long speech into chunks of at most 3 s, on the same clock', async () => {
    const chunks: ScoredChunk[] = [];
    const track = new VoiceTrack({ embedder: pitchEmbedder(), print: await printOf(WEARER_HZ), onChunk: (c) => chunks.push(c) });
    const t = feed((p, ms) => track.push(p, ms), tone(WEARER_HZ, 5000), 1000);
    feed((p, ms) => track.push(p, ms), silence(500), t);
    await track.settle(0, 7000);
    expect(chunks.map((c) => [c.startMs, c.endMs])).toEqual([
      [1000, 4000],
      [4000, 6000],
    ]);
    expect(chunks.every((c) => c.label === 'self')).toBe(true);
  });

  it('does not score less than 0.8 s of speech', async () => {
    const e = pitchEmbedder();
    const track = new VoiceTrack({ embedder: e, print: await printOf(WEARER_HZ) });
    const t = feed((p, ms) => track.push(p, ms), tone(OTHER_HZ, 500), 0);
    feed((p, ms) => track.push(p, ms), silence(500), t);
    await track.settle(0, 1000);
    expect(track.query(0, 1000).verdict).toBe('none');
    expect(e.calls).toBe(0);
  });

  it('two voices in one sentence are "mixed", so the grammar decides', async () => {
    const track = new VoiceTrack({ embedder: pitchEmbedder(), print: await printOf(WEARER_HZ) });
    let t = feed((p, ms) => track.push(p, ms), tone(OTHER_HZ, 1500), 0);
    t = feed((p, ms) => track.push(p, ms), silence(400), t); // a quick turn change
    t = feed((p, ms) => track.push(p, ms), tone(WEARER_HZ, 1500), t);
    feed((p, ms) => track.push(p, ms), silence(500), t);
    await track.settle(0, 3400);
    expect(track.query(0, 3400).verdict).toBe('mixed');
  });

  it('a sliver of the neighbouring speech does not count (timestamps bleed)', async () => {
    const track = new VoiceTrack({ embedder: pitchEmbedder(), print: await printOf(WEARER_HZ) });
    let t = feed((p, ms) => track.push(p, ms), tone(WEARER_HZ, 2000), 0);
    t = feed((p, ms) => track.push(p, ms), silence(500), t);
    t = feed((p, ms) => track.push(p, ms), tone(OTHER_HZ, 2000), t);
    feed((p, ms) => track.push(p, ms), silence(500), t);
    await track.settle(0, 5000);
    expect(track.query(0, 2600).verdict).toBe('self'); // 100 ms into the other voice
  });

  it('scores a sentence still being spoken when its transcript arrives', async () => {
    const track = new VoiceTrack({ embedder: pitchEmbedder(), print: await printOf(WEARER_HZ) });
    feed((p, ms) => track.push(p, ms), tone(WEARER_HZ, 1500), 0); // no pause yet
    await track.settle(0, 1500);
    expect(track.query(0, 1500).verdict).toBe('self');
  });

  it('stops waiting at the timeout when scoring is slow', async () => {
    const track = new VoiceTrack({ embedder: pitchEmbedder({ delayMs: 500 }), print: await printOf(WEARER_HZ) });
    const t = feed((p, ms) => track.push(p, ms), tone(OTHER_HZ, 2000), 0);
    feed((p, ms) => track.push(p, ms), silence(500), t);
    const t0 = Date.now();
    await track.settle(0, 2000, 50);
    expect(Date.now() - t0).toBeLessThan(300);
    expect(track.query(0, 2000).verdict).toBe('none');
  });

  it('a model that throws gives no verdict, never a wrong one', async () => {
    const track = new VoiceTrack({ embedder: pitchEmbedder({ fail: true }), print: await printOf(WEARER_HZ) });
    const t = feed((p, ms) => track.push(p, ms), tone(OTHER_HZ, 2000), 0);
    feed((p, ms) => track.push(p, ms), silence(500), t);
    await track.settle(0, 2000);
    expect(track.query(0, 2000).verdict).toBe('none');
  });

  it('clear() drops everything, including speech not yet scored', async () => {
    const chunks: ScoredChunk[] = [];
    const track = new VoiceTrack({ embedder: pitchEmbedder({ delayMs: 30 }), print: await printOf(WEARER_HZ), onChunk: (c) => chunks.push(c) });
    const t = feed((p, ms) => track.push(p, ms), tone(OTHER_HZ, 2000), 0);
    feed((p, ms) => track.push(p, ms), silence(500), t);
    track.clear();
    await new Promise((r) => setTimeout(r, 80));
    expect(track.query(0, 2000).verdict).toBe('none');
    expect(chunks).toHaveLength(0);
  });

  it('never changes the voiceprint, however much the wearer talks', async () => {
    const print = await printOf(WEARER_HZ);
    const before = Array.from(print.centroid);
    const track = new VoiceTrack({ embedder: pitchEmbedder(), print });
    let t = 0;
    for (let i = 0; i < 50; i++) {
      t = feed((p, ms) => track.push(p, ms), tone(WEARER_HZ, 1000), t);
      t = feed((p, ms) => track.push(p, ms), silence(400), t);
    }
    await track.settle(0, t);
    expect(Array.from(print.centroid)).toEqual(before);
    expect([print.accept, print.reject]).toEqual([VOICE.accept, VOICE.reject]);
  });
});

describe('voice thresholds and enrollment', () => {
  it('short speech needs a clearer score either way', () => {
    const p = { accept: 0.6, reject: 0.4 };
    expect(voiceLabel(0.62, 2000, p)).toBe('self');
    expect(voiceLabel(0.62, 1000, p)).toBe('gray');
    expect(voiceLabel(0.37, 2000, p)).toBe('other');
    expect(voiceLabel(0.37, 1000, p)).toBe('gray');
    expect(voiceLabel(0.5, 3000, p)).toBe('gray');
  });

  it('a wearer whose lines vary gets a lower "someone else" threshold, never below 0.15', () => {
    const steady = enrollStats([1, 0.98, 0.96].map((c) => l2normalize(Float32Array.from([c, Math.sqrt(1 - c * c), 0]))));
    expect(steady.reject).toBe(VOICE.reject);
    expect(steady.loo.min).toBeGreaterThan(0.9);
    expect(cosine(steady.centroid, l2normalize(Float32Array.from([1, 0.1, 0])))).toBeGreaterThan(0.95);
    const varied = enrollStats([0, 0.9, 1.8].map((a) => Float32Array.from([Math.cos(a), Math.sin(a), 0])));
    expect(varied.reject).toBeLessThan(VOICE.reject);
    expect(varied.reject).toBeGreaterThanOrEqual(0.15);
  });

  it('checks each enrollment line: length, level, clipping, noise', () => {
    const line = (pcm: Uint8Array[]) => {
      const out = new Uint8Array(pcm.reduce((a, b) => a + b.byteLength, 0));
      let o = 0;
      for (const p of pcm) (out.set(p, o), (o += p.byteLength));
      return out;
    };
    expect(checkLine(line([silence(500), tone(WEARER_HZ, 2500), silence(700)]))).toMatchObject({ ok: true });
    expect(checkLine(line([silence(500), tone(WEARER_HZ, 900), silence(700)])).problem).toBe('too_short');
    expect(checkLine(line([silence(500), tone(WEARER_HZ, 2500, 0.004), silence(700)])).problem).toBe('too_quiet');
    expect(checkLine(line([silence(500), tone(WEARER_HZ, 2500, 1.4), silence(700)])).problem).toBe('too_loud');
    expect(checkLine(line([tone(WEARER_HZ, 2500)]), 0.1).problem).toBe('too_noisy'); // a loud room, measured before the line
  });
});

/* ------------------------------ the pipeline ------------------------------ */

const SOL: Position = { symbol: 'SOL', side: 'long', size: 12, entry: 66.15, mark: 68.99, leverage: 3, liqPrice: 44.8, pnlPct: 12.9 };
const providers = (): ContextProviders => ({
  market: { getQuote: async (s) => ({ symbol: s, price: s === 'SOL' ? 68.99 : 1681.4, change24hPct: -2, fundingPct: 0.01, fundingIntervalH: 8, source: 'Bybit' }) },
  positions: { getPosition: async (s) => (s === 'SOL' ? SOL : null), getPositions: async () => [SOL] },
  facts: { check: async () => ({ verdict: 'contradicted', detail: 'funding is +0.010%/8h', source: 'Bybit' }) },
});

/** A pipeline listening to the glasses: real VoiceTrack, fake pitch model. */
async function listening(o: { voice?: boolean; embedder?: SpeakerEmbedder; g2?: SpeakerRole } = {}) {
  const stt = new ScriptedStt();
  const track = o.voice === false ? null : new VoiceTrack({ embedder: o.embedder ?? pitchEmbedder(), print: await printOf(WEARER_HZ) });
  const transcripts: TranscriptSegment[] = [];
  const shown: Card[] = [];
  const p = new ConversationPipeline({ providers: providers(), stt, clock: 'manual', canExecute: true, voice: track, otherName: 'Rahul Mehta', onTranscript: (s) => transcripts.push(s) });
  p.engine.onCard((c) => c && shown.push(c));
  await p.start();
  let t = 0;
  /** Someone speaks `text` in a voice: audio first, then the transcript, as an STT would deliver it. */
  const say = async (hz: number, text: string, ms = 2000) => {
    const start = t;
    t = feed((pcm) => p.push(pcm, o.g2 ?? 'unknown'), tone(hz, ms), t);
    t = feed((pcm) => p.push(pcm, o.g2 ?? 'unknown'), silence(600), t);
    stt.say(text, start, start + ms);
    await p.drain();
  };
  return { p, stt, track, transcripts, shown, say };
}

const trades = (cards: Card[]) => cards.filter((c) => c.actions.some((a) => isExecuting(a.intent)));

describe('ConversationPipeline + voice', () => {
  it("someone else saying \"I'll trim half my SOL\" is their trade, never your TRIM card", async () => {
    const { shown, transcripts, say, p } = await listening();
    await say(OTHER_HZ, "I'll trim half my SOL");
    expect(trades(shown)).toHaveLength(0);
    const theirs = shown.find((c) => c.title === 'RAHUL: TRIM 50% SOL')!;
    expect(theirs.lines).toEqual(['their trade, nothing to confirm', 'you LONG 3x +12.9%']);
    expect(transcripts[0]).toMatchObject({ speaker: 'other', attribution: { by: 'voice', gate: 'other', voice: 'other' } });
    expect(p.engine.ledger.moves[0]).toMatchObject({ speaker: 'other', item: { symbol: 'SOL', fraction: 0.5 } });

    await say(WEARER_HZ, "I'll trim half my SOL");
    const mine = trades(shown);
    expect(mine.map((c) => c.title)).toEqual(['TRIM 50% SOL?']);
    expect(mine[0]!.lines[1]).toBe('reduce-only | your voice');
    expect(transcripts[1]).toMatchObject({ speaker: 'self', attribution: { by: 'voice', gate: 'unknown', voice: 'self' } });
    await p.stop();
  });

  it('a question about your book is answered only when the other voice asks it', async () => {
    const { shown, say, p } = await listening();
    await say(WEARER_HZ, 'Are you still long SOL?');
    expect(shown.some((c) => c.kind === 'question')).toBe(false);
    await say(OTHER_HZ, 'Are you still long SOL?');
    expect(shown.some((c) => c.title === 'Q: your SOL?')).toBe(true);
    await p.stop();
  });

  it('with no voiceprint, or a voice model that fails, cards are exactly what grammar gives', async () => {
    for (const setup of [{ voice: false }, { embedder: pitchEmbedder({ fail: true }) }] as const) {
      const { shown, transcripts, say, p } = await listening(setup);
      await say(OTHER_HZ, "I'll trim half my SOL");
      expect(trades(shown).map((c) => c.title)).toEqual(['TRIM 50% SOL?']); // grammar: first person = wearer
      expect(transcripts[0]!.attribution?.by).toBe('grammar');
      await p.stop();
    }
  });

  it('a slow voice model is waited for briefly, then the sentence goes on without it', async () => {
    const { shown, transcripts, say, p } = await listening({ embedder: pitchEmbedder({ delayMs: 2000 }) });
    const t0 = Date.now();
    await say(OTHER_HZ, "I'll trim half my SOL");
    expect(Date.now() - t0).toBeLessThan(VOICE.settleMs + 600);
    expect(transcripts[0]!.attribution).toMatchObject({ by: 'grammar', voice: 'none' });
    expect(trades(shown)).toHaveLength(1);
    await p.stop();
  }, 10_000);

  it('a scripted speaker stands; the voice is not consulted', async () => {
    const { stt, transcripts, p } = await listening();
    stt.say('Are you still long Solana?', 0, 1000, 'other');
    await p.drain();
    expect(transcripts[0]).toMatchObject({ speaker: 'other', attribution: { by: 'script' } });
    await p.stop();
  });

  it("stopping the conversation drops the other person's voice", async () => {
    const { track, say, p } = await listening();
    await say(OTHER_HZ, 'Solana looks heavy here');
    expect(track!.query(0, 2000).verdict).toBe('other');
    await p.stop();
    expect(track!.query(0, 2000).verdict).toBe('none');
  });

  /**
   * The safety property, exhaustively: whatever the glasses' role, the voice
   * verdict and the sentence, a trade card offered with voice separation is
   * one the old rules (G2 role, then grammar) would have offered too.
   */
  it('voice can only remove a trade card, never add one (truth table)', async () => {
    const SENTENCES = ["I'll trim half my SOL", "I'm going long ETH here, stop at 1,630.", 'Are you still long SOL?', 'Funding on SOL is negative right now', 'Solana looks heavy here'];
    const VERDICTS: VoiceVerdict[] = ['self', 'other', 'gray', 'mixed', 'none'];
    const ROLES: SpeakerRole[] = ['self', 'other', 'unknown'];
    const run = async (g2: SpeakerRole, text: string, verdict: VoiceVerdict | null) => {
      const stt = new ScriptedStt();
      const stub = verdict && {
        push: () => {},
        settle: async () => {},
        query: () => ({ verdict, sim: verdict === 'self' ? 0.8 : verdict === 'other' ? 0.1 : 0.5, speechMs: 2000 }),
        clear: () => {},
      };
      const shown: Card[] = [];
      const p = new ConversationPipeline({ providers: providers(), stt, clock: 'manual', canExecute: true, voice: stub as unknown as VoiceTrack });
      p.engine.onCard((c) => c && shown.push(c));
      await p.start();
      for (let i = 0; i < 20; i++) p.push(new Uint8Array(3200), g2);
      stt.say(text, 0, 2000);
      await p.drain();
      await p.stop();
      return trades(shown).length;
    };
    let checked = 0;
    for (const g2 of ROLES) {
      for (const text of SENTENCES) {
        const today = await run(g2, text, null);
        for (const v of VERDICTS) {
          const withVoice = await run(g2, text, v);
          expect({ g2, text, v, withVoice: withVoice > 0 }).toEqual({ g2, text, v, withVoice: withVoice > 0 && today > 0 });
          if (v === 'other') expect(withVoice).toBe(0);
          checked++;
        }
      }
    }
    expect(checked).toBe(75);
  });
});

describe('quick turn changes: one sentence per voice', () => {
  const join = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((a, b) => a + b.byteLength, 0));
    let o = 0;
    for (const p of parts) (out.set(p, o), (o += p.byteLength));
    return out;
  };
  /** A fake transcriber that "hears" each voice say its own line. */
  const hears = (low: string, high: string) => async (pcm: Uint8Array) => (pitchHz(pcm) < 250 ? low : high);
  const THEIRS = "Honestly, I'll trim half my SOL";
  const MINE = "I'll trim half my SOL";
  /** They speak, a 400 ms pause (one utterance for a 600 ms endpoint), you answer. */
  const quickTurn = () => join(tone(OTHER_HZ, 1500), silence(400), tone(WEARER_HZ, 1500), silence(1000));

  it('slicePcm cuts on the audio clock and keeps each part on it', () => {
    const pcm = new Uint8Array(32_000 * 2); // 2 s
    const parts = slicePcm(pcm, 1000, 3000, [1700, 99_999, 500]);
    expect(parts.map((p) => [p.startMs, p.endMs, p.pcm.byteLength])).toEqual([
      [1000, 1700, 700 * 32],
      [1700, 3000, 1300 * 32],
    ]);
  });

  it('a chunked STT cuts the utterance where the voice changes: their trade and your trim, apart', async () => {
    const track = new VoiceTrack({ embedder: pitchEmbedder(), print: await printOf(WEARER_HZ) });
    const stt = new ChunkedStt({ transcribe: hears(MINE, THEIRS) });
    const transcripts: TranscriptSegment[] = [];
    const shown: Card[] = [];
    const p = new ConversationPipeline({ providers: providers(), stt, clock: 'manual', canExecute: true, voice: track, onTranscript: (x) => transcripts.push(x) });
    p.engine.onCard((c) => c && shown.push(c));
    await p.start();
    feed((pcm) => p.push(pcm, 'unknown'), quickTurn(), 0);
    await p.stop();
    expect(transcripts.map((t) => [t.text, t.speaker, t.attribution?.by])).toEqual([
      [THEIRS, 'other', 'voice'],
      [MINE, 'self', 'voice'],
    ]);
    expect(transcripts[0]!.endMs).toBe(transcripts[1]!.startMs);
    expect(trades(shown).map((c) => c.title)).toEqual(['TRIM 50% SOL?']);
    expect(shown.some((c) => c.title === 'THEM: TRIM 50% SOL')).toBe(true);
  });

  it('without a voiceprint the utterance stays whole, as before', async () => {
    const texts: string[] = [];
    const stt = new ChunkedStt({ transcribe: async (pcm) => (texts.push(`${Math.round(pcm.byteLength / 32)} ms`), MINE) });
    const p = new ConversationPipeline({ providers: providers(), stt, clock: 'manual', canExecute: true });
    await p.start();
    feed((pcm) => p.push(pcm, 'unknown'), quickTurn(), 0);
    await p.stop();
    expect(texts).toHaveLength(1);
  });

  it('a slow voice model never holds up the transcript: no split, one sentence', async () => {
    const track = new VoiceTrack({ embedder: pitchEmbedder({ delayMs: 3000 }), print: await printOf(WEARER_HZ) });
    const stt = new ChunkedStt({ transcribe: hears(MINE, THEIRS) });
    const finals: TranscriptSegment[] = [];
    const p = new ConversationPipeline({ providers: providers(), stt, clock: 'manual', canExecute: true, voice: track, onTranscript: (x) => x.isFinal && finals.push(x) });
    await p.start();
    const t0 = Date.now();
    feed((pcm) => p.push(pcm, 'unknown'), quickTurn(), 0);
    await p.stop();
    expect(finals).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(2 * VOICE.settleMs + 1500);
  }, 10_000);
});
