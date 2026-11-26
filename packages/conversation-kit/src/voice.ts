import { concatPcm, pcmDurationMs, rms, Vad } from './pcm.js';

/**
 * Voice separation: is this the wearer talking, or someone else?
 *
 * The glasses don't say (G2's `speakerRole` is an app-side guess, and the
 * simulator sends "unknown"), so EYELINE compares each stretch of speech with
 * the wearer's voiceprint: a vector a local speaker model computes from three
 * lines the wearer read once. Only the wearer's vector is ever stored; other
 * voices are scored in memory and dropped.
 *
 * The verdict can only ever *remove* a trade card (when it is clearly someone
 * else's voice); it never adds one. When the model is missing or unsure,
 * attribution falls back to the G2 role and the grammar, exactly as before.
 */

/** Turns ~1-3 s of 16 kHz s16le mono speech into an L2-normalised voice vector. */
export interface SpeakerEmbedder {
  /** Model id + precision; stored with a voiceprint so a model change invalidates it. */
  readonly id: string;
  readonly dim: number;
  embed(pcm: Uint8Array): Promise<Float32Array>;
}

/** The wearer's voice: the centroid of their enrollment lines, with their own thresholds. */
export interface Voiceprint {
  centroid: Float32Array;
  /** Similarity at or above which speech is the wearer's. */
  accept: number;
  /** Similarity at or below which speech is someone else's. */
  reject: number;
}

/**
 * Tuning. Similarities are cosines of WeSpeaker ResNet34 vectors: measured on
 * synthesized voices, the same voice scores 0.65-0.9 on 1.5-3 s of speech and
 * different voices 0.15-0.45 (see docs/VOICE.md for the evaluation).
 */
export const VOICE = {
  accept: 0.6,
  reject: 0.4,
  /** Below this much speech the vector is noisier, so accept and reject move apart by `shortMargin`. */
  shortMs: 1500,
  shortMargin: 0.05,
  /** Less speech than this is not scored at all. */
  minMs: 800,
  /** Longest stretch scored in one go (scoring time grows with length). */
  maxChunkMs: 3000,
  /** A pause this long ends a chunk: turn changes are often quicker than a speech-to-text endpoint. */
  pauseMs: 250,
  /** How long a finished sentence waits for its voice verdict before falling back. */
  settleMs: 800,
  /** Scored chunks are kept this long for lookups (numbers only; their audio is dropped once scored). */
  keepMs: 120_000,
  /** A sentence counts as two voices when each holds at least this much speech. */
  mixedMs: 800,
  /** Share of a sentence's scored speech one voice needs to own it. */
  majority: 0.6,
} as const;

export type VoiceLabel = 'self' | 'other' | 'gray';
/** What the voice says about one sentence: a label, two voices, or nothing to go on. */
export type VoiceVerdict = VoiceLabel | 'mixed' | 'none';

export function l2normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  if (!Number.isFinite(n) || n === 0) return new Float32Array(v.length);
  return v.map((x) => x / n);
}

/** Cosine similarity of two L2-normalised vectors (0 when either is empty or malformed). */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i]! * b[i]!;
  return Number.isFinite(d) ? d : 0;
}

export function meanVector(vs: Float32Array[]): Float32Array {
  const m = new Float32Array(vs[0]?.length ?? 0);
  for (const v of vs) for (let i = 0; i < m.length; i++) m[i]! += v[i]!;
  return l2normalize(m);
}

export function voiceLabel(sim: number, speechMs: number, print: Pick<Voiceprint, 'accept' | 'reject'>): VoiceLabel {
  const m = speechMs < VOICE.shortMs ? VOICE.shortMargin : 0;
  if (sim >= print.accept + m) return 'self';
  if (sim <= print.reject - m) return 'other';
  return 'gray';
}

/* ------------------------------ enrollment ------------------------------ */

export interface EnrollStats {
  centroid: Float32Array;
  /** Each line against the centroid of the others (leave-one-out). */
  loo: { mean: number; min: number };
  accept: number;
  reject: number;
}

/**
 * The voiceprint from the enrollment lines. Personal thresholds: if the wearer's
 * own lines vary a lot (low leave-one-out similarity), "someone else" needs a
 * lower score, so their own voice is never vetoed as a stranger's.
 */
export function enrollStats(lines: Float32Array[]): EnrollStats {
  if (lines.length === 0) throw new Error('no enrollment lines');
  const loos = lines.length > 1 ? lines.map((v, i) => cosine(v, meanVector(lines.filter((_, j) => j !== i)))) : [1];
  const min = Math.min(...loos);
  const mean = loos.reduce((a, b) => a + b, 0) / loos.length;
  return {
    centroid: meanVector(lines),
    loo: { mean, min },
    accept: VOICE.accept,
    reject: Math.max(0.15, Math.min(VOICE.reject, min - 0.1)),
  };
}

export type LineProblem = 'too_short' | 'too_quiet' | 'too_loud' | 'too_noisy';

export interface LineCheck {
  ok: boolean;
  problem?: LineProblem;
  speechMs: number;
  levelDb: number;
  snrDb: number;
  clippedPct: number;
}

const dbOf = (x: number) => 20 * Math.log10(Math.max(x, 1e-6));

/**
 * Is one enrollment line usable? Splits it into 100 ms frames: speech frames
 * are the loud ones (as the VAD sees them). `roomFloor` is the room's level
 * measured before the line (the VAD's noise floor); without it, the quietest
 * tenth of the line stands in for the room.
 */
export function checkLine(pcm: Uint8Array, roomFloor?: number): LineCheck {
  const frame = 3200;
  const levels: number[] = [];
  for (let o = 0; o + frame <= pcm.byteLength; o += frame) levels.push(rms(pcm.subarray(o, o + frame)));
  const sorted = [...levels].sort((a, b) => a - b);
  const floor = roomFloor ?? sorted[Math.floor(sorted.length * 0.1)] ?? 0;
  const thr = Math.min(0.06, Math.max(0.012, floor * 3));
  const speech = levels.filter((l) => l >= thr);
  const speechMs = speech.length * 100;
  const level = speech.length ? speech.reduce((a, b) => a + b, 0) / speech.length : 0;
  const n = Math.floor(pcm.byteLength / 2);
  const view = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
  let clipped = 0;
  for (let i = 0; i < n; i++) if (Math.abs(view.getInt16(i * 2, true)) >= 32_700) clipped++;
  const out: LineCheck = {
    ok: true,
    speechMs,
    levelDb: dbOf(level),
    snrDb: dbOf(level) - dbOf(floor),
    clippedPct: n ? (100 * clipped) / n : 0,
  };
  if (speech.length === 0 || out.levelDb < -40) return { ...out, ok: false, problem: 'too_quiet' };
  if (speechMs < 1500) return { ...out, ok: false, problem: 'too_short' };
  if (out.clippedPct > 0.5) return { ...out, ok: false, problem: 'too_loud' };
  if (out.snrDb < 12) return { ...out, ok: false, problem: 'too_noisy' };
  return out;
}

/* ------------------------------ the voice track ------------------------------ */

export interface ScoredChunk {
  startMs: number;
  endMs: number;
  speechMs: number;
  levelDb: number;
  sim?: number;
  label: VoiceLabel | 'none';
}

interface Chunk extends Omit<ScoredChunk, 'label'> {
  label?: VoiceLabel | 'none';
  done: boolean;
  ready: Promise<void>;
}

interface Collecting {
  startMs: number;
  endMs: number;
  frames: Uint8Array[];
  /** Quiet frames after the last loud one: kept only if speech resumes. */
  tail: Uint8Array[];
  speechMs: number;
  levels: number[];
}

export interface VoiceQuery {
  verdict: VoiceVerdict;
  /** Speech-weighted similarity to the wearer's voiceprint. */
  sim?: number;
  /** Scored speech overlapping the sentence. */
  speechMs: number;
}

export interface VoiceTrackOptions {
  embedder: SpeakerEmbedder;
  print: Voiceprint;
  /** Every scored chunk, in spoken order (TEST view, logs). */
  onChunk?: (c: ScoredChunk) => void;
}

/**
 * Scores speech while it is being spoken: a VAD cuts the audio into chunks at
 * short pauses (at most 3 s), each chunk is scored against the voiceprint in
 * the background, one at a time. By the time a sentence's transcript arrives,
 * its chunks are usually scored already, so attribution adds no delay.
 * A chunk's audio is dropped as soon as it is scored.
 */
export class VoiceTrack {
  private readonly vad = new Vad(0.012, VOICE.pauseMs);
  private cur: Collecting | null = null;
  private chunks: Chunk[] = [];
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly o: VoiceTrackOptions) {}

  /** One frame of the conversation, at `tMs` on the pipeline's audio clock. */
  push(pcm: Uint8Array, tMs: number): void {
    if (this.closed) return;
    const dur = pcmDurationMs(pcm.byteLength);
    const level = rms(pcm);
    const edge = this.vad.push(pcm);
    const loud = level >= this.vad.threshold;
    if (edge === 'start' || (loud && !this.cur)) this.cur = { startMs: tMs, endMs: tMs, frames: [], tail: [], speechMs: 0, levels: [] };
    const c = this.cur;
    if (!c) return;
    if (loud) {
      for (const t of c.tail) c.frames.push(t);
      c.tail = [];
      c.frames.push(pcm);
      c.speechMs += dur;
      c.levels.push(level);
      c.endMs = tMs + dur;
    } else {
      c.tail.push(pcm);
    }
    if (edge === 'end') this.close(false);
    else if (c.endMs - c.startMs >= VOICE.maxChunkMs) this.close(true);
  }

  /** Close the chunk being collected; `continuing`: the same speech goes on in a new chunk. */
  private close(continuing: boolean): void {
    const c = this.cur;
    this.cur = continuing && c ? { startMs: c.endMs, endMs: c.endMs, frames: [], tail: [], speechMs: 0, levels: [] } : null;
    if (!c || c.frames.length === 0) return;
    let resolve!: () => void;
    const chunk: Chunk = {
      startMs: c.startMs,
      endMs: c.endMs,
      speechMs: c.speechMs,
      levelDb: dbOf(c.levels.reduce((a, b) => a + b, 0) / Math.max(1, c.levels.length)),
      done: false,
      ready: new Promise<void>((r) => (resolve = r)),
    };
    this.chunks.push(chunk);
    while (this.chunks.length > 0 && this.chunks[0]!.endMs < chunk.endMs - VOICE.keepMs) this.chunks.shift();
    const finish = (label: VoiceLabel | 'none', sim?: number) => {
      chunk.label = label;
      chunk.sim = sim;
      chunk.done = true;
      resolve();
      if (!this.closed) this.o.onChunk?.({ startMs: chunk.startMs, endMs: chunk.endMs, speechMs: chunk.speechMs, levelDb: chunk.levelDb, sim, label });
    };
    if (c.speechMs < VOICE.minMs) return finish('none');
    let audio: Uint8Array | null = concatPcm(c.frames);
    this.chain = this.chain.then(async () => {
      if (this.closed || !audio) return finish('none');
      try {
        const e = await this.o.embedder.embed(audio);
        const sim = cosine(e, this.o.print.centroid);
        finish(voiceLabel(sim, chunk.speechMs, this.o.print), sim);
      } catch {
        finish('none');
      } finally {
        audio = null; // the audio is gone once scored
      }
    });
  }

  /**
   * Wait (at most `ms`) until the speech between `startMs` and `endMs` is scored.
   * Speech still being collected for that sentence is scored now, not when the
   * speaker pauses.
   */
  async settle(startMs: number, endMs: number, ms: number = VOICE.settleMs): Promise<void> {
    const c = this.cur;
    if (c && c.startMs < endMs && c.speechMs >= VOICE.minMs) this.close(true);
    const pending = this.chunks.filter((k) => !k.done && k.startMs < endMs && k.endMs > startMs);
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(pending.map((k) => k.ready)), new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }

  /** What the voice says about the speech between `startMs` and `endMs` (audio clock). */
  query(startMs: number, endMs: number): VoiceQuery {
    let self = 0;
    let other = 0;
    let gray = 0;
    let simSum = 0;
    for (const k of this.chunks) {
      if (!k.done || k.label === undefined || k.label === 'none' || k.sim === undefined) continue;
      const overlap = Math.min(endMs, k.endMs) - Math.max(startMs, k.startMs);
      // a sliver of a neighbouring chunk (timestamps bleed) is not this sentence's voice
      if (overlap <= 0 || overlap < Math.min(300, 0.5 * (k.endMs - k.startMs))) continue;
      if (k.label === 'self') self += overlap;
      else if (k.label === 'other') other += overlap;
      else gray += overlap;
      simSum += k.sim * overlap;
    }
    const total = self + other + gray;
    if (total === 0) return { verdict: 'none', speechMs: 0 };
    const sim = simSum / total;
    if (self >= VOICE.mixedMs && other >= VOICE.mixedMs) return { verdict: 'mixed', sim, speechMs: total };
    if (self >= VOICE.majority * total) return { verdict: 'self', sim, speechMs: total };
    if (other >= VOICE.majority * total) return { verdict: 'other', sim, speechMs: total };
    return { verdict: 'gray', sim, speechMs: total };
  }

  /**
   * Where the voice changes between `startMs` and `endMs`: one point in each
   * pause between a stretch that is clearly the wearer and one that is clearly
   * someone else (both at least `mixedMs` of speech). A speech-to-text engine
   * cuts its utterance there, so a quick turn change becomes two sentences
   * with one voice each instead of one "mixed" sentence. Waits at most `ms`
   * for the speech to be scored; returns [] when unsure.
   */
  async splitPoints(startMs: number, endMs: number, ms: number = VOICE.settleMs): Promise<number[]> {
    await this.settle(startMs, endMs, ms);
    const labelled = this.chunks
      .filter((k) => k.done && (k.label === 'self' || k.label === 'other') && k.speechMs >= VOICE.mixedMs && k.endMs > startMs && k.startMs < endMs)
      .sort((a, b) => a.startMs - b.startMs);
    const cuts: number[] = [];
    for (let i = 1; i < labelled.length; i++) {
      const a = labelled[i - 1]!;
      const b = labelled[i]!;
      if (a.label === b.label) continue;
      const at = Math.round((a.endMs + b.startMs) / 2);
      // keep both sides worth transcribing
      if (at - startMs >= 500 && endMs - at >= 500) cuts.push(at);
    }
    return cuts;
  }

  /** End of the conversation: drop everything, including audio not yet scored. */
  clear(): void {
    this.closed = true;
    this.cur = null;
    this.chunks = [];
  }
}
