import { CueEngine, type CueEngineOptions } from './engine.js';
import { pcmDurationMs, RoleTimeline } from './pcm.js';
import type { SttEngine } from './stt.js';
import type { SpeakerRole, TranscriptSegment } from './types.js';

export interface PipelineOptions extends Omit<CueEngineOptions, 'now'> {
  stt: SttEngine;
  /** Called for every segment (interim and final), after speaker attribution. */
  onTranscript?: (seg: TranscriptSegment) => void;
}

/**
 * Glue: PCM frames (with G2 speaker roles) -> STT -> speaker attribution ->
 * CueEngine. Time is the audio clock: ms of audio received this session.
 */
export class ConversationPipeline {
  readonly engine: CueEngine;
  private readonly timeline = new RoleTimeline();
  private clockMs = 0;
  private readonly unsub: () => void;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: PipelineOptions) {
    this.engine = new CueEngine({ ...o, now: () => this.clockMs });
    this.unsub = o.stt.onSegment((seg) => {
      const speaker = seg.speaker !== 'unknown' ? seg.speaker : this.timeline.majority(seg.startMs, seg.endMs);
      const attributed = { ...seg, speaker };
      o.onTranscript?.(attributed);
      if (attributed.isFinal) {
        // keep ordering: one segment at a time through the engine
        this.chain = this.chain.then(() => this.engine.ingest(attributed)).catch(() => undefined);
      }
    });
  }

  get nowMs(): number {
    return this.clockMs;
  }

  async start(): Promise<void> {
    await this.o.stt.start();
  }

  /** Push one PCM frame from the glasses. */
  push(pcm: Uint8Array, role: SpeakerRole): void {
    const dur = pcmDurationMs(pcm.byteLength);
    this.timeline.push(this.clockMs, dur, role);
    this.o.stt.push({ pcm, role, tMs: this.clockMs });
    this.clockMs += dur;
  }

  /** Advance the audio clock without audio (scripted replay). */
  advance(ms: number): void {
    this.clockMs += ms;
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
