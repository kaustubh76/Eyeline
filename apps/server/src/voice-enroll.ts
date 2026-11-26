import {
  checkLine,
  concatPcm,
  cosine,
  enrollStats,
  meanVector,
  pcmDurationMs,
  Vad,
  VoiceTrack,
  type LineProblem,
  type ScoredChunk,
  type SpeakerEmbedder,
  type Tone,
  type Voiceprint,
} from '@eyeline/conversation-kit';
import type { StoredVoiceprint } from './voice-store.js';

/**
 * Teaching EYELINE the wearer's voice, on the lens: three lines read aloud,
 * each checked (long enough, loud enough, not clipped, not drowned in noise,
 * one voice, the same voice as the other lines). Only the resulting vectors
 * are kept, never the audio. Also: TEST (who does it think is talking?).
 */

/** What the wearer reads. Trading phrases, so the voice EYELINE knows best is the one that trades. */
export const TEACH_LINES = [
  "I'll trim half my SOL into this bounce, and keep the rest running.",
  "I'm going long ETH here, with a stop just under sixteen hundred.",
  'Are you still long Solana, or did you sell after the unlock?',
];

/** Lens copy for a line that can't be used. */
export const PROBLEM_COPY: Record<LineProblem | 'another_voice' | 'no_match' | 'no_speech', [string, string]> = {
  too_short: ['TOO SHORT', 'read the whole line'],
  too_quiet: ["CAN'T HEAR YOU", 'a little louder, mic close'],
  too_loud: ['TOO LOUD', 'a little softer'],
  too_noisy: ['TOO NOISY', 'find a quieter spot'],
  another_voice: ['ANOTHER VOICE?', 'read it alone'],
  no_match: ["DIDN'T MATCH", 'was that you? read it again'],
  no_speech: ['NOTHING HEARD', 'read the line aloud'],
};

export interface VoiceUi {
  /** Show a card without actions (a double tap cancels; the wearer routes it). */
  show(title: string, lines: string[], tone?: Tone): void;
  /** One line on the status row. */
  status(text: string): void;
}

/** A modal voice activity on the glasses: it owns the mic until it ends. */
export interface VoiceActivity {
  readonly kind: 'teach' | 'test';
  push(pcm: Uint8Array): void;
  cancel(why: string): void;
  /** Resolves when the activity ends (saved, cancelled, failed, timed out). */
  readonly done: Promise<void>;
}

const MAX_FAILURES = 3;
const MAX_LINE_MS = 12_000;
const WAIT_FOR_SPEECH_MS = 20_000;
const PRE_ROLL_FRAMES = 3;

export interface TeachOptions {
  embedder: SpeakerEmbedder;
  ui: VoiceUi;
  /** When the wearer agreed (the tap on "teach"). */
  consentAt: string;
  /** Wrap a line of text into at most `n` lens lines. */
  wrap: (text: string, n: number) => string[];
  /** The finished voiceprint; called once, only on success. */
  save: (r: StoredVoiceprint) => void;
  log?: (m: string) => void;
}

type TeachState = 'listening' | 'speaking' | 'checking' | 'ended';

export class VoiceTeacher implements VoiceActivity {
  readonly kind = 'teach' as const;
  readonly done: Promise<void>;
  private end!: () => void;
  private state: TeachState = 'listening';
  private vad = new Vad(0.012, 800); // reading aloud pauses at commas
  private line = 0;
  private failures = 0;
  private frames: Uint8Array[] = [];
  private preRoll: Uint8Array[] = [];
  /** The room's level just before the line, when there was enough audio before it to measure. */
  private roomFloor: number | undefined;
  private framesHeard = 0;
  private speechMs = 0;
  private totalSpeechMs = 0;
  private vectors: Float32Array[] = [];
  private waitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatusAt = 0;

  constructor(private readonly o: TeachOptions) {
    this.done = new Promise<void>((r) => (this.end = r));
    this.prompt();
  }

  private prompt(): void {
    const text = TEACH_LINES[this.line]!;
    this.o.ui.show(`VOICE ${this.line + 1}/${TEACH_LINES.length}: read aloud`, this.o.wrap(`"${text}"`, 3), 'attention');
    this.o.ui.status('● listening | 2x: cancel');
    this.state = 'listening';
    this.frames = [];
    this.speechMs = 0;
    this.vad.reset();
    this.armWait();
  }

  private armWait(): void {
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.waitTimer = setTimeout(() => this.reject('no_speech'), WAIT_FOR_SPEECH_MS);
    this.waitTimer.unref?.();
  }

  push(pcm: Uint8Array): void {
    if (this.state !== 'listening' && this.state !== 'speaking') return;
    const edge = this.vad.push(pcm);
    this.framesHeard++;
    if (this.state === 'listening') {
      if (edge !== 'start') {
        this.preRoll.push(pcm);
        if (this.preRoll.length > PRE_ROLL_FRAMES) this.preRoll.shift();
        return;
      }
      this.state = 'speaking';
      // half a second of room before the line, or the line's own quiet parts stand in for it
      this.roomFloor = this.framesHeard > 5 ? this.vad.floor : undefined;
      this.frames = [...this.preRoll];
      this.preRoll = [];
    }
    this.frames.push(pcm);
    if (this.vad.isSpeaking) this.speechMs += pcmDurationMs(pcm.byteLength);
    if (Date.now() - this.lastStatusAt > 400) {
      this.lastStatusAt = Date.now();
      this.o.ui.status(`● hearing you ${(this.speechMs / 1000).toFixed(1)} s | 2x: cancel`);
    }
    const lineMs = this.frames.reduce((a, f) => a + pcmDurationMs(f.byteLength), 0);
    if (edge === 'end' || lineMs >= MAX_LINE_MS) void this.check(concatPcm(this.frames));
  }

  private async check(pcm: Uint8Array): Promise<void> {
    this.state = 'checking';
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.frames = [];
    this.o.ui.status('● checking...');
    const c = checkLine(pcm, this.roomFloor);
    this.o.log?.(`voice: line ${this.line + 1} - ${(c.speechMs / 1000).toFixed(1)} s speech, ${c.levelDb.toFixed(0)} dBFS, SNR ${c.snrDb.toFixed(0)} dB${c.problem ? `, ${c.problem}` : ''}`);
    if (!c.ok) return this.reject(c.problem!);
    try {
      const v = await this.o.embedder.embed(pcm);
      if (this.isEnded()) return;
      // one voice: the two halves of a long line must sound alike
      if (c.speechMs >= 3000) {
        const half = Math.floor(pcm.byteLength / 4) * 2;
        const [a, b] = await Promise.all([this.o.embedder.embed(pcm.subarray(0, half)), this.o.embedder.embed(pcm.subarray(half))]);
        if (this.isEnded()) return;
        if (cosine(a, b) < 0.45) return this.reject('another_voice');
      }
      // the same voice as the lines before
      if (this.vectors.length > 0 && cosine(v, meanVector(this.vectors)) < 0.5) return this.reject('no_match');
      this.vectors.push(v);
      this.totalSpeechMs += c.speechMs;
    } catch (e) {
      this.o.log?.(`voice: scoring failed: ${(e as Error).message}`);
      return this.finish(null, 'the voice model failed');
    }
    this.line++;
    if (this.line < TEACH_LINES.length) return this.prompt();
    const stats = enrollStats(this.vectors);
    const record: StoredVoiceprint = {
      v: 1,
      model: this.o.embedder.id,
      dim: this.o.embedder.dim,
      consentAt: this.o.consentAt,
      createdAt: new Date().toISOString(),
      lines: this.vectors.map((x) => Array.from(x, (n) => Math.round(n * 1e6) / 1e6)),
      centroid: Array.from(stats.centroid, (n) => Math.round(n * 1e6) / 1e6),
      speechMs: this.totalSpeechMs,
      loo: { mean: round2(stats.loo.mean), min: round2(stats.loo.min) },
      accept: stats.accept,
      reject: round2(stats.reject),
    };
    this.o.save(record);
    this.o.ui.show('VOICE SAVED', [`${TEACH_LINES.length} lines, ${Math.round(this.totalSpeechMs / 1000)} s | match ${stats.loo.mean.toFixed(2)}`, 'numbers only, on your server', 'EYELINE now knows you from them'], 'attention');
    this.finish(record);
  }

  /** Cancelled or finished meanwhile (a check awaits the model). */
  private isEnded(): boolean {
    return this.state === 'ended';
  }

  private reject(problem: keyof typeof PROBLEM_COPY): void {
    if (this.state === 'ended') return;
    this.failures++;
    const [title, hint] = PROBLEM_COPY[problem];
    if (this.failures >= MAX_FAILURES) {
      this.o.ui.show('VOICE NOT SAVED', [`${title.toLowerCase()}: ${hint}`, 'nothing was stored', 'menu > My voice to try again'], 'attention');
      return this.finish(null, problem);
    }
    this.o.ui.show(`${title}: line ${this.line + 1} again`, [hint, ...this.o.wrap(`"${TEACH_LINES[this.line]!}"`, 2)], 'attention');
    this.o.ui.status('● listening | 2x: cancel');
    this.state = 'listening';
    this.frames = [];
    this.speechMs = 0;
    this.vad.reset();
    this.armWait();
  }

  cancel(why: string): void {
    if (this.state === 'ended') return;
    this.o.ui.show('VOICE NOT SAVED', [why, 'nothing was stored'], 'ambient');
    this.finish(null, why);
  }

  private finish(r: StoredVoiceprint | null, why?: string): void {
    if (this.state === 'ended') return;
    this.state = 'ended';
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.frames = [];
    this.preRoll = [];
    this.vectors = [];
    if (!r) this.o.log?.(`voice: not saved (${why ?? 'cancelled'})`);
    this.end();
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/* ------------------------------ TEST: who is talking? ------------------------------ */

export interface TestOptions {
  embedder: SpeakerEmbedder;
  print: Voiceprint;
  ui: VoiceUi;
  /** Ends after this long without speech. */
  idleMs?: number;
  log?: (m: string) => void;
}

/** Shows, per stretch of speech, whether it sounds like the wearer: YOU .81 / NOT YOU .12 / NOT SURE .45. */
export class VoiceTester implements VoiceActivity {
  readonly kind = 'test' as const;
  readonly done: Promise<void>;
  private end!: () => void;
  private readonly track: VoiceTrack;
  private tMs = 0;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private ended = false;
  private counts = { self: 0, other: 0, gray: 0 };

  constructor(private readonly o: TestOptions) {
    this.done = new Promise<void>((r) => (this.end = r));
    this.track = new VoiceTrack({ embedder: o.embedder, print: o.print, onChunk: (c) => this.onChunk(c) });
    o.ui.show('VOICE TEST', ['talk, or let them talk', 'each stretch of speech gets a verdict'], 'attention');
    o.ui.status('● TEST | 2x: done');
    this.armIdle();
  }

  private armIdle(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.cancel('nobody spoke for a while'), this.o.idleMs ?? 60_000);
    this.idle.unref?.();
  }

  push(pcm: Uint8Array): void {
    if (this.ended) return;
    this.track.push(pcm, this.tMs);
    this.tMs += pcmDurationMs(pcm.byteLength);
  }

  private onChunk(c: ScoredChunk): void {
    if (this.ended || c.label === 'none' || c.sim === undefined) return;
    this.armIdle();
    this.counts[c.label]++;
    const s = c.sim.toFixed(2).replace(/^0/, '').replace(/^-0/, '-');
    const secs = `${(c.speechMs / 1000).toFixed(1)} s of speech`;
    if (c.label === 'self') this.o.ui.show(`YOU ${s}`, ['sounds like your voice', secs], 'attention');
    else if (c.label === 'other') this.o.ui.show(`NOT YOU ${s}`, ['someone else: never your trade', secs], 'attention');
    else this.o.ui.show(`NOT SURE ${s}`, ['too close to call: the words decide', secs], 'ambient');
    this.o.log?.(`voice test: ${c.label} ${c.sim.toFixed(2)} (${secs})`);
  }

  cancel(why: string): void {
    if (this.ended) return;
    this.ended = true;
    if (this.idle) clearTimeout(this.idle);
    this.track.clear();
    const { self, other, gray } = this.counts;
    this.o.ui.show('VOICE TEST DONE', [self + other + gray ? `${self} you | ${other} not you | ${gray} unsure` : why, 'nothing was stored'], 'ambient');
    this.end();
  }
}
