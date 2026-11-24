import { describe, expect, it } from 'vitest';
import { ChunkedStt, DeepgramStt } from '../src/stt.js';
import { pcmToWav } from '../src/pcm.js';
import type { TranscriptSegment } from '../src/types.js';

/** Minimal fake of the browser WebSocket used by DeepgramStt. */
class FakeWs {
  static last: FakeWs | null = null;
  readonly OPEN = 1;
  readyState = 0;
  binaryType = 'blob';
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor(
    public url: string,
    public protocols: string[],
  ) {
    FakeWs.last = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(d: unknown) {
    this.sent.push(d);
  }
  close() {
    this.readyState = 3;
  }
  deliver(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

const tone = (ms: number, amp = 0.3) => {
  const n = (16_000 * ms) / 1000;
  const out = new Uint8Array(n * 2);
  const v = new DataView(out.buffer);
  for (let i = 0; i < n; i++) v.setInt16(i * 2, Math.sin(i / 8) * amp * 32767, true);
  return out;
};

describe('DeepgramStt', () => {
  it('authenticates via subprotocol, streams PCM and emits timed segments', async () => {
    const segs: TranscriptSegment[] = [];
    const stt = new DeepgramStt({ apiKey: 'DG', keyterms: ['solana'], WebSocketImpl: FakeWs as unknown as typeof WebSocket });
    stt.onSegment((s) => segs.push(s));
    stt.push({ pcm: tone(100), role: 'self', tMs: 0 }); // buffered before open
    await stt.start();
    const ws = FakeWs.last!;
    expect(ws.protocols).toEqual(['token', 'DG']);
    expect(ws.url).toContain('encoding=linear16');
    expect(ws.url).toContain('sample_rate=16000');
    expect(ws.url).toContain('keyterm=solana');
    expect(ws.sent.length).toBe(1);
    ws.deliver({ type: 'Results', is_final: true, start: 1.5, duration: 2, channel: { alternatives: [{ transcript: 'are you still long solana' }] } });
    ws.deliver({ type: 'Metadata' });
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({ text: 'are you still long solana', isFinal: true, startMs: 1500, endMs: 3500 });
    await stt.stop();
    expect(ws.sent.some((s) => typeof s === 'string' && s.includes('CloseStream'))).toBe(true);
  });
});

describe('ChunkedStt', () => {
  it('cuts utterances with the VAD and posts WAV to the transcription API', async () => {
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
    const file = bodies[0]!.get('file') as Blob;
    expect(file.type).toBe('audio/wav');
    expect(segs[0]).toMatchObject({ text: "I'll trim half my SOL", isFinal: true });
    expect(segs[0]!.startMs).toBe(500);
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
