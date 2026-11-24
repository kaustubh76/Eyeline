import { concatPcm, pcmDurationMs, pcmToWav, Vad } from './pcm.js';
import type { PcmFrame, TranscriptSegment } from './types.js';

export type SegmentListener = (seg: TranscriptSegment) => void;

/**
 * Speech-to-text engine. Engines report times on the *audio clock*
 * (ms of audio pushed since start), which is the same clock the RoleTimeline
 * uses, so speaker attribution lines up exactly.
 */
export interface SttEngine {
  start(): Promise<void>;
  push(frame: PcmFrame): void;
  stop(): Promise<void>;
  onSegment(l: SegmentListener): () => void;
}

abstract class BaseStt implements SttEngine {
  protected listeners = new Set<SegmentListener>();
  protected counter = 0;
  onSegment(l: SegmentListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  protected emit(seg: Omit<TranscriptSegment, 'id' | 'speaker'> & { speaker?: TranscriptSegment['speaker'] }): void {
    const full: TranscriptSegment = { ...seg, id: `seg-${this.counter++}`, speaker: seg.speaker ?? 'unknown' };
    for (const l of this.listeners) l(full);
  }
  abstract start(): Promise<void>;
  abstract push(frame: PcmFrame): void;
  abstract stop(): Promise<void>;
}

/* ------------------------------ Deepgram streaming ------------------------------ */

export interface DeepgramOptions {
  apiKey: string;
  model?: string;
  language?: string;
  /** Extra keywords to boost (e.g. coin names). */
  keyterms?: string[];
  /** Injected for tests / non-standard runtimes. Defaults to global WebSocket. */
  WebSocketImpl?: typeof WebSocket;
}

interface DeepgramResult {
  type?: string;
  is_final?: boolean;
  start?: number;
  duration?: number;
  channel?: { alternatives?: { transcript?: string }[] };
}

/** Streaming STT over Deepgram's live WebSocket API (~300 ms partials). */
export class DeepgramStt extends BaseStt {
  private ws: WebSocket | null = null;
  private pending: Uint8Array[] = [];
  private keepAlive: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly o: DeepgramOptions) {
    super();
  }

  async start(): Promise<void> {
    const params = new URLSearchParams({
      model: this.o.model ?? 'nova-3',
      language: this.o.language ?? 'en',
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
      smart_format: 'true',
      punctuate: 'true',
      endpointing: '300',
    });
    for (const k of this.o.keyterms ?? []) params.append('keyterm', k);
    const WS = this.o.WebSocketImpl ?? globalThis.WebSocket;
    const ws = new WS(`wss://api.deepgram.com/v1/listen?${params}`, ['token', this.o.apiKey]);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('Deepgram connection failed'));
    });
    ws.onmessage = (ev) => this.onMessage(typeof ev.data === 'string' ? ev.data : '');
    for (const p of this.pending) ws.send(p);
    this.pending = [];
    this.keepAlive = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
    }, 8000);
  }

  private onMessage(raw: string): void {
    if (!raw) return;
    let msg: DeepgramResult;
    try {
      msg = JSON.parse(raw) as DeepgramResult;
    } catch {
      return;
    }
    if (msg.type !== 'Results') return;
    const text = msg.channel?.alternatives?.[0]?.transcript?.trim() ?? '';
    if (!text) return;
    const startMs = (msg.start ?? 0) * 1000;
    const endMs = startMs + (msg.duration ?? 0) * 1000;
    this.emit({ text, isFinal: Boolean(msg.is_final), startMs, endMs });
  }

  push(frame: PcmFrame): void {
    if (this.ws && this.ws.readyState === this.ws.OPEN) this.ws.send(frame.pcm);
    else this.pending.push(frame.pcm);
  }

  async stop(): Promise<void> {
    if (this.keepAlive) clearInterval(this.keepAlive);
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'CloseStream' }));
      await new Promise((r) => setTimeout(r, 400));
      ws.close();
    }
  }
}

/* ------------------------------ Chunked (OpenAI-compatible) ------------------------------ */

export interface ChunkedSttOptions {
  apiKey: string;
  /** OpenAI-compatible /audio/transcriptions endpoint. */
  endpoint?: string;
  model?: string;
  /** Hint words for the model (coin names). */
  prompt?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Utterance-chunked STT: VAD cuts each utterance, then one HTTP call per
 * utterance. Higher latency than streaming but needs only an OpenAI key.
 */
export class ChunkedStt extends BaseStt {
  private vad = new Vad();
  private buf: Uint8Array[] = [];
  private startMs = 0;
  private clockMs = 0;
  private inflight = new Set<Promise<void>>();

  constructor(private readonly o: ChunkedSttOptions) {
    super();
  }

  async start(): Promise<void> {}

  push(frame: PcmFrame): void {
    const dur = pcmDurationMs(frame.pcm.byteLength);
    const edge = this.vad.push(frame.pcm);
    if (edge === 'start') {
      this.buf = [];
      this.startMs = this.clockMs;
    }
    if (this.vad.isSpeaking || edge === 'end') this.buf.push(frame.pcm);
    this.clockMs += dur;
    if (edge === 'end' || (this.vad.isSpeaking && this.clockMs - this.startMs > 15_000)) {
      const audio = concatPcm(this.buf);
      const s = this.startMs;
      const e = this.clockMs;
      this.buf = [];
      this.startMs = this.clockMs;
      const p = this.transcribe(audio, s, e).finally(() => this.inflight.delete(p));
      this.inflight.add(p);
    }
  }

  private async transcribe(pcm: Uint8Array, startMs: number, endMs: number): Promise<void> {
    if (pcm.byteLength < 6400) return; // < 200 ms: noise
    const form = new FormData();
    const wav = pcmToWav(pcm);
    form.append('file', new Blob([wav.slice().buffer as ArrayBuffer], { type: 'audio/wav' }), 'utterance.wav');
    form.append('model', this.o.model ?? 'gpt-4o-mini-transcribe');
    if (this.o.prompt) form.append('prompt', this.o.prompt);
    const f = this.o.fetchImpl ?? fetch;
    const res = await f(this.o.endpoint ?? 'https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.o.apiKey}` },
      body: form,
    });
    if (!res.ok) return;
    const json = (await res.json()) as { text?: string };
    const text = json.text?.trim();
    if (text) this.emit({ text, isFinal: true, startMs, endMs });
  }

  async stop(): Promise<void> {
    await Promise.allSettled([...this.inflight]);
  }
}

/* ------------------------------ Scripted (tests / demo replay) ------------------------------ */

/** Emits pre-written segments; used for the deterministic demo and tests. */
export class ScriptedStt extends BaseStt {
  async start(): Promise<void> {}
  push(): void {}
  async stop(): Promise<void> {}
  /** Emit a final segment. Pass `speaker` when there is no audio to attribute it from. */
  say(text: string, startMs: number, endMs: number, speaker?: TranscriptSegment['speaker']): void {
    this.emit({ text, isFinal: true, startMs, endMs, speaker });
  }
}
