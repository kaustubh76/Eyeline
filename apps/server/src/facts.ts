import { existsSync, readFileSync } from 'node:fs';
import {
  fmtChange,
  fmtPct,
  fmtPrice,
  windowFor,
  type ClaimCheck,
  type Detection,
  type FactProvider,
  type MarketProvider,
} from '@eyeline/conversation-kit';

export { windowFor };

type Claim = Extract<Detection, { kind: 'claim' }>;

export interface UnlockEvent {
  symbol: string;
  /** ISO date. */
  date: string;
  /** Optional size, e.g. "2.1% of supply". */
  size?: string;
}

export function loadUnlocks(path: string): { events: UnlockEvent[]; label: string } {
  if (!existsSync(path)) return { events: [], label: 'unlock list' };
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { label?: string; events: UnlockEvent[] };
  return { events: raw.events ?? [], label: raw.label ?? 'unlock list' };
}

/**
 * Checks claims against live market data and the user's own datasets.
 * It says NO only when it holds *real* data for the exact thing claimed:
 * testnet funding, the demo book and offline snapshots never produce a
 * verdict. Everything else is "unverified", never "false".
 */
export class FactChecker implements FactProvider {
  constructor(
    private readonly market: MarketProvider,
    private readonly unlocks: { events: UnlockEvent[]; label: string },
    private readonly now: () => Date = () => new Date(),
  ) {}

  async check(c: Claim): Promise<ClaimCheck> {
    switch (c.topic) {
      case 'funding':
        return this.funding(c);
      case 'change':
        return this.change(c);
      case 'price':
        return this.price(c);
      case 'unlock':
        return this.unlock(c);
      case 'tvl':
        return { verdict: 'unverified', detail: 'TVL not checked live' };
      case 'listing':
        return { verdict: 'unverified', detail: 'listing not verifiable' };
    }
  }

  private async funding(c: Claim): Promise<ClaimCheck> {
    const q = c.symbol ? await this.market.getQuote(c.symbol).catch(() => null) : null;
    if (q?.fundingPct === undefined || q.fundingSynthetic) return { verdict: 'unverified', detail: 'no live funding data' };
    const actual = q.fundingPct;
    const detail = `funding is ${fmtPct(actual, 3)}${q.fundingIntervalH ? `/${q.fundingIntervalH}h` : ''}`;
    if (Math.abs(actual) < 0.0005) return { verdict: 'unverified', detail: `${detail} (flat)`, source: q.fundingSource };
    return {
      verdict: Math.sign(actual) === (c.sign ?? 1) ? 'confirmed' : 'contradicted',
      detail,
      source: q.fundingSource,
    };
  }

  private async change(c: Claim): Promise<ClaimCheck> {
    const q = c.symbol ? await this.market.getQuote(c.symbol).catch(() => null) : null;
    if (q?.change24hPct === undefined || q.synthetic || c.value === undefined) return { verdict: 'unverified', detail: 'no live 24h data' };
    const claimed = (c.sign ?? 1) * c.value;
    const actual = q.change24hPct;
    const close = Math.abs(actual - claimed) <= Math.max(1.5, Math.abs(claimed) * 0.35);
    return { verdict: close ? 'confirmed' : 'contradicted', detail: `${c.symbol} is ${fmtChange(actual)} 24h`, source: q.source };
  }

  private async price(c: Claim): Promise<ClaimCheck> {
    const q = c.symbol ? await this.market.getQuote(c.symbol).catch(() => null) : null;
    if (!q || q.synthetic || c.value === undefined) return { verdict: 'unverified', detail: 'no live price' };
    const off = Math.abs(q.price - c.value) / q.price;
    return { verdict: off <= 0.02 ? 'confirmed' : 'contradicted', detail: `${c.symbol} is ${fmtPrice(q.price)}`, source: q.source };
  }

  private async unlock(c: Claim): Promise<ClaimCheck> {
    if (!c.symbol) return { verdict: 'unverified', detail: 'which token?' };
    const mine = this.unlocks.events.filter((e) => e.symbol === c.symbol);
    if (mine.length === 0) return { verdict: 'unverified', detail: `no ${c.symbol} unlock data` };
    const now = this.now();
    const [from, to] = windowFor(c.when, now);
    const inWindow = mine.find((e) => {
      const t = Date.parse(e.date);
      return t >= from && t <= to;
    });
    if (inWindow) {
      return { verdict: 'confirmed', detail: `unlock ${inWindow.date}${inWindow.size ? ` (${inWindow.size})` : ''}`, source: this.unlocks.label };
    }
    const next = mine.map((e) => Date.parse(e.date)).filter((t) => t >= now.getTime()).sort((a, b) => a - b)[0];
    const detail = next ? `next unlock ${new Date(next).toISOString().slice(0, 10)}` : 'no upcoming unlock';
    return { verdict: 'contradicted', detail, source: this.unlocks.label };
  }
}
