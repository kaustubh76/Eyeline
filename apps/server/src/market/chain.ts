import type { MarketProvider, Quote } from '@eyeline/conversation-kit';
import type { MarketSource, PartialQuote } from './sources.js';

interface Breaker {
  failures: number;
  openUntil: number;
  lastError?: string;
}

export interface SourceHealth {
  name: string;
  up: boolean;
  failures: number;
  lastError?: string;
}

/**
 * Asks real venues in order and merges the answer field by field, recording
 * where each field came from. A venue that fails (timeout, geo-block, DNS
 * sinkhole) is skipped for a growing back-off instead of stalling every card.
 * Synthetic fallbacks (testnet mark, offline snapshot) only fill in when no
 * real venue answers, and say so.
 */
export class MarketChain implements MarketProvider {
  private breakers = new Map<string, Breaker>();
  private cache = new Map<string, { at: number; q: Quote | null }>();

  constructor(
    private readonly sources: MarketSource[],
    private readonly fallbacks: MarketSource[] = [],
    private readonly o: { cacheMs?: number; now?: () => number; log?: (m: string) => void } = {},
  ) {}

  private now() {
    return this.o.now?.() ?? Date.now();
  }

  private healthy(s: MarketSource): boolean {
    const b = this.breakers.get(s.name);
    return !b || this.now() >= b.openUntil;
  }

  private fail(s: MarketSource, e: unknown): void {
    const b = this.breakers.get(s.name) ?? { failures: 0, openUntil: 0 };
    b.failures++;
    b.lastError = (e as Error)?.message ?? String(e);
    b.openUntil = this.now() + Math.min(600_000, 15_000 * 2 ** (b.failures - 1));
    this.breakers.set(s.name, b);
    if (b.failures === 1) this.o.log?.(`market: ${s.label} unavailable (${b.lastError}); using the next source`);
  }

  private ok(s: MarketSource): void {
    const b = this.breakers.get(s.name);
    if (b && b.failures > 0) this.o.log?.(`market: ${s.label} is back`);
    this.breakers.delete(s.name);
  }

  async getQuote(symbol: string): Promise<Quote | null> {
    const hit = this.cache.get(symbol);
    if (hit && this.now() - hit.at < (this.o.cacheMs ?? 3000)) return hit.q;
    const q = await this.resolve(symbol);
    this.cache.set(symbol, { at: this.now(), q });
    return q;
  }

  private async resolve(symbol: string): Promise<Quote | null> {
    let price: { s: MarketSource; q: PartialQuote } | null = null;
    let funding: { s: MarketSource; q: PartialQuote } | null = null;
    for (const s of this.sources) {
      if (price && funding) break;
      if (!this.healthy(s)) continue;
      try {
        const q = await s.quote(symbol);
        this.ok(s);
        if (!q) continue;
        if (!price && q.price !== undefined) price = { s, q };
        if (!funding && q.fundingPct !== undefined) funding = { s, q };
      } catch (e) {
        this.fail(s, e);
      }
    }
    if (!price) {
      for (const s of this.fallbacks) {
        const q = await s.quote(symbol).catch(() => null);
        if (q?.price !== undefined) {
          price = { s, q };
          if (!funding && q.fundingPct !== undefined) funding = { s, q };
          break;
        }
      }
    }
    if (!price) return null;
    return {
      symbol,
      price: price.q.price!,
      change24hPct: price.q.change24hPct,
      source: price.s.label,
      synthetic: price.s.synthetic,
      fundingPct: funding?.q.fundingPct,
      fundingIntervalH: funding?.q.fundingIntervalH,
      fundingSource: funding?.s.label,
      fundingSynthetic: funding ? funding.s.synthetic : undefined,
    };
  }

  /** Touch every source once so dead ones are skipped before the first card. */
  async warm(symbols: string[] = ['BTC', 'ETH', 'SOL']): Promise<void> {
    await Promise.all(symbols.map((s) => this.getQuote(s).catch(() => null)));
  }

  health(): SourceHealth[] {
    return [...this.sources, ...this.fallbacks].map((s) => {
      const b = this.breakers.get(s.name);
      return { name: s.label, up: this.healthy(s), failures: b?.failures ?? 0, lastError: b?.lastError };
    });
  }
}
