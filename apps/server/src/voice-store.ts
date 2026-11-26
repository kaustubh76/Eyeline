import type { Voiceprint } from '@eyeline/conversation-kit';
import type { Store } from './store.js';

/**
 * The wearer's voiceprint as stored: numbers only, never audio. One file per
 * glasses device (.data/voice/<device>.json, readable by this user only),
 * written after the wearer agreed on the lens, deleted from the lens or with
 * /forget voice.
 */
export interface StoredVoiceprint {
  v: 1;
  /** Model id + precision the vectors came from: another model means re-teaching. */
  model: string;
  dim: number;
  /** When the wearer agreed (the tap on "teach"). */
  consentAt: string;
  createdAt: string;
  /** One 256-d vector per enrollment line, and their centroid. */
  lines: number[][];
  centroid: number[];
  speechMs: number;
  /** Each line against the centroid of the others. */
  loo: { mean: number; min: number };
  accept: number;
  reject: number;
}

const DIR = 'voice';
const fileOf = (deviceId: string) => `${DIR}/${deviceId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)}.json`;

export class VoicePrints {
  constructor(private readonly store: Store) {}

  /** The stored record for a device, if any (whatever model made it). */
  record(deviceId: string): StoredVoiceprint | null {
    const r = this.store.read<StoredVoiceprint | null>(fileOf(deviceId), null);
    return r && r.v === 1 && Array.isArray(r.centroid) && r.centroid.length === r.dim ? r : null;
  }

  /** The voiceprint to listen with, only if it was made by `modelId`. */
  print(deviceId: string, modelId: string): Voiceprint | null {
    const r = this.record(deviceId);
    if (!r || r.model !== modelId) return null;
    return { centroid: Float32Array.from(r.centroid), accept: r.accept, reject: r.reject };
  }

  save(deviceId: string, r: StoredVoiceprint): void {
    this.store.write(fileOf(deviceId), r, { mode: 0o600 });
  }

  /** Delete one device's voiceprint. True if there was one. */
  remove(deviceId: string): boolean {
    const had = this.record(deviceId) !== null;
    this.store.remove(fileOf(deviceId));
    return had;
  }

  /** Delete every voiceprint on this server. Returns how many there were. */
  removeAll(): number {
    const n = this.count();
    this.store.remove(DIR);
    return n;
  }

  count(): number {
    return this.store.list(DIR).filter((f) => f.endsWith('.json')).length;
  }
}
