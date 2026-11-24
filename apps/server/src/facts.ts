import { readFileSync, existsSync } from 'node:fs';
import { fmtPct, fmtPrice, type ClaimCheck, type Detection, type FactProvider, type MarketProvider } from '@eyeline/conversation-kit';

type Claim = Extract<Detection, { kind: 'claim' }>;

export interface UnlockEvent {
  symbol: string;
  /** ISO date. */
  date: string;
  /** Optional size, e.g. "2.1% of supply". */
  size?: string;
}

const DAY = 86_400_000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Translate a spoken time hint into a [from, to] window relative to `now`. */
export function windowFor(when: string | undefined, now: Date): [number, number] {
  const t = now.getTime();
  const w = (when ?? '').toLowerCase();
  if (!w) return [t, t + 30 * DAY];
  if (w.includes('today') || w.includes('tonight') || w.includes('eod') || w.includes('end of day')) return [t, t + DAY];
  if (w.includes('tomorrow')) return [t + 0.5 * DAY, t + 2 * DAY];
  if (w.includes('next week')) return [t + 4 * DAY, t + 15 * DAY];
  if (w.includes('this week') || w.includes('eow') || w.includes('end of week')) return [t, t + 8 * DAY];
  if (w.includes('next month')) return [t + 25 * DAY, t + 65 * DAY];
  if (w.includes('this month') || w.includes('end of month')) return [t, t + 31 * DAY];
  const inN = /in (\d+) (day|week)/.exec(w);
  if (inN) {
    const n = Number(inN[1]) * (inN[2] === 'week' ? 7 : 1);
    return [t + (n - 1.5) * DAY, t + (n + 1.5) * DAY];
  }
  const wd = WEEKDAYS.findIndex((d) => w.includes(d));
  if (wd >= 0) {
    const diff = (wd - now.getDay() + 7) % 7 || 7;
    return [t + (diff - 1) * DAY, t + (diff + 1) * DAY];
  }
  return [t, t + 30 * DAY];
}

export function loadUnlocks(path: string): { events: UnlockEvent[]; label: string } {
  if (!existsSync(path)) return { events: [], label: 'unlock list' };
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { label?: string; events: UnlockEvent[] };
  return { events: raw.events ?? [], label: raw.label ?? 'unlock list' };
}

/**
 * Checks claims against live market data and the user's own datasets.
 * It only ever says "NO" when it has data for the thing being claimed;
 * everything else is "unverified", never "false".
 */
export class FactChecker implements FactProvider {
  constructor(
    private readonly market: MarketProvider,
    private readonly unlocks: { events: UnlockEvent[]; label: string },
    private readonly now: () => Date = () => new Date(),
    private readonly venueLabel = 'binance',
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
    const q = c.symbol ? await this.market.getQuote(c.symbol) : null;
    if (q?.fundingPct === undefined) return { verdict: 'unverified', detail: 'no funding data' };
    const actual = q.fundingPct;
    const detail = `funding is ${fmtPct(actual, 3)}`;
    const claimedSign = c.sign ?? 1;
    if (Math.abs(actual) < 0.0005) return { verdict: 'unverified', detail: `${detail} (flat)`, source: this.venueLabel };
    return {
      verdict: Math.sign(actual) === claimedSign ? 'confirmed' : 'contradicted',
      detail,
      source: this.venueLabel,
    };
  }

  private async change(c: Claim): Promise<ClaimCheck> {
    const q = c.symbol ? await this.market.getQuote(c.symbol) : null;
    if (q?.change24hPct === undefined || c.value === undefined) return { verdict: 'unverified', detail: 'no 24h data' };
    const claimed = (c.sign ?? 1) * c.value;
    const actual = q.change24hPct;
    const detail = `${c.symbol} is ${fmtPct(actual)} 24h`;
    const close = Math.abs(actual - claimed) <= Math.max(1.5, Math.abs(claimed) * 0.35);
    return { verdict: close ? 'confirmed' : 'contradicted', detail, source: this.venueLabel };
  }

  private async price(c: Claim): Promise<ClaimCheck> {
    const q = c.symbol ? await this.market.getQuote(c.symbol) : null;
    if (!q || c.value === undefined) return { verdict: 'unverified', detail: 'no price data' };
    const off = Math.abs(q.price - c.value) / q.price;
    const detail = `${c.symbol} is ${fmtPrice(q.price)}`;
    return { verdict: off <= 0.02 ? 'confirmed' : 'contradicted', detail, source: this.venueLabel };
  }

  private async unlock(c: Claim): Promise<ClaimCheck> {
    if (!c.symbol) return { verdict: 'unverified', detail: 'which token?' };
    const mine = this.unlocks.events.filter((e) => e.symbol === c.symbol);
    if (mine.length === 0) return { verdict: 'unverified', detail: `no ${c.symbol} unlock data`, source: this.unlocks.label };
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
