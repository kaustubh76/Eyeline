import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANCHORS_FILE,
  Anchorer,
  anchorText,
  latestAnchor,
  parseAnchorText,
  pendingHeads,
  readAnchors,
  releaseAnchorLock,
  snapshotDay,
  snapshotDays,
  takeAnchorLock,
  verifyAnchors,
  type AnchorSink,
} from '../src/anchor.js';
import { utf8Hex, type Rpc, type RpcBlock, type RpcReceipt, type RpcTx } from '../src/integrations/base-sepolia.js';
import { Journal, verifyLines, type JournalInput } from '../src/journal.js';

const WALLET = '0x1111111111111111111111111111111111111111';
const T0 = Date.parse('2026-11-27T10:00:00Z');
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

/** Base Sepolia in memory: the sink "mines" each anchor at the chain's clock; the RPC answers like a node. */
function fakeChain(address = WALLET) {
  const clock = { t: T0 };
  const txs = new Map<string, { tx: RpcTx; receipt: RpcReceipt | null; block: RpcBlock }>();
  const nonces = new Map<string, number>();
  let height = 1000;
  const mine = (from: string, to: string, input: string, o: { status?: string; value?: string } = {}) => {
    const nonce = nonces.get(from.toLowerCase()) ?? 0;
    nonces.set(from.toLowerCase(), nonce + 1);
    const hash = `0x${createHash('sha256').update(`${from}:${nonce}:${height}:${input}`).digest('hex')}`;
    const n = `0x${(height++).toString(16)}`;
    const block = { number: n, timestamp: `0x${Math.floor(clock.t / 1000).toString(16)}` };
    const tx: RpcTx = { hash, from, to, value: o.value ?? '0x0', input, nonce: `0x${nonce.toString(16)}`, blockNumber: n, chainId: '0x14a34' };
    txs.set(hash, { tx, receipt: { status: o.status ?? '0x1', blockNumber: n, gasUsed: '0x5a3c', effectiveGasPrice: '0xf4240' }, block });
    return hash;
  };
  const sink: AnchorSink = {
    async anchor(text: string) {
      return { tx: mine(address, address, utf8Hex(text)), from: address };
    },
  };
  const rpc: Rpc = {
    async call<T>(method: string, params: unknown[]): Promise<T> {
      const p0 = params[0] as string;
      if (method === 'eth_getTransactionByHash') return (txs.get(p0)?.tx ?? null) as T;
      if (method === 'eth_getTransactionReceipt') return (txs.get(p0)?.receipt ?? null) as T;
      if (method === 'eth_getBlockByNumber') return [...txs.values()].find((x) => x.block.number === p0)!.block as T;
      if (method === 'eth_getTransactionCount') return `0x${(nonces.get(p0.toLowerCase()) ?? 0).toString(16)}` as T;
      throw new Error(`unexpected ${method}`);
    },
  };
  return { clock, sink, rpc, txs, mine };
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
    ({ pending } = pendingHeads(snapshotDays(dir), [rec]));
    expect(pending.map((h) => `${h.day}#${h.seq}`)).toEqual(['2026-11-26#3', '2026-11-27#1']); // one transaction covers both days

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
    expect(takeAnchorLock(dir, process.pid + 1)).toEqual({ ok: false, heldBy: process.pid }); // the holder is alive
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
