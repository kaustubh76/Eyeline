import { CueEngine, type CueEngineOptions } from './engine.js';
import { pcmDurationMs, RoleTimeline } from './pcm.js';
import type { SttEngine } from './stt.js';
import type { SpeakerRole, TranscriptSegment } from './types.js';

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
}

/**
 * Glue: PCM frames (with G2 speaker roles) -> STT -> speaker attribution ->
 * CueEngine. Attribution runs on the audio clock (ms of audio received), the
 * same clock STT timestamps use.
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
    this.unsub = o.stt.onSegment((seg) => {
      const speaker = seg.speaker !== 'unknown' ? seg.speaker : this.timeline.majority(seg.startMs, seg.endMs);
      const attributed = { ...seg, speaker };
      if (attributed.isFinal && this.inHold(attributed)) {
        o.onDictation?.(attributed);
        return;
      }
      o.onTranscript?.(attributed);
      if (attributed.isFinal) {
        // keep ordering: one segment at a time through the engine
        this.chain = this.chain.then(() => this.engine.ingest(attributed)).catch(() => undefined);
      }
    });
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
  }
}
