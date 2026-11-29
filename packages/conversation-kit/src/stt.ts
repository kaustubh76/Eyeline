import { concatPcm, pcmDurationMs, pcmToWav, Vad } from './pcm.js';
import type { PcmFrame, TranscriptSegment } from './types.js';

export type SegmentListener = (seg: TranscriptSegment) => void;

/**
 * Where to cut an utterance (audio-clock ms) before it is transcribed: the
 * points where the voice changes, so a quick turn change becomes two sentences.
 */
export type Splitter = (startMs: number, endMs: number) => Promise<number[]>;

/**
 * Speech-to-text engine. Engines report times on the *audio clock* (ms of
 * audio pushed since start), the same clock the RoleTimeline uses, so speaker
 * attribution lines up exactly. Interim segments (`isFinal: false`) are for
 * display; one final segment is emitted per utterance.
 */
export interface SttEngine {
  start(): Promise<void>;
  push(frame: PcmFrame): void;
  /** End the current utterance now (push-to-talk released). */
  flush?(): void;
  stop(): Promise<void>;
  onSegment(l: SegmentListener): () => void;
  /** Engines that transcribe whole utterances can cut them at voice changes first. */
  setSplitter?(split: Splitter | null): void;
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

/** The subset of the WebSocket API we use (browser WebSocket, Node 22+ global, or the `ws` package). */
export interface WsLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}
export type WsCtor = new (url: string, protocols?: string | string[]) => WsLike;

export interface DeepgramOptions {
  apiKey: string;
  model?: string;
  language?: string;
  /** Extra keywords to boost (coin names, people you are meeting). */
  keyterms?: string[];
  /** Injected for tests / Node 20 (`ws`). Defaults to the global WebSocket. */
  WebSocketImpl?: WsCtor;
  /** Seconds of not-yet-transcribed audio kept for replay after a reconnect. */
  replaySeconds?: number;
  /** Silence (ms) that ends an utterance. Too short splits a spoken command at a natural pause. */
  endpointingMs?: number;
  /** How long stop() waits for Deepgram's last results after CloseStream. */
  closeTimeoutMs?: number;
  /** A connect that hasn't opened by then fails (default 8 s): a dead network falls back instead of hanging on TCP. */
  connectTimeoutMs?: number;
  onStatus?: (status: 'open' | 'reconnecting' | 'closed', detail?: string) => void;
}

/** Turn a handshake failure ("Unexpected server response: 401") into a reason a person can act on. */
export function deepgramFailure(detail?: string): string {
  const code = Number(/\b([45]\d\d)\b/.exec(detail ?? '')?.[1]);
  if (code === 401) return 'Deepgram rejected the API key (401)';
  if (code === 402) return 'Deepgram: out of credits (402)';
  if (code === 403) return 'Deepgram: key lacks permission (403)';
  if (code === 429) return 'Deepgram: rate limited (429)';
  return `Deepgram connection failed${code ? ` (${code})` : detail ? `: ${detail}` : ''}`;
}

const errorText = (ev: unknown): string | undefined => {
  const e = ev as { message?: unknown; error?: { message?: unknown } } | null;
  const m = e?.message ?? e?.error?.message;
  return typeof m === 'string' && m ? m : undefined;
};

interface DeepgramResult {
  type?: string;
  is_final?: boolean;
  speech_final?: boolean;
  from_finalize?: boolean;
  start?: number;
  duration?: number;
  channel?: { alternatives?: { transcript?: string }[] };
}

const OPEN = 1;
/**
 * Default end-of-utterance silence. Measured live (nova-3, mid-conversation,
 * "I'll trim [600 ms pause] half my SOL"): 300 ms split the command 3/3 times,
 * 500 ms kept it whole 3/3 for ~250 ms more latency (final ~1 s after speech).
 */
export const DEFAULT_ENDPOINTING_MS = 500;

/**
 * Streaming STT over Deepgram's live WebSocket API.
 *  - `is_final` fragments are joined into one utterance, emitted at
 *    `speech_final` / `UtteranceEnd` / Finalize / close;
 *  - if the socket drops mid-conversation it reconnects with backoff and
 *    replays the audio that had not been finalized yet, shifting Deepgram's
 *    per-connection timestamps back onto the session's audio clock.
 */
export class DeepgramStt extends BaseStt {
  private ws: WsLike | null = null;
  private started = false;
  private audioMs = 0;
  /** Audio-clock ms where the current connection's first byte sits. */
  private connOffsetMs = 0;
  /** Audio-clock ms up to which results are final. */
  private finalizedUntil = 0;
  private ring: PcmFrame[] = [];
  private pending: { text: string; startMs: number; endMs: number } | null = null;
  private keepAlive: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  /** Set while stop() waits for Deepgram to finish (its Metadata message or its close). */
  private closing: (() => void) | null = null;

  constructor(private readonly o: DeepgramOptions) {
    super();
  }

  private url(): string {
    const params = new URLSearchParams({
      model: this.o.model ?? 'nova-3',
      language: this.o.language ?? 'en',
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
      smart_format: 'true',
      punctuate: 'true',
      endpointing: String(this.o.endpointingMs ?? DEFAULT_ENDPOINTING_MS),
      utterance_end_ms: '1000',
    });
    for (const k of this.o.keyterms ?? []) params.append('keyterm', k);
    return `wss://api.deepgram.com/v1/listen?${params}`;
  }

  async start(): Promise<void> {
    this.started = true;
    await this.connect(true);
    this.keepAlive = setInterval(() => {
      if (this.ws?.readyState === OPEN) this.ws.send(JSON.stringify({ type: 'KeepAlive' }));
    }, 8000);
  }

  private connect(initial: boolean): Promise<void> {
    const WS = this.o.WebSocketImpl ?? (globalThis as unknown as { WebSocket?: WsCtor }).WebSocket;
    if (!WS) return Promise.reject(new Error('No WebSocket implementation: pass WebSocketImpl (e.g. the ws package).'));
    const ws = new WS(this.url(), ['token', this.o.apiKey]);
    ws.binaryType = 'arraybuffer';
    return new Promise<void>((resolve, reject) => {
      let opened = false;
      let failure: string | undefined;
      const timer = setTimeout(() => {
        if (opened) return;
        failure = `no answer in ${Math.round((this.o.connectTimeoutMs ?? 8000) / 1000)} s`;
        if (initial) reject(new Error(deepgramFailure(failure)));
        try {
          ws.close();
        } catch {
          /* closing a socket that never opened */
        }
      }, this.o.connectTimeoutMs ?? 8000);
      ws.onopen = () => {
        clearTimeout(timer);
        opened = true;
        this.ws = ws;
        this.attempt = 0;
        // Replay audio that never got a final result, then continue live.
        const replay = this.ring.filter((f) => f.tMs + pcmDurationMs(f.pcm.byteLength) > this.finalizedUntil);
        this.connOffsetMs = replay[0]?.tMs ?? this.audioMs;
        for (const f of replay) ws.send(f.pcm);
        this.o.onStatus?.('open');
        resolve();
      };
      ws.onerror = (ev) => {
        failure = errorText(ev) ?? failure;
        if (initial && !opened) reject(new Error(deepgramFailure(failure)));
      };
      ws.onclose = (ev) => {
        clearTimeout(timer);
        if (this.ws === ws) this.ws = null;
        this.closing?.();
        this.emitPending();
        if (!opened && initial) {
          reject(new Error(failure ? deepgramFailure(failure) : `Deepgram closed during connect (${ev?.code ?? '?'})`));
          return;
        }
        if (this.started) this.scheduleReconnect(ev?.reason);
        else this.o.onStatus?.('closed');
      };
      ws.onmessage = (ev) => this.onMessage(typeof ev.data === 'string' ? ev.data : '');
    });
  }

  private scheduleReconnect(reason?: string): void {
    if (this.retryTimer || !this.started) return;
    const delay = Math.min(5000, 400 * 2 ** this.attempt++);
    this.o.onStatus?.('reconnecting', reason);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.started) return;
      this.connect(false).catch(() => this.scheduleReconnect('retry failed'));
    }, delay);
  }

  private onMessage(raw: string): void {
    if (!raw) return;
    let msg: DeepgramResult;
    try {
      msg = JSON.parse(raw) as DeepgramResult;
    } catch {
      return;
    }
    if (msg.type === 'UtteranceEnd') {
      this.emitPending();
      return;
    }
    if (msg.type === 'Metadata') {
      // Deepgram's last message after CloseStream: every result has been delivered.
      this.closing?.();
      return;
    }
    if (msg.type !== 'Results') return;
    const text = msg.channel?.alternatives?.[0]?.transcript?.trim() ?? '';
    const startMs = this.connOffsetMs + (msg.start ?? 0) * 1000;
    const endMs = startMs + (msg.duration ?? 0) * 1000;
    if (!msg.is_final) {
      if (text) {
        const joined = this.pending ? `${this.pending.text} ${text}` : text;
        this.emit({ text: joined, isFinal: false, startMs: this.pending?.startMs ?? startMs, endMs });
      }
      return;
    }
    this.finalizedUntil = Math.max(this.finalizedUntil, endMs);
    if (text) {
      this.pending = this.pending
        ? { text: `${this.pending.text} ${text}`, startMs: this.pending.startMs, endMs }
        : { text, startMs, endMs };
    }
    if (msg.speech_final || msg.from_finalize) this.emitPending();
  }

  private emitPending(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const p = this.pending;
    this.pending = null;
    if (p && p.text) this.emit({ text: p.text, isFinal: true, startMs: p.startMs, endMs: p.endMs });
  }

  push(frame: PcmFrame): void {
    this.audioMs = frame.tMs + pcmDurationMs(frame.pcm.byteLength);
    this.ring.push(frame);
    const keep = (this.o.replaySeconds ?? 10) * 1000;
    while (this.ring.length > 0 && this.ring[0]!.tMs < this.audioMs - keep) this.ring.shift();
    if (this.ws?.readyState === OPEN) this.ws.send(frame.pcm);
  }

  flush(): void {
    if (this.ws?.readyState === OPEN) this.ws.send(JSON.stringify({ type: 'Finalize' }));
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.emitPending(), 900);
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.keepAlive) clearInterval(this.keepAlive);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.keepAlive = null;
    this.retryTimer = null;
    const ws = this.ws;
    if (ws && ws.readyState === OPEN) {
      // Deepgram transcribes what it still holds, sends the last results, then Metadata, then closes.
      // Wait for that (not a fixed delay) so the final sentence of a conversation is never cut off.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = new Promise<void>((r) => {
        this.closing = r;
        timer = setTimeout(r, this.o.closeTimeoutMs ?? 3000);
      });
      ws.send(JSON.stringify({ type: 'CloseStream' }));
      await done;
      clearTimeout(timer);
      this.closing = null;
      if (ws.readyState === OPEN) ws.close();
    }
    this.ws = null;
    this.emitPending();
  }
}

/* ------------------------------ Chunked (VAD + any transcriber) ------------------------------ */

/** Turns one utterance of 16 kHz s16le PCM into text (OpenAI, local Whisper, ...). */
export type Transcriber = (pcm: Uint8Array, info: { startMs: number; endMs: number }) => Promise<string | null>;

export interface OpenAiTranscriberOptions {
  apiKey: string;
  /** OpenAI-compatible /audio/transcriptions endpoint. */
  endpoint?: string;
  model?: string;
  /** Hint words for the model (coin names). */
  prompt?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function openAiTranscriber(o: OpenAiTranscriberOptions): Transcriber {
  return async (pcm) => {
    const form = new FormData();
    const wav = pcmToWav(pcm);
    form.append('file', new Blob([wav.slice().buffer as ArrayBuffer], { type: 'audio/wav' }), 'utterance.wav');
    form.append('model', o.model ?? 'gpt-4o-mini-transcribe');
    if (o.prompt) form.append('prompt', o.prompt);
    const f = o.fetchImpl ?? fetch;
    const res = await f(o.endpoint ?? 'https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${o.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { text?: string };
    return json.text?.trim() || null;
  };
}

export interface ChunkedSttOptions extends Partial<OpenAiTranscriberOptions> {
  /** How each utterance becomes text. Defaults to the OpenAI transcriber when `apiKey` is set. */
  transcribe?: Transcriber;
  /** Cut long monologues into pieces of at most this length. */
  maxUtteranceMs?: number;
  vad?: Vad;
}

/**
 * Utterance-chunked STT: the VAD cuts each utterance, then one transcription
 * per utterance. Transcriptions run one at a time, so segments are emitted in
 * the order they were spoken and a CPU-bound local model is never contended.
 */
export class ChunkedStt extends BaseStt {
  private vad: Vad;
  private splitter: Splitter | null = null;
  private buf: Uint8Array[] = [];
  private startMs = 0;
  private clockMs = 0;
  private chain: Promise<void> = Promise.resolve();
  private readonly transcribe: Transcriber;

  constructor(private readonly o: ChunkedSttOptions) {
    super();
    this.vad = o.vad ?? new Vad();
    if (o.transcribe) this.transcribe = o.transcribe;
    else if (o.apiKey) this.transcribe = openAiTranscriber(o as OpenAiTranscriberOptions);
    else throw new Error('ChunkedStt needs a transcriber or an OpenAI apiKey');
  }

  async start(): Promise<void> {}

  setSplitter(split: Splitter | null): void {
    this.splitter = split;
  }

  /** Speech in the current utterance (ms), without the silence tail the VAD waits through. */
  private voicedMs = 0;

  push(frame: PcmFrame): void {
    const dur = pcmDurationMs(frame.pcm.byteLength);
    const edge = this.vad.push(frame.pcm);
    if (edge === 'start') {
      this.buf = [];
      this.startMs = this.clockMs;
      this.voicedMs = 0;
    }
    if (this.vad.isSpeaking || edge === 'end') {
      this.buf.push(frame.pcm);
      if (this.vad.lastFrameLoud) this.voicedMs += dur;
    }
    this.clockMs = frame.tMs + dur;
    if (edge === 'end' || (this.vad.isSpeaking && this.clockMs - this.startMs > (this.o.maxUtteranceMs ?? 15_000))) this.cut();
  }

  /** Close the current utterance now (push-to-talk released). */
  flush(): void {
    if (this.buf.length > 0) {
      this.vad.reset();
      this.cut();
    }
  }

  private cut(): void {
    const audio = concatPcm(this.buf);
    const startMs = this.startMs;
    const endMs = this.clockMs;
    const voiced = this.voicedMs;
    this.buf = [];
    this.startMs = this.clockMs;
    this.voicedMs = 0;
    // Under 200 ms of speech is noise: the 600 ms silence tail doesn't count (it made a click a paid call).
    if (audio.byteLength < 6400 || voiced < 200) return;
    const split = this.splitter;
    this.chain = this.chain
      .then(async () => {
        // one sentence per voice: cut where the speaker changed, then transcribe each part
        const cuts = split ? await split(startMs, endMs).catch(() => [] as number[]) : [];
        for (const part of slicePcm(audio, startMs, endMs, cuts)) {
          if (part.pcm.byteLength < 6400) continue;
          const text = await this.transcribe(part.pcm, { startMs: part.startMs, endMs: part.endMs });
          if (text) this.emit({ text, isFinal: true, startMs: part.startMs, endMs: part.endMs });
        }
      })
      .catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.flush();
    await this.chain;
  }
}

/**
 * Cut 16 kHz s16le audio that starts at `startMs` on the audio clock at the
 * given times; each part keeps its own times.
 */
export function slicePcm(pcm: Uint8Array, startMs: number, endMs: number, cuts: number[]): { pcm: Uint8Array; startMs: number; endMs: number }[] {
  const at = (t: number) => Math.min(pcm.byteLength, Math.max(0, Math.round(((t - startMs) * 32) / 2) * 2)); // 32 bytes per ms
  const points = [...new Set(cuts)].filter((c) => c > startMs && c < endMs).sort((a, b) => a - b);
  const out: { pcm: Uint8Array; startMs: number; endMs: number }[] = [];
  let from = startMs;
  for (const to of [...points, endMs]) {
    out.push({ pcm: pcm.subarray(at(from), to === endMs ? pcm.byteLength : at(to)), startMs: from, endMs: to });
    from = to;
  }
  return out;
}

/* ------------------------------ Scripted (tests / demo replay) ------------------------------ */

/* ------------------------------ Fallback (first engine that starts wins) ------------------------------ */

export interface FallbackSttOptions {
  primary: SttEngine;
  /** Built only if the primary fails to start (e.g. local Whisper when Deepgram is unreachable). */
  fallback: () => SttEngine | Promise<SttEngine>;
  onFallback?: (reason: string) => void;
}

/**
 * Starts the primary engine; if that throws (rejected key, no credits, no
 * network), starts the fallback instead, so a conversation still begins.
 * Audio pushed before start() settles is replayed into whichever engine wins.
 */
export class FallbackStt implements SttEngine {
  private active: SttEngine;
  private readonly listeners = new Set<SegmentListener>();
  private detach: () => void;
  private early: PcmFrame[] | null = [];
  private splitter: Splitter | null = null;
  /** Why the primary was abandoned, or null while it is in use. */
  reason: string | null = null;

  constructor(private readonly o: FallbackSttOptions) {
    this.active = o.primary;
    this.detach = this.forward(o.primary);
  }

  private forward(e: SttEngine): () => void {
    return e.onSegment((seg) => {
      for (const l of this.listeners) l(seg);
    });
  }

  onSegment(l: SegmentListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  async start(): Promise<void> {
    try {
      await this.o.primary.start();
    } catch (e) {
      this.reason = (e as Error).message;
      this.detach();
      await this.o.primary.stop().catch(() => undefined);
      const next = await this.o.fallback();
      next.setSplitter?.(this.splitter);
      this.detach = this.forward(next);
      this.active = next;
      this.o.onFallback?.(this.reason);
      await next.start();
      for (const f of this.early ?? []) next.push(f);
    } finally {
      this.early = null;
    }
  }

  push(frame: PcmFrame): void {
    this.early?.push(frame);
    this.active.push(frame);
  }

  flush(): void {
    this.active.flush?.();
  }

  setSplitter(split: Splitter | null): void {
    this.splitter = split;
    this.active.setSplitter?.(split);
  }

  async stop(): Promise<void> {
    await this.active.stop();
    this.detach();
  }
}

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
