import { describe, expect, it } from 'vitest';
import { sttKeyterms } from '../src/assets.js';
import { pcmToWav, Vad } from '../src/pcm.js';
import { ChunkedStt, DEFAULT_ENDPOINTING_MS, DeepgramStt, deepgramFailure, FallbackStt, type WsCtor } from '../src/stt.js';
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
  /** Like Deepgram: answer CloseStream with Metadata, then close. Off to script late results by hand. */
  autoClose = true;
  send(d: unknown) {
    this.sent.push(d);
    if (this.autoClose && typeof d === 'string' && d.includes('CloseStream')) {
      setTimeout(() => {
        this.deliver({ type: 'Metadata', request_id: 'fake' });
        this.readyState = 3;
        this.onclose?.({ code: 1000 });
      }, 5);
    }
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

/** A handshake Deepgram refuses, the way the `ws` package reports it. */
class RejectWs {
  readyState = 0;
  binaryType = 'blob';
  onopen: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor(
    public url: string,
    public protocols: string[],
  ) {
    setTimeout(() => {
      this.onerror?.({ message: 'Unexpected server response: 401' });
      this.readyState = 3;
      this.onclose?.({ code: 1006 });
    }, 0);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
}
const Reject = RejectWs as unknown as WsCtor;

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
    // Wait for the reconnected socket to be open (a fixed sleep raced the 400 ms backoff under load).
    for (const end = Date.now() + 3000; (FakeWs.last === first || FakeWs.last.readyState !== 1) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
    const second = FakeWs.last;
    expect(second).not.toBe(first);
    expect(second.sent.length).toBe(10); // frames from 2.0 s to 3.0 s replayed
    second.deliver(result('are you still long', 0.1, 0.8, { is_final: true, speech_final: true }));
    expect(segs[1]).toMatchObject({ text: 'are you still long', startMs: 2100, endMs: 2900 });
    expect(statuses).toContain('reconnecting');
    await stt.stop();
  });

  it('keeps results Deepgram sends after CloseStream (regression: last sentence lost on stop)', async () => {
    FakeWs.all = [];
    const segs: TranscriptSegment[] = [];
    const stt = new DeepgramStt({ apiKey: 'DG', WebSocketImpl: Fake });
    stt.onSegment((s) => s.isFinal && segs.push(s));
    await stt.start();
    const ws = FakeWs.last;
    ws.autoClose = false;
    setTimeout(() => {
      ws.deliver(result('I will send you the deck by Thursday', 3.0, 1.4, { is_final: true }));
      ws.deliver({ type: 'Metadata', request_id: 'r1' });
    }, 800); // later than the old fixed 600 ms wait
    const t0 = Date.now();
    await stt.stop();
    expect(segs.map((s) => s.text)).toEqual(['I will send you the deck by Thursday']);
    expect(Date.now() - t0).toBeLessThan(2000); // returned on Metadata, not at the 3 s timeout
  });

  it('stops waiting at the close timeout if Deepgram goes quiet', async () => {
    FakeWs.all = [];
    const stt = new DeepgramStt({ apiKey: 'DG', WebSocketImpl: Fake, closeTimeoutMs: 80 });
    await stt.start();
    FakeWs.last.autoClose = false;
    const t0 = Date.now();
    await stt.stop();
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('says why the connection was refused instead of a generic failure', async () => {
    await expect(new DeepgramStt({ apiKey: 'bad', WebSocketImpl: Reject }).start()).rejects.toThrow('Deepgram rejected the API key (401)');
    expect(deepgramFailure('Unexpected server response: 402')).toBe('Deepgram: out of credits (402)');
    expect(deepgramFailure('Unexpected server response: 429')).toBe('Deepgram: rate limited (429)');
    expect(deepgramFailure('getaddrinfo ENOTFOUND api.deepgram.com')).toBe('Deepgram connection failed: getaddrinfo ENOTFOUND api.deepgram.com');
    expect(deepgramFailure()).toBe('Deepgram connection failed');
  });

  it('passes model, language and endpointing to Deepgram', async () => {
    FakeWs.all = [];
    const tuned = new DeepgramStt({ apiKey: 'DG', model: 'nova-3-general', language: 'multi', endpointingMs: 500, WebSocketImpl: Fake });
    await tuned.start();
    const url = new URL(FakeWs.last.url);
    expect([url.searchParams.get('model'), url.searchParams.get('language'), url.searchParams.get('endpointing')]).toEqual(['nova-3-general', 'multi', '500']);
    await tuned.stop();
    const plain = new DeepgramStt({ apiKey: 'DG', WebSocketImpl: Fake });
    await plain.start();
    expect(new URL(FakeWs.last.url).searchParams.get('endpointing')).toBe(String(DEFAULT_ENDPOINTING_MS));
    await plain.stop();
  });
});

describe('FallbackStt', () => {
  it('starts the fallback when the primary is refused, and keeps audio pushed meanwhile', async () => {
    const reasons: string[] = [];
    const segs: string[] = [];
    let built = 0;
    const stt = new FallbackStt({
      primary: new DeepgramStt({ apiKey: 'bad', WebSocketImpl: Reject }),
      fallback: () => {
        built++;
        return new ChunkedStt({ transcribe: async () => 'are you still long solana' });
      },
      onFallback: (r) => reasons.push(r),
    });
    stt.onSegment((s) => segs.push(s.text));
    const starting = stt.start();
    for (let i = 0; i < 5; i++) stt.push({ pcm: new Uint8Array(3200), role: 'other', tMs: i * 100 }); // arrives before start settles
    await starting;
    for (let i = 0; i < 15; i++) stt.push({ pcm: tone(100), role: 'other', tMs: 500 + i * 100 });
    for (let i = 0; i < 8; i++) stt.push({ pcm: new Uint8Array(3200), role: 'other', tMs: 2000 + i * 100 });
    await stt.stop();
    expect(built).toBe(1);
    expect(reasons).toEqual(['Deepgram rejected the API key (401)']);
    expect(stt.reason).toBe('Deepgram rejected the API key (401)');
    expect(segs).toEqual(['are you still long solana']);
  });

  it('never builds the fallback while the primary works', async () => {
    FakeWs.all = [];
    let built = 0;
    const segs: string[] = [];
    const stt = new FallbackStt({
      primary: new DeepgramStt({ apiKey: 'DG', WebSocketImpl: Fake }),
      fallback: () => {
        built++;
        return new ChunkedStt({ transcribe: async () => 'x' });
      },
    });
    stt.onSegment((s) => s.isFinal && segs.push(s.text));
    await stt.start();
    FakeWs.last.deliver(result('hello', 0, 1, { is_final: true, speech_final: true }));
    await stt.stop();
    expect(built).toBe(0);
    expect(stt.reason).toBeNull();
    expect(segs).toEqual(['hello']);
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

describe('sttKeyterms', () => {
  it('boosts the people first, then action words and tickers, never the known mishearings', () => {
    const terms = sttKeyterms(['Rahul', 'rahul']);
    expect(terms[0]).toBe('Rahul');
    for (const t of ['trim', 'stop loss', 'funding', 'position', 'desk', 'deck', 'EYELINE', 'SOL', 'ETH', 'BTC', 'HYPE', 'solana', 'bitcoin']) expect(terms).toContain(t);
    for (const t of ['soul', 'sole', 'hyp', 'OP', 'edh']) expect(terms).not.toContain(t);
    expect(new Set(terms.map((t) => t.toLowerCase())).size).toBe(terms.length);
    expect(terms.length).toBeLessThanOrEqual(90);
    expect(sttKeyterms([], 5)).toHaveLength(5);
  });
});

describe('spec fixes: no paid call for a click, no hang on a dead network', () => {
  it('a 100 ms burst is noise: the silence tail the VAD waits through does not make it 700 ms of speech', async () => {
    let calls = 0;
    const stt = new ChunkedStt({ transcribe: async () => (calls++, 'x') });
    await stt.start();
    for (let i = 0; i < 5; i++) stt.push({ pcm: new Uint8Array(3200), role: 'self', tMs: i * 100 }); // quiet room
    stt.push({ pcm: tone(100), role: 'self', tMs: 500 }); // a click
    for (let i = 0; i < 8; i++) stt.push({ pcm: new Uint8Array(3200), role: 'self', tMs: 600 + i * 100 }); // tail
    await stt.stop();
    expect(calls).toBe(0);
  });

  it('a Deepgram connect that never opens fails after connectTimeoutMs, so the fallback takes over', async () => {
    class SilentWs {
      static made = 0;
      readyState = 0;
      binaryType = 'blob';
      closed = false;
      onopen: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      constructor() {
        SilentWs.made++;
      }
      send() {}
      close() {
        this.closed = true;
      }
    }
    const t0 = Date.now();
    await expect(new DeepgramStt({ apiKey: 'DG', WebSocketImpl: SilentWs as unknown as WsCtor, connectTimeoutMs: 150 }).start()).rejects.toThrow('Deepgram connection failed: no answer in 0 s');
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
