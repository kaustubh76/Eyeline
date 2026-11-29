/**
 * SAFE-04, the pre-trade rule check. Every decision on the lens shows its
 * verdict ("within rules" / "BLOCKED: <max size | daily loss | symbol>"), a
 * blocked choice has no tap, and the server checks again at execution, so the
 * line on the card can never be stale.
 *
 * - ALLOWED_SYMBOLS: comma list; empty = every coin.
 * - MAX_NOTIONAL_USD: the most one open may be.
 * - DAILY_LOSS_LIMIT_USD: opens are blocked once today's PnL is down this much
 *   (realised from EYELINE's own trims and closes today, plus the open
 *   positions' unrealised PnL). 0 = off.
 * Reducing risk (a trim or a close) is always allowed, and still shows the line.
 */
import { readFileSync } from 'node:fs';
import type { Position, RuleRequest, RuleVerdict, TradeRules } from '@eyeline/conversation-kit';
import type { Store } from './store.js';

const FILE = 'pnl-today.json';

/** Today's realised PnL (UTC day) from EYELINE's own reduces, kept across restarts. */
export class PnlLedger {
  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {}

  private day(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  private read(): { day: string; realizedUsd: number } {
    try {
      const s = JSON.parse(readFileSync(this.store.path(FILE), 'utf8')) as { day?: unknown; realizedUsd?: unknown };
      return typeof s.day === 'string' && typeof s.realizedUsd === 'number' ? { day: s.day, realizedUsd: s.realizedUsd } : { day: '', realizedUsd: 0 };
    } catch {
      return { day: '', realizedUsd: 0 };
    }
  }

  today(): number {
    const s = this.read();
    return s.day === this.day() ? s.realizedUsd : 0;
  }

  add(usd: number): void {
    if (!Number.isFinite(usd) || usd === 0) return;
    const day = this.day();
    const s = this.read();
    this.store.write(FILE, { day, realizedUsd: (s.day === day ? s.realizedUsd : 0) + usd });
  }
}

export interface RuleLimits {
  maxNotionalUsd: number;
  dailyLossLimitUsd: number;
  allowedSymbols: string[];
}

export class PreTradeRules implements TradeRules {
  private cache?: { at: number; positions: Position[] };

  constructor(
    private readonly o: RuleLimits & {
      /** The venue the decision would execute on. */
      positions: () => Promise<Position[]>;
      realizedToday: () => number;
      now?: () => number;
    },
  ) {}

  async check(req: RuleRequest): Promise<RuleVerdict> {
    if (req.type === 'reduce') return { ok: true };
    const symbol = req.symbol.toUpperCase();
    if (this.o.allowedSymbols.length > 0 && !this.o.allowedSymbols.includes(symbol)) return { ok: false, reason: 'symbol' };
    if (req.notionalUsd > this.o.maxNotionalUsd) return { ok: false, reason: 'max size' };
    if (this.o.dailyLossLimitUsd > 0 && (await this.pnlToday()) <= -this.o.dailyLossLimitUsd) return { ok: false, reason: 'daily loss' };
    return { ok: true };
  }

  /** Realised today + unrealised now (USD). */
  async pnlToday(): Promise<number> {
    const now = this.o.now?.() ?? Date.now();
    if (!this.cache || now - this.cache.at > 2000) this.cache = { at: now, positions: await this.o.positions() };
    return this.o.realizedToday() + this.cache.positions.reduce((a, p) => a + (p.unrealizedPnl ?? 0), 0);
  }
}

/** Realised PnL of a reduce: what the fill got versus the position's entry. */
export function realizedPnl(position: Position, fillPrice: number, qty: number): number {
  return (fillPrice - position.entry) * qty * (position.side === 'long' ? 1 : -1);
}
