import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Store } from './store.js';

interface DeviceRecord {
  deviceId: string;
  tokenHash: string;
  pairedAt: string;
  lastSeen: string;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export type PairResult = { ok: true; token: string; deviceId: string } | { ok: false; reason: 'locked' | 'bad_code' | 'bad_token' };

/**
 * Pairing: a 6-digit code once per device (shown in the server console),
 * then a long-lived device token stored hashed in .data/devices.json.
 * Five wrong codes from one address lock it out for ten minutes.
 */
export class Pairing {
  readonly code: string;
  private devices: DeviceRecord[];
  private failures = new Map<string, { count: number; first: number; lockedUntil: number }>();

  constructor(
    private readonly store: Store,
    fixedCode?: string,
    private readonly now: () => number = Date.now,
    private readonly limits = { attempts: 5, windowMs: 10 * 60_000, lockMs: 10 * 60_000 },
  ) {
    this.code = fixedCode ?? String(randomInt(100_000, 1_000_000));
    this.devices = store.read<DeviceRecord[]>('devices.json', []);
  }

  isLocked(ip: string): boolean {
    const f = this.failures.get(ip);
    return Boolean(f && this.now() < f.lockedUntil);
  }

  private fail(ip: string): void {
    const now = this.now();
    const f = this.failures.get(ip);
    if (!f || now - f.first > this.limits.windowMs) {
      this.failures.set(ip, { count: 1, first: now, lockedUntil: 0 });
      return;
    }
    f.count++;
    if (f.count >= this.limits.attempts) f.lockedUntil = now + this.limits.lockMs;
  }

  pair(ip: string, deviceId: string, creds: { code?: string; token?: string }): PairResult {
    if (this.isLocked(ip)) return { ok: false, reason: 'locked' };
    const id = deviceId.slice(0, 64);
    if (creds.token) {
      const rec = this.devices.find((d) => d.deviceId === id);
      if (rec && safeEqual(rec.tokenHash, sha256(creds.token))) {
        rec.lastSeen = new Date(this.now()).toISOString();
        this.save();
        return { ok: true, token: creds.token, deviceId: id };
      }
      if (!creds.code) {
        this.fail(ip);
        return { ok: false, reason: 'bad_token' };
      }
    }
    if (creds.code && safeEqual(creds.code.trim(), this.code)) {
      this.failures.delete(ip);
      const token = randomBytes(24).toString('base64url');
      const iso = new Date(this.now()).toISOString();
      this.devices = [...this.devices.filter((d) => d.deviceId !== id), { deviceId: id, tokenHash: sha256(token), pairedAt: iso, lastSeen: iso }];
      this.save();
      return { ok: true, token, deviceId: id };
    }
    this.fail(ip);
    return { ok: false, reason: 'bad_code' };
  }

  forget(deviceId: string): void {
    this.devices = this.devices.filter((d) => d.deviceId !== deviceId);
    this.save();
  }

  private save(): void {
    this.store.write('devices.json', this.devices);
  }
}
