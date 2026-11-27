import { fetchJson } from '../../http.js';
import type { Level } from '../types.js';

export interface FeedOptions {
  base?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** "1000PEPE" -> { coin: "PEPE", mult: 1000 }; "1INCH" stays itself. */
export function splitMultiplier(name: string): { coin: string; mult: number } {
  const m = /^(1000000|100000|10000|1000|100)([A-Z][A-Z0-9]*)$/.exec(name);
  return m ? { coin: m[2]!, mult: Number(m[1]) } : { coin: name, mult: 1 };
}

/** Venue levels (market units) -> per-coin levels. */
export function perCoin(levels: [number | string, number | string][] | undefined, mult: number): Level[] {
  const out: Level[] = [];
  for (const l of levels ?? []) {
    const px = num(l[0]);
    const sz = num(l[1]);
    if (px !== undefined && sz !== undefined && px > 0 && sz > 0) out.push([px / mult, sz * mult]);
  }
  return out;
}

/** Number of decimals in a step like "0.001" or 0.1. */
export function decimals(step: number): number {
  const s = step.toString();
  if (s.includes('e-')) return Number(s.split('e-')[1]);
  return s.includes('.') ? s.split('.')[1]!.length : 0;
}

export function getJson<T>(url: string, o: FeedOptions, timeoutMs = 4000): Promise<T> {
  return fetchJson<T>(url, { timeoutMs: o.timeoutMs ?? timeoutMs, fetchImpl: o.fetchImpl });
}

export function postJson<T>(url: string, body: unknown, o: FeedOptions, timeoutMs = 4000): Promise<T> {
  return fetchJson<T>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: o.timeoutMs ?? timeoutMs,
    fetchImpl: o.fetchImpl,
  });
}

/** A value cached for `ttlMs`, with concurrent callers sharing one request. */
export class Cached<T> {
  private at = 0;
  private value: T | undefined;
  private inflight: Promise<T> | null = null;
  constructor(
    private readonly ttlMs: number,
    private readonly load: () => Promise<T>,
    private readonly now: () => number = Date.now,
  ) {}

  get(): Promise<T> {
    if (this.value !== undefined && this.now() - this.at < this.ttlMs) return Promise.resolve(this.value);
    if (!this.inflight) {
      this.inflight = this.load()
        .then((v) => {
          this.value = v;
          this.at = this.now();
          return v;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }
}

/** Top of the next whole hour, ms. */
export const nextHour = (now: number) => Math.floor(now / 3_600_000) * 3_600_000 + 3_600_000;
