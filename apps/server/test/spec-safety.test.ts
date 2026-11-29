import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ScriptedStt, statusCard, type Card, type LensFrame, type ToGlasses } from '@eyeline/conversation-kit';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Fill } from '../src/exchange/types.js';
import { Registry } from '../src/registry.js';
import { buildServices, type Services } from '../src/services.js';
import type { Wearer } from '../src/wearer.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
let s: Services;

beforeAll(async () => {
  const base = loadConfig();
  s = await buildServices(
    {
      ...base,
      dataDir: mkdtempSync(join(tmpdir(), 'eyeline-spec-safety-')),
      forceMock: true,
      market: { ...base.market, offline: true },
      stt: { deepgramKey: undefined, openaiKey: undefined, whisper: false, whisperModel: '' },
      telegram: { ...base.telegram, botToken: undefined, session: undefined },
      google: { clientId: undefined, clientSecret: undefined, refreshToken: undefined },
      notion: { token: undefined, recapDatabaseId: undefined, notesDatabaseId: undefined },
      binance: { ...base.binance, key: undefined, secret: undefined, cooldownMs: 0 },
    },
    root,
    () => {},
  );
  await s.ready;
});
afterAll(() => s.nudges.stop());
afterEach(() => vi.restoreAllMocks());

function glasses() {
  const msgs: ToGlasses[] = [];
  const frames = () => msgs.filter((m): m is { t: 'frame'; frame: LensFrame | null } => m.t === 'frame').map((m) => m.frame);
  return { msgs, send: (m: ToGlasses) => msgs.push(m), frames, last: () => frames()[frames().length - 1] ?? null };
}

async function liveSession(w: Wearer) {
  const stt = new ScriptedStt();
  expect(await w.start({ scripted: stt, clock: 'manual', demo: true })).toBe(true);
  return stt;
}

/** Every order the demo book is asked for, without changing the book. */
function recordOrders(): string[] {
  const orders: string[] = [];
  const ex = s.demoExchange;
  const fill = (symbol: string, side: 'BUY' | 'SELL'): Fill => ({ ok: true, symbol, side, qty: 1, avgPrice: 100, venue: ex.venue, orderId: `o${orders.length}` });
  vi.spyOn(ex, 'reduce').mockImplementation(async (symbol, fraction) => (orders.push(`reduce ${symbol} ${fraction}`), fill(symbol, 'SELL')));
  vi.spyOn(ex, 'open').mockImplementation(async (symbol, side) => (orders.push(`open ${symbol} ${side}`), fill(symbol, 'BUY')));
  return orders;
}

/** A decision pushed straight onto the lens, the way a desk alert does. */
function pushDecision(w: Wearer): Card {
  const card: Card = {
    ...statusCard('▶ TRIM 50% BTC?', ['reduce-only market order'], w.engine.nowMs, 92, 'decision'),
    kind: 'manage',
    symbol: 'BTC',
    entityKey: 'manage:BTC',
    actions: [{ gesture: 'click', label: 'trim 50%', intent: { type: 'reduce', symbol: 'BTC', fraction: 0.5 } }],
  };
  w.engine.push(card);
  return w.engine.current!;
}

describe('one action at a time (SAFE-05/06)', () => {
  it('a second decision tapped inside a cancel window is refused, and the double tap still cancels the first', async () => {
    const orders = recordOrders();
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('spec-1', {}, g.send);
    const stt = await liveSession(w);
    stt.say("I'll trim half my SOL.", 0, 1500, 'self');
    await w.drain();
    const trim = g.last()!;
    expect(trim.title).toBe('▶ TRIM 50% SOL?');
    const first = w.input('click', { cardId: trim.id, rev: trim.rev, shownForMs: 1500 });
    await new Promise((r) => setTimeout(r, 100));
    const btc = pushDecision(w);
    await w.input('click', { cardId: btc.id, rev: btc.rev, shownForMs: 1500 });
    expect(g.msgs.some((m) => m.t === 'status' && /one action at a time/.test(m.text))).toBe(true);
    await w.input('double_click', {}); // cancels the pending trim
    await first;
    expect(orders).toEqual([]);
    expect(g.frames().some((f) => f?.title === 'CANCELLED')).toBe(true);
    await w.stop();
    w.dispose();
  });

  it('without a double tap exactly one order goes out: the trim, never the refused second decision', async () => {
    const orders = recordOrders();
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('spec-2', {}, g.send);
    const stt = await liveSession(w);
    stt.say("I'll trim half my SOL.", 0, 1500, 'self');
    await w.drain();
    const trim = g.last()!;
    const first = w.input('click', { cardId: trim.id, rev: trim.rev, shownForMs: 1500 });
    await new Promise((r) => setTimeout(r, 100));
    const btc = pushDecision(w);
    await w.input('click', { cardId: btc.id, rev: btc.rev, shownForMs: 1500 });
    await first;
    expect(orders).toEqual(['reduce SOL 0.5']);
    await w.stop();
    w.dispose();
  });
});

describe('a decision queued behind the one you confirm (ENG)', () => {
  it('is not flashed and lost under SENDING: it shows once the result card is done', async () => {
    recordOrders();
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('spec-3', {}, g.send);
    const stt = await liveSession(w);
    stt.say('I will trim half my SOL. I am going long ETH here.', 0, 3000, 'self');
    await w.drain();
    const trim = g.last()!;
    expect(trim.title).toBe('▶ TRIM 50% SOL?');
    await w.input('click', { cardId: trim.id, rev: trim.rev, shownForMs: 1500 });
    expect(g.last()?.title).toMatch(/^DONE: SOLD/);
    expect(g.frames().filter((f) => /OPEN LONG ETH/.test(f?.title ?? ''))).toHaveLength(0); // never flashed under SENDING
    w.advance(10_000); // the DONE card's hold (9 s) passes on the session clock
    await new Promise((r) => setTimeout(r, 600)); // the wearer's tick pumps the queue
    expect(g.last()?.title).toMatch(/^▶ OPEN LONG ETH/);
    await w.stop();
    w.dispose();
  });
});

describe('SAFE-04: the pre-trade rule check on every decision', () => {
  const rules = () => s.config.rules;
  const original = { ...loadConfig().rules };
  afterEach(() => {
    rules().allowedSymbols = original.allowedSymbols;
    rules().dailyLossLimitUsd = original.dailyLossLimitUsd;
  });

  it('a trim shows "within rules"; with ALLOWED_SYMBOLS=BTC an ETH open shows "BLOCKED: symbol" and nothing can be tapped', async () => {
    const orders = recordOrders();
    rules().allowedSymbols = ['BTC'];
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('spec-4', {}, g.send);
    const stt = await liveSession(w);
    stt.say("I'll trim half my SOL.", 0, 1500, 'self');
    await w.drain();
    expect(g.last()?.body).toContain('within rules'); // reducing risk is always allowed
    w.engine.dismiss();
    stt.say("I'm going long ETH here, stop at 1,500.", 2000, 4000, 'self');
    await w.drain();
    const eth = g.last()!;
    expect(eth.title).toMatch(/^▶ OPEN LONG ETH/);
    expect(eth.body).toContain('BLOCKED: symbol');
    expect(eth.hint).not.toMatch(/tap/);
    await w.input('click', { cardId: eth.id, rev: eth.rev, shownForMs: 1500 });
    expect(orders).toEqual([]);
    await w.stop();
    w.dispose();
  });

  it('once today is down past DAILY_LOSS_LIMIT_USD, opens are blocked and trims still go out', async () => {
    const orders = recordOrders();
    rules().dailyLossLimitUsd = 50;
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('spec-5', {}, g.send);
    const stt = await liveSession(w);
    // Today = realised (earlier tests' trims included) + the demo book's unrealised: put it at exactly -80.
    const unrealised = (await s.demoExchange.getPositions()).reduce((a, p) => a + (p.unrealizedPnl ?? 0), 0);
    const shift = -80 - unrealised - s.pnl.today();
    s.pnl.add(shift);
    stt.say("I'm going long ETH here, stop at 1,500.", 0, 2000, 'self');
    await w.drain();
    expect(g.last()?.body).toContain('BLOCKED: daily loss');
    w.engine.dismiss();
    stt.say("I'll trim half my SOL.", 3000, 4500, 'self');
    await w.drain();
    const trim = g.last()!;
    expect(trim.body).toContain('within rules');
    await w.input('click', { cardId: trim.id, rev: trim.rev, shownForMs: 1500 });
    expect(orders).toEqual(['reduce SOL 0.5']);
    s.pnl.add(-shift);
    await w.stop();
    w.dispose();
  });

  it('is checked again at execution: a card drawn within rules is not sent once the rules block it', async () => {
    const orders = recordOrders();
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('spec-6', {}, g.send);
    const stt = await liveSession(w);
    stt.say("I'm going long ETH here, stop at 1,500.", 0, 2000, 'self');
    await w.drain();
    const eth = g.last()!;
    expect(eth.body).toContain('within rules');
    rules().allowedSymbols = ['BTC']; // the rules change while the card is up
    await w.input('click', { cardId: eth.id, rev: eth.rev, shownForMs: 1500 });
    expect(orders).toEqual([]);
    expect(g.last()).toMatchObject({ title: 'NOT SENT: ETH', body: ['BLOCKED: symbol', 'nothing was sent'] });
    await w.stop();
    w.dispose();
  });
});

describe('a Telegram /note reaches the lens (TG-05)', () => {
  it('a coin note shows on its context card; a person note shows in the brief', async () => {
    s.notes.setNote('SOL', 'hold above 230');
    s.notes.setNote('Rahul', 'wants the deck by Thursday');
    try {
      const reg = new Registry(s, 60_000);
      const g = glasses();
      const w = reg.attach('spec-7', {}, g.send);
      await new Promise((r) => setTimeout(r, 100)); // the greeting brief on attach settles first
      await w.showBrief({ id: 'm', title: 'Coffee w/ Rahul', with: 'Rahul Mehta', start: new Date(Date.now() + 120_000), end: new Date(Date.now() + 1_920_000) });
      const brief = g.frames().find((f) => /^NEXT: Rahul in 2m/.test(f?.title ?? ''));
      expect(brief?.body).toContain('note: wants the deck by Thursday');
      const stt = await liveSession(w);
      stt.say('Solana looks heavy here.', 0, 1500, 'other');
      await w.drain();
      expect(g.frames().find((f) => f?.kind === 'context')?.body).toContain('note: hold above 230');
      await w.stop();
      w.dispose();
    } finally {
      s.notes.setNote('SOL', '');
      s.notes.setNote('Rahul', '');
    }
  });
});
