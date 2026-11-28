import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANCHORS_FILE,
  Anchorer,
  anchorText,
  latestAnchor,
  paceMin,
  parseAnchorText,
  pendingHeads,
  readAnchors,
  releaseAnchorLock,
  snapshotDay,
  snapshotDays,
  takeAnchorLock,
  verifyAnchors,
} from '../src/anchor.js';
import { utf8Hex } from '../src/integrations/base-sepolia.js';
import { Journal, verifyLines, type JournalInput } from '../src/journal.js';
import { fakeChain, T0, WALLET } from './helpers/chain.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'eyeline-anchor-'));
  dirs.push(d);
  return d;
}

/** A journal whose clock the test moves. */
function journal(dir: string) {
  const clock = { t: T0 };
  const j = new Journal(dir, () => clock.t);
  const add = (at: number, input: Partial<JournalInput> = {}) => {
    clock.t = at;
    return j.append({ event: 'funding', actor: 'monitor', symbol: 'SOL', venue: 'bybit', data: { usd: 1.25 }, ...input });
  };
  return { j, add };
}


const rewriteDay = (dir: string, day: string, lines: string[]) => writeFileSync(join(dir, `${day}.jsonl`), lines.map((l) => `${l}\n`).join(''));
const dayLines = (dir: string, day: string) => readFileSync(join(dir, `${day}.jsonl`), 'utf8').split('\n').filter(Boolean);

describe('anchor text', () => {
  it('round-trips, and parsing is strict', () => {
    const h = 'ab'.repeat(32);
    const heads = [
      { day: '2026-11-26', seq: 62, head: h },
      { day: '2026-11-27', seq: 35, head: h },
    ];
    const text = anchorText(heads);
    expect(text).toBe(`eyeline-journal/1 2026-11-26:62:${h} 2026-11-27:35:${h}`);
    expect(parseAnchorText(text)).toEqual(heads);
    expect(parseAnchorText(`eyeline-journal/2 2026-11-27:1:${h}`)).toBeNull(); // another format
    expect(parseAnchorText('eyeline-journal/1')).toBeNull(); // no heads
    expect(parseAnchorText(`eyeline-journal/1 2026-11-27:0:${h}`)).toBeNull(); // seq 0
    expect(parseAnchorText(`eyeline-journal/1 2026-11-27:3:${h.toUpperCase()}`)).toBeNull();
    expect(parseAnchorText(`eyeline-journal/1 2026-11-27:3:${h.slice(2)}`)).toBeNull(); // short hash
    expect(parseAnchorText(`eyeline-journal/1 2026-11-27:3:${h} 2026-11-27:4:${h}`)).toBeNull(); // same day twice
    expect(parseAnchorText(`eyeline-journal/1 2026-11-27:3:${h} 2026-11-26:4:${h}`)).toBeNull(); // out of order
  });
});

describe('reading the journal', () => {
  it('ignores a half-written last line', () => {
    const dir = tmp();
    const { add } = journal(dir);
    add(T0);
    add(T0 + 60_000);
    appendFileSync(join(dir, '2026-11-27.jsonl'), '{"event":"funding","actor":"mon'); // a write in progress
    const s = snapshotDay(dir, '2026-11-27');
    expect(s.seq).toBe(2);
    expect(s.broken).toBeUndefined();
  });

  it('uses only the part of a broken day before the break', () => {
    const dir = tmp();
    const { add } = journal(dir);
    for (let i = 0; i < 4; i++) add(T0 + i * 60_000);
    const lines = dayLines(dir, '2026-11-27');
    lines[2] = lines[2]!.replace('"usd":1.25', '"usd":9.99');
    rewriteDay(dir, '2026-11-27', lines);
    const s = snapshotDay(dir, '2026-11-27');
    expect(s.seq).toBe(2);
    expect(s.broken?.line).toBe(3);
  });
});

describe('pendingHeads', () => {
  it('first run, unchanged, a new entry, day rollover, then a shortened day', () => {
    const dir = tmp();
    const { add } = journal(dir);
    add(Date.parse('2026-11-26T23:50:00Z'));
    add(Date.parse('2026-11-26T23:55:00Z'));
    let { pending, alarms } = pendingHeads(snapshotDays(dir), []);
    expect(pending.map((h) => `${h.day}#${h.seq}`)).toEqual(['2026-11-26#2']);
    expect(alarms).toEqual([]);

    const rec = { v: 1 as const, at: '2026-11-26T23:56:00Z', tx: '0x01', from: WALLET, heads: pending };
    expect(pendingHeads(snapshotDays(dir), [rec]).pending).toEqual([]);

    add(Date.parse('2026-11-26T23:59:00Z'));
    add(Date.parse('2026-11-27T00:01:00Z'));
    let newer: number;
    ({ pending, newer } = pendingHeads(snapshotDays(dir), [rec]));
    expect(pending.map((h) => `${h.day}#${h.seq}`)).toEqual(['2026-11-26#3', '2026-11-27#1']); // one transaction covers both days
    expect(newer).toBe(2); // yesterday's #3 and today's #1

    rewriteDay(dir, '2026-11-26', dayLines(dir, '2026-11-26').slice(0, 1));
    ({ pending, alarms } = pendingHeads(snapshotDays(dir), [rec]));
    expect(alarms[0]).toMatchObject({ day: '2026-11-26' });
    expect(alarms[0]!.reason).toMatch(/#2 was anchored but is no longer/);
    expect(pending.map((h) => h.day)).toEqual(['2026-11-27']); // the shortened day is never re-anchored
  });
});

describe('Anchorer', () => {
  it('sends one anchor per change, records it, then has nothing new', async () => {
    const dir = tmp();
    const { add } = journal(dir);
    const chain = fakeChain();
    const a = new Anchorer({ dir, sink: chain.sink, now: () => T0 + 120_000 });
    add(T0);
    const first = await a.tick();
    expect(first.reason).toBe('anchored 2026-11-27 #1');
    expect(readAnchors(dir)).toHaveLength(1);
    expect((await a.tick()).reason).toBe('nothing new to anchor');
    expect(latestAnchor(dir)?.url).toBe(`https://sepolia.basescan.org/tx/${first.sent!.tx}`);
  });

  it("paces itself so the month's budget lasts the month, instead of stopping on the 16th", () => {
    const recs = (n: number, at: string) => Array.from({ length: n }, (_, i) => ({ v: 1 as const, at, tx: `0x${i}`, from: WALLET, heads: [] }));
    expect(paceMin(recs(37, '2026-11-28T06:00:00Z'), Date.parse('2026-11-28T06:45:00Z'), 15)).toBe(15); // plenty left
    expect(paceMin([], Date.parse('2026-12-01T00:00:00Z'), 15)).toBe(30); // 44,640 min / 1,500 anchors
    expect(paceMin(recs(1490, '2026-12-02T00:00:00Z'), Date.parse('2026-12-31T12:00:00Z'), 15)).toBe(72); // 10 left, 12 h to go
    expect(paceMin(recs(1500, '2026-12-02T00:00:00Z'), Date.parse('2026-12-31T12:00:00Z'), 15)).toBe(720); // used up: next month
    expect(paceMin(recs(1500, '2026-11-02T00:00:00Z'), Date.parse('2026-12-01T00:00:00Z'), 15)).toBe(30); // last month's don't count
  });

  it('pauses at the monthly budget, so it stays inside the free tier', async () => {
    const dir = tmp();
    const { add } = journal(dir);
    const chain = fakeChain();
    const a = new Anchorer({ dir, sink: chain.sink, budget: 1, now: () => T0 + 120_000 });
    add(T0);
    await a.tick();
    add(T0 + 60_000);
    expect((await a.tick()).reason).toMatch(/^paused: 1\/1 anchors this month/);
    expect(chain.txs.size).toBe(1);
  });

  it('one anchoring process per journal', () => {
    const dir = tmp();
    expect(takeAnchorLock(dir, process.pid)).toEqual({ ok: true });
    expect(takeAnchorLock(dir, process.pid + 1)).toMatchObject({ ok: false, heldBy: process.pid, lock: { pid: process.pid, v: 2 } }); // the holder is alive
    releaseAnchorLock(dir, process.pid);
    expect(takeAnchorLock(dir, process.pid + 1)).toEqual({ ok: true });
    writeFileSync(join(dir, '.anchor.lock'), JSON.stringify({ pid: 2 ** 30 })); // a holder that died
    expect(takeAnchorLock(dir, process.pid)).toEqual({ ok: true });
  });
});

describe('verifyAnchors (the proof)', () => {
  /** An honest run: entries, an anchor a minute later, more entries, another anchor. */
  async function honest() {
    const dir = tmp();
    const { add } = journal(dir);
    const chain = fakeChain();
    const a = new Anchorer({ dir, sink: chain.sink, now: () => chain.clock.t });
    add(T0);
    add(T0 + 60_000, { event: 'guard', reason: 'leg near liquidation' });
    chain.clock.t = T0 + 3 * 60_000;
    await a.tick();
    add(T0 + 10 * 60_000, { event: 'liquidated', data: { at: '2026-11-27T03:10:00.000Z' } });
    chain.clock.t = T0 + 15 * 60_000;
    await a.tick();
    return { dir, chain, add, a };
  }

  it('an honest journal checks out, and newer entries show as not pinned yet', async () => {
    const { dir, chain, add } = await honest();
    add(T0 + 20 * 60_000);
    const r = await verifyAnchors({ dir, rpc: chain.rpc, now: () => T0 + 21 * 60_000 });
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.anchors).toHaveLength(2);
    expect(r.days).toEqual([{ day: '2026-11-27', entries: 4, anchored: 3, maxWaitMin: 5, firstAnchor: '2026-11-27T10:03:00.000Z', tail: 1 }]);
  });

  it('a day regenerated from scratch passes journal:verify but fails the proof', async () => {
    const { dir, chain } = await honest();
    // Rewrite history: same number of entries, a different guard reason, a fresh and consistent chain.
    rmSync(join(dir, '2026-11-27.jsonl'));
    const forged = journal(dir);
    forged.add(T0);
    forged.add(T0 + 60_000, { event: 'guard', reason: 'closed early on purpose' });
    forged.add(T0 + 10 * 60_000, { event: 'liquidated', data: { at: '2026-11-27T03:10:00.000Z' } });
    expect(verifyLines('2026-11-27', dayLines(dir, '2026-11-27')).ok).toBe(true); // the chain alone can't tell

    const r = await verifyAnchors({ dir, rpc: chain.rpc });
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/2026-11-27 #2: the journal's hash .* doesn't match .* \(the day was rewritten after it was anchored\)/);
    expect(pendingHeads(snapshotDays(dir), readAnchors(dir)).alarms[0]!.reason).toMatch(/no longer matches its anchor/);
  });

  it('dropping an anchor from the record is caught by the wallet\'s transaction count', async () => {
    const { dir, chain } = await honest();
    const lines = readFileSync(join(dir, ANCHORS_FILE), 'utf8').split('\n').filter(Boolean);
    writeFileSync(join(dir, ANCHORS_FILE), `${lines.slice(1).join('\n')}\n`);
    const r = await verifyAnchors({ dir, rpc: chain.rpc });
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/has sent 2 transactions but only 1 are listed anchors \(nonce 0 missing\)/);
  });

  it('a copy (docs/proof) still checks out after the wallet pins again, and a dropped anchor is still caught in it', async () => {
    const { dir, chain, add, a } = await honest();
    const copy = tmp();
    for (const f of ['2026-11-27.jsonl', ANCHORS_FILE]) writeFileSync(join(copy, f), readFileSync(join(dir, f)));
    // The live journal goes on: a new entry, a third anchor the copy doesn't have.
    add(T0 + 20 * 60_000);
    chain.clock.t = T0 + 30 * 60_000;
    await a.tick();
    const asLive = await verifyAnchors({ dir: copy, rpc: chain.rpc });
    expect(asLive.problems.join('\n')).toMatch(/has sent 3 transactions but only 2 are listed anchors/); // what broke docs/proof
    const asCopy = await verifyAnchors({ dir: copy, rpc: chain.rpc, copy: true });
    expect(asCopy.problems).toEqual([]);
    expect(asCopy.ok).toBe(true);
    expect(asCopy.notes.join('\n')).toMatch(/^a copy: the wallet has sent 1 more transaction since its newest anchor \(2026-11-27 10:15 UTC\); they came after this copy and are not checked here$/m);
    // Leaving an anchor out of a copy is caught all the same: its nonce is missing below the copy's newest.
    const lines = readFileSync(join(copy, ANCHORS_FILE), 'utf8').split('\n').filter(Boolean);
    writeFileSync(join(copy, ANCHORS_FILE), `${lines.slice(1).join('\n')}\n`);
    const dropped = await verifyAnchors({ dir: copy, rpc: chain.rpc, copy: true });
    expect(dropped.ok).toBe(false);
    expect(dropped.problems.join('\n')).toMatch(/the wallet's first 2 transactions \(up to this copy's newest anchor\) are not all listed anchors \(nonce 0 missing\)/);
    // And the live journal is checked in full, as before.
    expect((await verifyAnchors({ dir, rpc: chain.rpc })).ok).toBe(true);
  });

  it('reads anchors from the chain several at a time and still reports them in order', async () => {
    const dir = tmp();
    const { add } = journal(dir);
    const chain = fakeChain();
    const a = new Anchorer({ dir, sink: chain.sink, now: () => chain.clock.t });
    for (let i = 0; i < 20; i++) {
      add(T0 + i * 60_000);
      chain.clock.t = T0 + i * 60_000 + 30_000;
      await a.tick();
    }
    let inFlight = 0;
    let most = 0;
    const slow = {
      call: async <T>(method: string, params: unknown[]): Promise<T> => {
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight--;
        return chain.rpc.call<T>(method, params);
      },
    };
    const r = await verifyAnchors({ dir, rpc: slow });
    expect(r.ok).toBe(true);
    expect(r.anchors.map((x) => x.heads[0]!.seq)).toEqual([...Array(20).keys()].map((i) => i + 1));
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(8);
    // Through JSON-RPC batches (what the public node gets): three rounds, the same report.
    const batches: string[] = [];
    const batched = {
      call: chain.rpc.call,
      batch: async <T>(calls: { method: string; params: unknown[] }[]): Promise<T[]> => {
        batches.push(`${calls[0]?.method} x${calls.length}`);
        return Promise.all(calls.map((c) => chain.rpc.call<T>(c.method, c.params)));
      },
    };
    const b = await verifyAnchors({ dir, rpc: batched });
    expect(b).toEqual(r);
    expect(batches).toEqual(['eth_getTransactionByHash x20', 'eth_getTransactionReceipt x20', 'eth_getBlockByNumber x20']);
  });

  it('through batches, a missing, failed or foreign anchor is reported just as through single calls', async () => {
    const { dir, chain } = await (async () => {
      const d = tmp();
      const { add } = journal(d);
      const c = fakeChain();
      const a = new Anchorer({ dir: d, sink: c.sink, now: () => c.clock.t });
      add(T0);
      c.clock.t = T0 + 60_000;
      await a.tick();
      return { dir: d, chain: c };
    })();
    const h = readAnchors(dir)[0]!.heads;
    const other = '0x2222222222222222222222222222222222222222';
    const extra = [
      { v: 1, at: new Date(T0).toISOString(), tx: chain.mine(other, other, utf8Hex(anchorText(h))), from: other, heads: h },
      { v: 1, at: new Date(T0).toISOString(), tx: chain.mine(WALLET, WALLET, utf8Hex(anchorText(h)), { status: '0x0' }), from: WALLET, heads: h },
      { v: 1, at: new Date(T0).toISOString(), tx: `0x${'9'.repeat(64)}`, from: WALLET, heads: h },
    ];
    appendFileSync(join(dir, ANCHORS_FILE), extra.map((x) => `${JSON.stringify(x)}\n`).join(''));
    const batched = { call: chain.rpc.call, batch: async <T>(calls: { method: string; params: unknown[] }[]) => Promise.all(calls.map((c) => chain.rpc.call<T>(c.method, c.params))) };
    const single = await verifyAnchors({ dir, rpc: chain.rpc, now: () => T0 + 3_600_000 });
    expect(await verifyAnchors({ dir, rpc: batched, now: () => T0 + 3_600_000 })).toEqual(single);
    expect(single.problems.join('\n')).toMatch(/not the wallet/);
    expect(single.problems.join('\n')).toMatch(/failed on chain \(status 0\)/);
    expect(single.problems.join('\n')).toMatch(/not on Base Sepolia/);
  });

  it('any other transaction from the wallet breaks completeness too', async () => {
    const { dir, chain } = await honest();
    chain.mine(WALLET, '0x000000000000000000000000000000000000dEaD', '0x', { value: '0x1' });
    expect((await verifyAnchors({ dir, rpc: chain.rpc })).problems.join('\n')).toMatch(/has sent 3 transactions but only 2/);
  });

  it('refuses anchors that are not what they claim', async () => {
    const { dir, chain } = await honest();
    const recs = readAnchors(dir);
    const h = recs[0]!.heads;
    const other = '0x2222222222222222222222222222222222222222';
    const extra = [
      { v: 1, at: new Date(T0).toISOString(), tx: chain.mine(other, other, utf8Hex(anchorText(h))), from: WALLET, heads: h }, // sent by someone else
      { v: 1, at: new Date(T0).toISOString(), tx: chain.mine(WALLET, WALLET, utf8Hex('hello')), from: WALLET, heads: h }, // not an anchor
      { v: 1, at: new Date(T0).toISOString(), tx: chain.mine(WALLET, WALLET, utf8Hex(anchorText(h)), { status: '0x0' }), from: WALLET, heads: h }, // failed
      { v: 1, at: new Date(T0).toISOString(), tx: `0x${'9'.repeat(64)}`, from: WALLET, heads: h }, // never mined
    ];
    appendFileSync(join(dir, ANCHORS_FILE), extra.map((x) => `${JSON.stringify(x)}\n`).join(''));
    const p = (await verifyAnchors({ dir, rpc: chain.rpc, now: () => T0 + 3_600_000 })).problems.join('\n');
    expect(p).toMatch(/not a transaction from the wallet to itself/);
    expect(p).toMatch(/its input is not an EYELINE anchor/);
    expect(p).toMatch(/failed on chain \(status 0\)/);
    expect(p).toMatch(/not on Base Sepolia \(never mined, or dropped\)/);
  });

  it('an entry written after the block that pinned it is impossible', async () => {
    const dir = tmp();
    const { add } = journal(dir);
    const chain = fakeChain();
    add(T0 + 30 * 60_000); // "written" half an hour after the anchor below
    chain.clock.t = T0;
    await new Anchorer({ dir, sink: chain.sink, now: () => T0 }).tick();
    expect((await verifyAnchors({ dir, rpc: chain.rpc })).problems.join('\n')).toMatch(/#1: written at 2026-11-27T10:30:00.000Z, after the block that pinned it/);
  });

  it('only the pinned wallet counts', async () => {
    const { dir, chain } = await honest();
    const r = await verifyAnchors({ dir, rpc: chain.rpc, address: '0x3333333333333333333333333333333333333333' });
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatch(/not the wallet 0x3333/);
  });
});
