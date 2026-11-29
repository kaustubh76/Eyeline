import { describe, expect, it } from 'vitest';
import { dbfs, heardLine, micVerdict, pcmPeak, SoftGain } from '../src/mic-check.js';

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

  it('quiet speech is lifted for speech-to-text, at most x8', () => {
    const g = new SoftGain();
    const quiet = pcm(Array.from({ length: 1600 }, (_, i) => Math.round(1000 * Math.sin(i / 5)))); // about -30 dBFS
    let out = quiet;
    for (let i = 0; i < 30; i++) out = g.apply(quiet);
    expect(pcmPeak(out)).toBeGreaterThan(7000);
    expect(pcmPeak(out)).toBeLessThanOrEqual(8000);
    expect(g.maxGain).toBeLessThanOrEqual(8);
  });

  it('loud speech passes untouched, and a sudden shout after quiet never clips', () => {
    const g = new SoftGain();
    const loud = pcm(Array.from({ length: 1600 }, (_, i) => Math.round(20_000 * Math.sin(i / 5))));
    expect(g.apply(loud)).toBe(loud);
    const h = new SoftGain();
    const quiet = pcm(Array.from({ length: 1600 }, (_, i) => Math.round(800 * Math.sin(i / 5))));
    for (let i = 0; i < 30; i++) h.apply(quiet);
    const shout = pcm(Array.from({ length: 1600 }, (_, i) => Math.round(30_000 * Math.sin(i / 5))));
    expect(pcmPeak(h.apply(shout))).toBeLessThanOrEqual(30_000);
  });

  it('digital silence stays silence', () => {
    expect(pcmPeak(new SoftGain().apply(pcm(new Array(1600).fill(0))))).toBe(0);
  });

  it('the status row shows the last words heard, cut to fit the lens', () => {
    expect(heardLine('Funding on SOL is crazy')).toBe('heard: "Funding on SOL is crazy"');
    expect(heardLine('Honestly, I think funding on SOL is crazy right now')).toBe('heard: "…on SOL is crazy right now"');
    expect(heardLine('  spaced   out  ')).toBe('heard: "spaced out"');
  });

  it('dBFS for the session log', () => {
    expect(dbfs(0)).toBe('-inf');
    expect(dbfs(32768)).toBe('0');
    expect(dbfs(328)).toBe('-40');
  });
});
