import { describe, expect, it } from 'vitest';
import { pcmToWav, Vad } from '../src/pcm.js';
import { ChunkedStt, DeepgramStt, type WsCtor } from '../src/stt.js';
import type { TranscriptSegment } from '../src/types.js';

/** Minimal fake of the WebSocket API used by DeepgramStt. */
class FakeWs {
  static all: FakeWs[] = [];
  static get last(): FakeWs {
    return FakeWs.all[FakeWs.all.length - 1]!;
  }
  readyState = 0;
  binaryType = 'blob';
  sent: unknown[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor(
    public url: string,
    public protocols: string[],
  ) {
    FakeWs.all.push(this);
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.({});
    }, 0);
  }
  send(d: unknown) {
    this.sent.push(d);
  }
  close() {
    this.readyState = 3;
  }
  /** Server-side drop. */
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1011, reason: 'net' });
  }
  deliver(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}
const Fake = FakeWs as unknown as WsCtor;

const tone = (ms: number, amp = 0.3) => {
  const n = (16_000 * ms) / 1000;
  const out = new Uint8Array(n * 2);
  const v = new DataView(out.buffer);
  for (let i = 0; i < n; i++) v.setInt16(i * 2, Math.sin(i / 8) * amp * 32767, true);
  return out;
};
const result = (text: string, start: number, duration: number, extra: Record<string, unknown> = {}) => ({
  type: 'Results',
  start,
  duration,
  channel: { alternatives: [{ transcript: text }] },
  ...extra,
});

describe('DeepgramStt', () => {
  it('authenticates via subprotocol and streams PCM, buffering frames sent before open', async () => {
    FakeWs.all = [];
    const stt = new DeepgramStt({ apiKey: 'DG', keyterms: ['solana'], WebSocketImpl: Fake });
    stt.push({ pcm: tone(100), role: 'self', tMs: 0 });
    await stt.start();
    const ws = FakeWs.last;
    expect(ws.protocols).toEqual(['token', 'DG']);
    expect(ws.url).toContain('encoding=linear16');
    expect(ws.url).toContain('utterance_end_ms=1000');
    expect(ws.url).toContain('keyterm=solana');
    expect(ws.sent.length).toBe(1); // replayed on open
    await stt.stop();
    expect(ws.sent.some((s) => typeof s === 'string' && s.includes('CloseStream'))).toBe(true);
  });

  it('joins is_final fragments into one utterance (regression: split sentences)', async () => {
    FakeWs.all = [];
    const segs: TranscriptSegment[] = [];
    const stt = new DeepgramStt({ apiKey: 'DG', WebSocketImpl: Fake });
    stt.onSegment((s) => segs.push(s));
    await stt.start();
    const ws = FakeWs.last;
    ws.deliver(result("I'll trim", 1.0, 0.6, { is_final: false }));
    ws.deliver(result("I'll trim half", 1.0, 0.9, { is_final: true }));
    ws.deliver(result('my SOL', 1.9, 0.5, { is_final: false }));
    ws.deliver(result('my SOL into this bounce', 1.9, 1.2, { is_final: true, speech_final: true }));
    const finals = segs.filter((s) => s.isFinal);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ text: "I'll trim half my SOL into this bounce", startMs: 1000, endMs: 3100 });
    expect(segs.filter((s) => !s.isFinal).map((s) => s.text)).toEqual(["I'll trim", "I'll trim half my SOL"]);
    ws.deliver(result('Are you still long', 4.0, 1.0, { is_final: true }));
    ws.deliver({ type: 'UtteranceEnd' });
    expect(segs.filter((s) => s.isFinal).map((s) => s.text)).toContain('Are you still long');
    await stt.stop();
  });

  it('flush sends Finalize and emits the pending utterance', async () => {
    FakeWs.all = [];
    const segs: TranscriptSegment[] = [];
    const stt = new DeepgramStt({ apiKey: 'DG', WebSocketImpl: Fake });
    stt.onSegment((s) => s.isFinal && segs.push(s));
    await stt.start();
    const ws = FakeWs.last;
    ws.deliver(result('yes hedge half', 0.2, 1.0, { is_final: true }));
    stt.flush();
    expect(ws.sent.some((s) => typeof s === 'string' && s.includes('Finalize'))).toBe(true);
    ws.deliver(result('', 1.2, 0.1, { is_final: true, from_finalize: true }));
    expect(segs.map((s) => s.text)).toEqual(['yes hedge half']);
    await stt.stop();
  });

  it('reconnects after a drop and replays unfinalized audio on the session clock', async () => {
    FakeWs.all = [];
    const segs: TranscriptSegment[] = [];
    const statuses: string[] = [];
    const stt = new DeepgramStt({ apiKey: 'DG', WebSocketImpl: Fake, onStatus: (s) => statuses.push(s) });
    stt.onSegment((s) => s.isFinal && segs.push(s));
    await stt.start();
    const first = FakeWs.last;
    for (let i = 0; i < 30; i++) stt.push({ pcm: tone(100), role: 'other', tMs: i * 100 }); // 0-3 s
    first.deliver(result('funding on SOL is negative', 0.5, 1.5, { is_final: true, speech_final: true })); // final up to 2.0 s
    first.drop();
    await new Promise((r) => setTimeout(r, 500));
    const second = FakeWs.last;
    expect(second).not.toBe(first);
    expect(second.sent.length).toBe(10); // frames from 2.0 s to 3.0 s replayed
    second.deliver(result('are you still long', 0.1, 0.8, { is_final: true, speech_final: true }));
    expect(segs[1]).toMatchObject({ text: 'are you still long', startMs: 2100, endMs: 2900 });
    expect(statuses).toContain('reconnecting');
    await stt.stop();
  });
});

describe('ChunkedStt', () => {
  it('cuts utterances with the VAD and posts WAV to the OpenAI transcription API', async () => {
    const bodies: FormData[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      bodies.push(init.body as FormData);
      return new Response(JSON.stringify({ text: "I'll trim half my SOL" }), { status: 200 });
    }) as unknown as typeof fetch;
    const segs: TranscriptSegment[] = [];
    const stt = new ChunkedStt({ apiKey: 'OA', fetchImpl });
    stt.onSegment((s) => segs.push(s));
    await stt.start();
    for (let i = 0; i < 5; i++) stt.push({ pcm: new Uint8Array(3200), role: 'self', tMs: i * 100 }); // 0.5 s silence
    for (let i = 0; i < 15; i++) stt.push({ pcm: tone(100), role: 'self', tMs: 500 + i * 100 }); // 1.5 s speech
    for (let i = 0; i < 8; i++) stt.push({ pcm: new Uint8Array(3200), role: 'self', tMs: 2000 + i * 100 }); // hangover
    await stt.stop();
    expect(bodies).toHaveLength(1);
    expect((bodies[0]!.get('file') as Blob).type).toBe('audio/wav');
    expect(segs[0]).toMatchObject({ text: "I'll trim half my SOL", isFinal: true, startMs: 500 });
  });

  it('emits in spoken order even when a later transcription would finish first', async () => {
    const texts = ['first, slow', 'second, fast'];
    let call = 0;
    const transcribe = async () => {
      const i = call++;
      await new Promise((r) => setTimeout(r, i === 0 ? 60 : 1));
      return texts[i]!;
    };
    const segs: string[] = [];
    const stt = new ChunkedStt({ transcribe });
    stt.onSegment((s) => segs.push(s.text));
    let t = 0;
    const speak = (ms: number) => {
      for (let i = 0; i < ms / 100; i++, t += 100) stt.push({ pcm: tone(100), role: 'self', tMs: t });
      for (let i = 0; i < 8; i++, t += 100) stt.push({ pcm: new Uint8Array(3200), role: 'self', tMs: t });
    };
    speak(1000);
    speak(1000);
    await stt.stop();
    expect(segs).toEqual(['first, slow', 'second, fast']);
  });

  it('flush closes an utterance mid-speech (push-to-talk release)', async () => {
    const segs: string[] = [];
    const stt = new ChunkedStt({ transcribe: async () => 'call you after' });
    stt.onSegment((s) => segs.push(s.text));
    for (let i = 0; i < 10; i++) stt.push({ pcm: tone(100), role: 'self', tMs: i * 100 });
    stt.flush();
    await stt.stop();
    expect(segs).toEqual(['call you after']);
  });
});

describe('Vad', () => {
  it('learns a noisy room and still finds speech above it', () => {
    const vad = new Vad();
    for (let i = 0; i < 50; i++) vad.push(tone(100, 0.02)); // steady café noise
    expect(vad.isSpeaking).toBe(false);
    expect(vad.threshold).toBeGreaterThan(0.012);
    expect(vad.push(tone(100, 0.3))).toBe('start');
  });
});

describe('pcmToWav', () => {
  it('writes a valid 44-byte RIFF header', () => {
    const wav = pcmToWav(new Uint8Array(3200));
    const head = new TextDecoder().decode(wav.slice(0, 4));
    const v = new DataView(wav.buffer);
    expect(head).toBe('RIFF');
    expect(v.getUint32(24, true)).toBe(16000);
    expect(v.getUint32(40, true)).toBe(3200);
    expect(wav.byteLength).toBe(3244);
  });
});
