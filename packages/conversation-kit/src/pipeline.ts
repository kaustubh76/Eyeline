import { CueEngine, type CueEngineOptions } from './engine.js';
import { pcmDurationMs, RoleTimeline } from './pcm.js';
import type { SttEngine } from './stt.js';
import type { SpeakerRole, TranscriptSegment } from './types.js';
import { VOICE, type VoiceTrack } from './voice.js';

export interface PipelineOptions extends Omit<CueEngineOptions, 'now'> {
  stt: SttEngine;
  /**
   * Engine clock. 'wall' (default): ms since start(), so cards rotate and
   * expire even when audio stalls. 'manual': moved only by advance(), for
   * scripted replays and tests.
   */
  clock?: 'wall' | 'manual';
  /** Called for every segment (interim and final), after speaker attribution. */
  onTranscript?: (seg: TranscriptSegment) => void;
  /** Final segments spoken while the wearer holds to dictate go here, not to the cue engine. */
  onDictation?: (seg: TranscriptSegment) => void;
  /** Voice separation against the wearer's voiceprint (absent: G2 role, then grammar). */
  voice?: VoiceTrack | null;
}

/**
 * Glue: PCM frames (with G2 speaker roles) -> STT -> speaker attribution ->
 * CueEngine. Attribution runs on the audio clock (ms of audio received), the
 * same clock STT timestamps use. With a voiceprint, the voice track scores the
 * same audio while it is spoken, and each final sentence takes its verdict.
 */
export class ConversationPipeline {
  readonly engine: CueEngine;
  private readonly timeline = new RoleTimeline();
  private audioMs = 0;
  private manualMs = 0;
  private startedAt = Date.now();
  private holds: { start: number; end?: number }[] = [];
  private readonly unsub: () => void;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: PipelineOptions) {
    this.engine = new CueEngine({ ...o, now: () => this.nowMs });
    // An engine that transcribes whole utterances cuts them where the voice changes,
    // so a quick turn change gives one sentence per voice (bounded wait, never blocks).
    const track = o.voice;
    if (track) {
      o.stt.setSplitter?.((startMs, endMs) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([track.splitPoints(startMs, endMs), new Promise<number[]>((r) => (timer = setTimeout(() => r([]), VOICE.settleMs + 200)))]).finally(() => clearTimeout(timer));
      });
    }
    this.unsub = o.stt.onSegment((seg) => {
      // the G2 role over the sentence, read now: the timeline only keeps recent audio
      const g2 = seg.speaker !== 'unknown' ? seg.speaker : this.timeline.majority(seg.startMs, seg.endMs);
      if (!seg.isFinal) {
        o.onTranscript?.({ ...seg, speaker: g2 });
        return;
      }
      // the voice verdict is awaited while earlier sentences are still in the engine
      const attributed = this.attribute(seg, g2);
      // keep ordering: one segment at a time through the engine
      this.chain = this.chain
        .then(async () => {
          const s = await attributed;
          if (this.inHold(s)) {
            o.onDictation?.(s);
            return;
          }
          o.onTranscript?.(s);
          await this.engine.ingest(s);
        })
        .catch(() => undefined);
    });
  }

  /**
   * Who said it. A scripted speaker stands. Otherwise a clear voice verdict
   * labels the sentence; trade cards stay gated on the old evidence (G2 role,
   * else grammar) unless the voice is clearly someone else's - voice can veto
   * a trade, never add one. A missing, failing or slow voice track changes nothing.
   */
  private async attribute(seg: TranscriptSegment, g2: SpeakerRole): Promise<TranscriptSegment> {
    if (seg.speaker !== 'unknown') return { ...seg, attribution: { by: 'script', gate: seg.speaker } };
    const fallback: TranscriptSegment = { ...seg, speaker: g2, attribution: { by: g2 === 'unknown' ? 'grammar' : 'g2', gate: g2 } };
    const track = this.o.voice;
    if (!track) return fallback;
    try {
      // the track has its own timeout; this one guards against a track that never answers
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([track.settle(seg.startMs, seg.endMs, VOICE.settleMs), new Promise<void>((r) => (timer = setTimeout(r, VOICE.settleMs + 200)))]);
      clearTimeout(timer);
      const v = track.query(seg.startMs, seg.endMs);
      if (v.verdict === 'self' || v.verdict === 'other') {
        return { ...seg, speaker: v.verdict, attribution: { by: 'voice', gate: v.verdict === 'other' ? 'other' : g2, sim: v.sim, voice: v.verdict } };
      }
      return { ...fallback, attribution: { ...fallback.attribution!, sim: v.sim, voice: v.verdict } };
    } catch {
      return fallback;
    }
  }

  /** Engine time in ms since the session started. */
  get nowMs(): number {
    return this.o.clock === 'manual' ? this.manualMs : Date.now() - this.startedAt;
  }

  /** Audio received so far, in ms. */
  get audioClockMs(): number {
    return this.audioMs;
  }

  async start(): Promise<void> {
    this.startedAt = Date.now();
    await this.o.stt.start();
  }

  /** Push one PCM frame from the glasses. */
  push(pcm: Uint8Array, role: SpeakerRole): void {
    const dur = pcmDurationMs(pcm.byteLength);
    this.timeline.push(this.audioMs, dur, role);
    this.o.voice?.push(pcm, this.audioMs);
    this.o.stt.push({ pcm, role, tMs: this.audioMs });
    this.audioMs += dur;
  }

  /** Advance the manual clock (scripted replay). */
  advance(ms: number): void {
    this.manualMs += ms;
  }

  /** The wearer started holding to dictate: speech from now on is a reply, not conversation. */
  beginHold(): void {
    this.holds.push({ start: this.audioMs });
    if (this.holds.length > 20) this.holds.shift();
  }

  /** Hold released: close the window and make the STT finish the utterance now. */
  endHold(): void {
    const h = this.holds[this.holds.length - 1];
    if (h && h.end === undefined) h.end = this.audioMs;
    this.o.stt.flush?.();
  }

  private inHold(seg: TranscriptSegment): boolean {
    return this.holds.some((h) => {
      const end = h.end ?? Infinity;
      const overlap = Math.min(seg.endMs, end) - Math.max(seg.startMs, h.start);
      return overlap > 0 && overlap >= 0.5 * Math.max(1, seg.endMs - seg.startMs);
    });
  }

  /** Wait until all queued segments have been processed. */
  async drain(): Promise<void> {
    await this.chain;
  }

  async stop(): Promise<void> {
    await this.o.stt.stop();
    await this.drain();
    this.unsub();
    this.o.stt.setSplitter?.(null);
    this.o.voice?.clear(); // voices other than the wearer's are never kept past the conversation
  }
}
