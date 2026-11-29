import { describe, expect, it } from 'vitest';
import { dbfs, micVerdict, pcmPeak } from '../src/mic-check.js';

const pcm = (samples: number[]) => {
  const b = new Uint8Array(samples.length * 2);
  const v = new DataView(b.buffer);
  samples.forEach((s, i) => v.setInt16(i * 2, s, true));
  return b;
};

describe('is any sound reaching EYELINE?', () => {
  it('reads the loudest 16-bit sample, ignoring a dangling odd byte', () => {
    expect(pcmPeak(pcm([0, 0, 0]))).toBe(0);
    expect(pcmPeak(pcm([3, -1200, 400]))).toBe(1200);
    expect(pcmPeak(pcm([-32768]))).toBe(32768);
    expect(pcmPeak(new Uint8Array([0x10, 0x00, 0x7f]))).toBe(16);
  });

  it('no audio at all: the glasses never started the mic', () => {
    expect(micVerdict({ ms: 0, peak: 0 })?.title).toBe('NO SOUND FROM THE MIC');
  });

  it("only digital silence: the OS gives the app no microphone (macOS sends zeros, no error)", () => {
    const v = micVerdict({ ms: 6000, peak: 0 });
    expect(v?.title).toBe('MIC IS SILENT');
    expect(v?.note).toMatch(/npm run sim/);
  });

  it('a quiet room is not silence: room noise alone peaks far above zero', () => {
    expect(micVerdict({ ms: 6000, peak: 90 })).toBeNull();
    expect(micVerdict({ ms: 6000, peak: 9000 })).toBeNull();
  });

  it('dBFS for the session log', () => {
    expect(dbfs(0)).toBe('-inf');
    expect(dbfs(32768)).toBe('0');
    expect(dbfs(328)).toBe('-40');
  });
});
