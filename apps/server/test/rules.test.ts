import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Position } from '@eyeline/conversation-kit';
import { describe, expect, it } from 'vitest';
import { PnlLedger, PreTradeRules, realizedPnl } from '../src/rules.js';
import { Store } from '../src/store.js';

const pos = (o: Partial<Position> = {}): Position => ({ symbol: 'SOL', side: 'long', size: 10, entry: 100, mark: 110, unrealizedPnl: 100, ...o });

describe('PreTradeRules (SAFE-04)', () => {
  const rules = (o: Partial<{ max: number; daily: number; allowed: string[]; positions: Position[]; realized: number }> = {}) =>
    new PreTradeRules({
      maxNotionalUsd: o.max ?? 500,
      dailyLossLimitUsd: o.daily ?? 0,
      allowedSymbols: o.allowed ?? [],
      positions: async () => o.positions ?? [],
      realizedToday: () => o.realized ?? 0,
    });

  it('blocks a coin outside ALLOWED_SYMBOLS, a size over MAX_NOTIONAL_USD, and opens past the daily loss', async () => {
    expect(await rules({ allowed: ['BTC'] }).check({ type: 'open', symbol: 'eth', notionalUsd: 100 })).toEqual({ ok: false, reason: 'symbol' });
    expect(await rules({ allowed: ['BTC', 'ETH'] }).check({ type: 'open', symbol: 'ETH', notionalUsd: 100 })).toEqual({ ok: true });
    expect(await rules({ max: 500 }).check({ type: 'open', symbol: 'ETH', notionalUsd: 501 })).toEqual({ ok: false, reason: 'max size' });
    // realised -60 and unrealised -50: down 110 against a 100 limit
    const down = rules({ daily: 100, realized: -60, positions: [pos({ unrealizedPnl: -50 })] });
    expect(await down.check({ type: 'open', symbol: 'ETH', notionalUsd: 100 })).toEqual({ ok: false, reason: 'daily loss' });
    expect(await rules({ daily: 100, realized: -60, positions: [pos({ unrealizedPnl: -30 })] }).check({ type: 'open', symbol: 'ETH', notionalUsd: 100 })).toEqual({ ok: true });
    expect(await rules({ daily: 0, realized: -1e6 }).check({ type: 'open', symbol: 'ETH', notionalUsd: 100 })).toEqual({ ok: true }); // 0 = off
  });

  it('never blocks reducing risk', async () => {
    const strict = rules({ allowed: ['BTC'], daily: 1, realized: -1e6, max: 1 });
    expect(await strict.check({ type: 'reduce', symbol: 'SOL', fraction: 0.5 })).toEqual({ ok: true });
  });
});

describe('PnlLedger', () => {
  it("keeps today's realised PnL across restarts and starts at 0 each UTC day", () => {
    const store = new Store(mkdtempSync(join(tmpdir(), 'eyeline-pnl-')));
    let t = Date.parse('2026-11-29T10:00:00Z');
    const a = new PnlLedger(store, () => t);
    a.add(-40);
    a.add(15);
    expect(new PnlLedger(store, () => t).today()).toBe(-25);
    t = Date.parse('2026-11-30T00:01:00Z');
    expect(new PnlLedger(store, () => t).today()).toBe(0);
  });

  it('a reduce realises fill vs entry, signed by the side', () => {
    expect(realizedPnl(pos({ side: 'long', entry: 100 }), 110, 2)).toBe(20);
    expect(realizedPnl(pos({ side: 'short', entry: 100 }), 110, 2)).toBe(-20);
  });
});
