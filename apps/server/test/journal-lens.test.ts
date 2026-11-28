import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LensFrame, ToGlasses } from '@eyeline/conversation-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnchorService, AnchorStatus, PinResult } from '../src/anchor-service.js';
import { loadConfig } from '../src/config.js';
import { Registry } from '../src/registry.js';
import { buildServices, type Services } from '../src/services.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
let s: Services;

beforeAll(async () => {
  const base = loadConfig();
  s = await buildServices(
    {
      ...base,
      dataDir: mkdtempSync(join(tmpdir(), 'eyeline-journal-lens-')),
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

function glasses() {
  const msgs: ToGlasses[] = [];
  const frames = () => msgs.filter((m): m is { t: 'frame'; frame: LensFrame | null } => m.t === 'frame').map((m) => m.frame);
  return { msgs, send: (m: ToGlasses) => msgs.push(m), frames, last: () => frames()[frames().length - 1] ?? null };
}

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

/** The Coinbase wallet, answering when the test lets it. */
function fakeAnchors(delay?: Promise<void>, over: Partial<AnchorStatus> = {}) {
  const status: AnchorStatus = {
    mode: 'demo',
    address: '0xDe70000000000000000000000000000000000002',
    role: 'owner',
    everyMin: 15,
    today: { day: '2026-11-27', entries: 9, chainOk: true, head: 'ab'.repeat(32), pinned: 0 },
    pending: 9,
    next: [{ day: '2026-11-27', seq: 9, head: 'ab'.repeat(32) }],
    alarms: [],
    budget: { used: 0, cap: 1500 },
    ...over,
  };
  const result: PinResult = {
    ok: true,
    code: 'pinned',
    detail: 'block 64300000',
    record: { v: 1, at: '2026-11-27T12:00:00.000Z', tx: `0x${'cd'.repeat(32)}`, from: status.address!, heads: [{ day: '2026-11-27', seq: 9, head: 'ab'.repeat(32) }] },
    block: 64_300_000,
    time: '2026-11-27T12:00:02.000Z',
    feeWei: 150_000_000_000n,
  };
  let calls = 0;
  const service = {
    status: () => status,
    pinNow: async () => {
      calls++;
      await delay;
      return result;
    },
  } as unknown as AnchorService;
  return { service, calls: () => calls };
}

describe('the journal on the lens, through the wearer', () => {
  it('Desk view -> tap -> the journal -> tap -> PINNING ON BASE -> PINNED ON BASE', async () => {
    const a = fakeAnchors();
    s.anchors = a.service;
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('device-journal', {}, g.send, { fresh: true });
    await settle(); // the greeting brief first
    await w.showView('desk');
    const desk = g.last()!;
    expect(desk.title).toMatch(/^DESK /);
    expect(desk.hint).toBe('tap journal | 2x close');
    await w.input('click', { cardId: desk.id, rev: desk.rev, shownForMs: 1000 });
    const journal = g.last()!;
    expect(journal.title).toBe('JOURNAL: 9 ENTRIES TODAY, 0 PINNED');
    expect(journal.hint).toBe('tap pin now | 2x close');
    expect(journal.decision).toBe(false);
    await w.input('click', { cardId: journal.id, rev: journal.rev, shownForMs: 1000 });
    expect(g.frames().map((f) => f?.title)).toContain('PINNING ON BASE');
    expect(g.last()!.title).toBe('PINNED ON BASE: BLOCK 64,300,000');
    expect(g.last()!.body[2]).toBe('DEMO wallet: a throwaway, not the proof');
    expect(a.calls()).toBe(1);
    w.dispose();
  });

  it('nothing to pin: the lens says so at once, with no PINNING card and no call to the wallet', async () => {
    const a = fakeAnchors(undefined, { pending: 0, next: [], today: { day: '2026-11-27', entries: 9, chainOk: true, head: 'ab'.repeat(32), pinned: 9 } });
    s.anchors = a.service;
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('device-journal-nothing', {}, g.send, { fresh: true });
    await settle();
    w.showJournal();
    const j = g.last()!;
    expect(j.body[1]).toMatch(/^all pinned \|/);
    await w.input('click', { cardId: j.id, rev: j.rev, shownForMs: 1000 });
    expect(g.last()!.title).toBe('NOTHING NEW TO PIN');
    expect(g.last()!.body[0]).toBe('2026-11-27 entries 1-9 are already pinned');
    expect(g.frames().map((f) => f?.title)).not.toContain('PINNING ON BASE');
    expect(a.calls()).toBe(0);
    w.dispose();
  });

  it('a late answer never covers what came up meanwhile: it becomes a status line', async () => {
    let release!: () => void;
    const a = fakeAnchors(new Promise<void>((r) => (release = r)));
    s.anchors = a.service;
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('device-journal-late', {}, g.send, { fresh: true });
    await settle();
    w.showJournal();
    const j = g.last()!;
    const tap = w.input('click', { cardId: j.id, rev: j.rev, shownForMs: 1000 });
    await settle(30);
    expect(g.last()!.title).toBe('PINNING ON BASE');
    await w.showView('book'); // something else takes the lens meanwhile
    const other = g.last()!.title;
    expect(other).not.toBe('PINNING ON BASE');
    release();
    await tap;
    expect(g.last()!.title).toBe(other);
    expect(g.msgs.some((m) => m.t === 'status' && m.text === 'pinned on Base: block 64300000')).toBe(true);
    w.dispose();
  });
});
