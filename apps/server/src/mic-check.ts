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
