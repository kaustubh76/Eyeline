import type { SpeakerRole } from './types.js';

export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SAMPLE = 2;

/** Duration in ms of a s16le mono 16 kHz buffer. */
export function pcmDurationMs(byteLength: number): number {
  return (byteLength / BYTES_PER_SAMPLE / SAMPLE_RATE) * 1000;
}

/** Root-mean-square level of a s16le buffer, normalised to 0..1. */
export function rms(pcm: Uint8Array): number {
  const n = Math.floor(pcm.byteLength / 2);
  if (n === 0) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = view.getInt16(i * 2, true) / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

export function concatPcm(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((a, c) => a + c.byteLength, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

/** Wrap s16le mono 16 kHz PCM in a WAV container (for chunked STT APIs). */
export function pcmToWav(pcm: Uint8Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + pcm.byteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true); // PCM chunk size
  v.setUint16(20, 1, true); // PCM format
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * BYTES_PER_SAMPLE, true);
  v.setUint16(32, BYTES_PER_SAMPLE, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, pcm.byteLength, true);
  return concatPcm([new Uint8Array(header), pcm]);
}

/**
 * Energy-based voice activity detector with hangover, used to cut utterances
 * for chunked STT engines. The threshold follows the room: the 10th percentile
 * of the last ~5 s of frame levels is the noise floor (word gaps reach it even
 * mid-sentence), and speech must rise `ratio` above it.
 */
export class Vad {
  private speaking = false;
  private silentMs = 0;
  /** Recent per-frame levels; their 10th percentile is the room's noise floor. */
  private levels: number[] = [];
  constructor(
    private readonly minThreshold = 0.012,
    private readonly hangoverMs = 600,
    private readonly ratio = 3,
    private readonly windowFrames = 50,
    private readonly maxThreshold = 0.06,
  ) {}

  get threshold(): number {
    if (this.levels.length === 0) return this.minThreshold;
    return Math.min(this.maxThreshold, Math.max(this.minThreshold, this.floor * this.ratio));
  }

  /** The room's level: the 10th percentile of recent frame levels (0 before any audio). */
  get floor(): number {
    if (this.levels.length === 0) return 0;
    const sorted = [...this.levels].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * 0.1)]!;
  }

  /** Was the last frame above the threshold (speech, not the silence tail)? */
  lastFrameLoud = false;

  /** Returns 'start' | 'end' | null transitions for this frame. */
  push(pcm: Uint8Array): 'start' | 'end' | null {
    const level = rms(pcm);
    this.levels.push(level);
    if (this.levels.length > this.windowFrames) this.levels.shift();
    const loud = level >= this.threshold;
    this.lastFrameLoud = loud;
    const dur = pcmDurationMs(pcm.byteLength);
    if (loud) {
      this.silentMs = 0;
      if (!this.speaking) {
        this.speaking = true;
        return 'start';
      }
      return null;
    }
    if (this.speaking) {
      this.silentMs += dur;
      if (this.silentMs >= this.hangoverMs) {
        this.speaking = false;
        this.silentMs = 0;
        return 'end';
      }
    }
    return null;
  }

  /** Force the current utterance to end (e.g. the wearer released push-to-talk). */
  reset(): void {
    this.speaking = false;
    this.silentMs = 0;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }
}

/**
 * Remembers the G2 per-frame speaker role so that a transcript segment (which
 * arrives later, with start/end times) can be attributed to "self" or "other"
 * by majority vote over its time window.
 */
export class RoleTimeline {
  private frames: { tMs: number; durMs: number; role: SpeakerRole }[] = [];
  constructor(private readonly keepMs = 120_000) {}

  push(tMs: number, durMs: number, role: SpeakerRole): void {
    this.frames.push({ tMs, durMs, role });
    const cutoff = tMs - this.keepMs;
    while (this.frames.length > 0 && this.frames[0]!.tMs < cutoff) this.frames.shift();
  }

  majority(startMs: number, endMs: number): SpeakerRole {
    const tally: Record<SpeakerRole, number> = { self: 0, other: 0, unknown: 0 };
    for (const f of this.frames) {
      const overlap = Math.min(endMs, f.tMs + f.durMs) - Math.max(startMs, f.tMs);
      if (overlap > 0) tally[f.role] += overlap;
    }
    if (tally.self === 0 && tally.other === 0) return 'unknown';
    return tally.self >= tally.other ? 'self' : 'other';
  }
}
