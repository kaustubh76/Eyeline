/**
 * Is any sound reaching EYELINE? A microphone the OS refuses (macOS gives an
 * app without microphone access exact zeros, with no error) or glasses that
 * never start the mic leave a live conversation silent, and the lens would
 * just wait. A few seconds in, the wearer is told which one it is.
 */

/** Loudest sample of 16-bit little-endian PCM (0..32768). */
export function pcmPeak(pcm: Uint8Array): number {
  const v = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength - (pcm.byteLength % 2));
  let peak = 0;
  for (let i = 0; i < v.byteLength; i += 2) {
    const s = Math.abs(v.getInt16(i, true));
    if (s > peak) peak = s;
  }
  return peak;
}

export interface MicStats {
  /** Audio received (ms). */
  ms: number;
  /** Loudest sample so far. */
  peak: number;
}

/** Room noise alone peaks well above this; a refused microphone stays at 0. */
const SILENT_PEAK = 16;

export function dbfs(peak: number): string {
  return peak > 0 ? (20 * Math.log10(peak / 32768)).toFixed(0) : '-inf';
}

/**
 * Lifts quiet speech before speech-to-text. A laptop or glasses mic can peak
 * around -40 dBFS, where words get lost; the gain follows the recent peak
 * (instantly down, slowly up), tops out at x8 and never clips: the frame's own
 * peak is part of the recent peak the gain is computed from.
 */
export class SoftGain {
  private recent = 0;
  gain = 1;
  /** The highest gain used, for the conversation's log line. */
  maxGain = 1;

  constructor(private readonly o: { target?: number; max?: number } = {}) {}

  apply(pcm: Uint8Array): Uint8Array {
    this.recent = Math.max(pcmPeak(pcm), this.recent * 0.966);
    const want = this.recent > 0 ? Math.min(this.o.max ?? 8, Math.max(1, (this.o.target ?? 16_000) / this.recent)) : 1;
    this.gain = want < this.gain ? want : this.gain + (want - this.gain) * 0.2;
    this.maxGain = Math.max(this.maxGain, this.gain);
    if (this.gain <= 1.01) return pcm;
    const n = pcm.byteLength - (pcm.byteLength % 2);
    const src = new DataView(pcm.buffer, pcm.byteOffset, n);
    const out = new Uint8Array(n);
    const dst = new DataView(out.buffer);
    for (let i = 0; i < n; i += 2) {
      const v = Math.round(src.getInt16(i, true) * this.gain);
      dst.setInt16(i, v > 32767 ? 32767 : v < -32768 ? -32768 : v, true);
    }
    return out;
  }
}

/** `heard: "…the last words"`: on the status row while you talk, so the lens shows it is listening. */
export function heardLine(text: string, max = 28): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return `heard: "${t}"`;
  const tail = t.slice(-(max - 1));
  const word = tail.indexOf(' ');
  return `heard: "…${word > 0 && word < 10 ? tail.slice(word + 1) : tail}"`;
}

/** What to tell the wearer, or null while sound arrives. */
export function micVerdict(s: MicStats): { title: string; lines: string[]; note: string; log: string } | null {
  if (s.ms < 500) {
    return {
      title: 'NO SOUND FROM THE MIC',
      lines: ['the glasses sent no audio', 'end the conversation, start again'],
      note: 'No audio is arriving from the glasses: end the conversation and start it again.',
      log: `no audio in the first seconds (${Math.round(s.ms)} ms)`,
    };
  }
  if (s.peak <= SILENT_PEAK) {
    return {
      title: 'MIC IS SILENT',
      lines: ['audio arrives, but only silence', 'allow this app the microphone', 'simulator: npm run sim in Terminal'],
      note: 'The microphone sends only silence. On a Mac, the app that started the simulator needs microphone access: run `npm run sim` from your own Terminal and allow the microphone.',
      log: `${(s.ms / 1000).toFixed(1)} s of digital silence (peak ${s.peak}): the OS gives this app no microphone`,
    };
  }
  return null;
}
