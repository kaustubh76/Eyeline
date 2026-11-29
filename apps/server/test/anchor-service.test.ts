import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adoptAnchor, ANCHORS_FILE, Anchorer, DEMO_MAGIC, parseAnchorText, readAnchors, readInflight, requestPin, snapshotDay, verifyAnchors, verifyLatest } from '../src/anchor.js';
import { AnchorService, describeAnchoring, readDemoLedger, resendDelayMs } from '../src/anchor-service.js';
import { hexUtf8 } from '../src/integrations/base-sepolia.js';
import type { WalletEnv } from '../src/integrations/coinbase-wallet.js';
import type { TelegramBot } from '../src/integrations/telegram-bot.js';
import { registerJournalBot } from '../src/journal-bot.js';
import { Journal } from '../src/journal.js';
import { fakeCdp, fakeChain, T0 } from './helpers/chain.js';

const REAL = '0xc05a000000000000000000000000000000000001';
const DEMO = '0xde70000000000000000000000000000000000002';
const DAY = '2026-11-27';
const ENV: WalletEnv = { keyId: 'k', keySecret: 's', walletSecret: 'w', anchorEveryMin: 15, anchor: 'journal', account: 'eyeline-journal', ipv4: false };
const DEMO_ENV: Partial<WalletEnv> = { anchor: 'demo', account: 'eyeline-demo' };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'eyeline-anchor-svc-'));
  dirs.push(d);
  return d;
}

/** A repo root (with the real journal at .data/journal), a throwaway journal, one chain and one clock for all. */
function world() {
  const root = tmp();
  const chain = fakeChain(REAL);
  const realDir = join(root, '.data', 'journal');
  const otherDir = join(tmp(), 'journal');
  const journal = (dir: string) => new Journal(dir, () => chain.clock.t);
  const add = (dir: string, n = 1) => {
    const j = journal(dir);
    for (let i = 0; i < n; i++) {
      chain.clock.t += 1000;
      j.append({ event: 'funding', actor: 'monitor', symbol: 'SOL', venue: 'bybit', data: { usd: 1 } });
    }
  };
  const service = (
    dir: string,
    o: { env?: Partial<WalletEnv>; mock?: boolean; pid?: number; accounts?: Record<string, string>; gate?: () => Promise<void>; caps?: { run: number; month: number }; sleep?: (ms: number) => Promise<void> } = {},
  ) =>
    new AnchorService({
      dir,
      root,
      env: { ...ENV, ...o.env },
      mock: o.mock ?? false,
      manual: true,
      cdp: async () => fakeCdp(chain, o.accounts ?? { 'eyeline-journal': REAL, 'eyeline-demo': DEMO }, { gate: o.gate }),
      rpc: chain.rpc,
      now: () => chain.clock.t,
      pid: o.pid,
      demoCaps: o.caps,
      receiptMs: 5_000,
      sleep:
        o.sleep ??
        (async (ms) => {
          chain.clock.t += ms;
        }),
    });
  const proof = (dir: string) => verifyAnchors({ dir, rpc: chain.rpc, now: () => chain.clock.t });
  return { root, chain, realDir, otherDir, journal, add, service, proof };
}

describe('AnchorService: which journal, with which wallet', () => {
  it('pins only with a key, a wallet secret, a wallet, and outside demo mode', async () => {
    const w = world();
    const reason = async (env: Partial<WalletEnv>, mock = false, dir = w.realDir) => (await w.service(dir, { env, mock }).start()).reason;
    expect(await reason({ keyId: undefined })).toMatch(/^no Coinbase key/);
    expect(await reason({ walletSecret: undefined })).toMatch(/CDP_WALLET_SECRET/);
    expect(await reason({ anchor: 'off' })).toBe('JOURNAL_ANCHOR=off');
    expect(await reason({}, true)).toMatch(/^demo mode \(EYELINE_MOCK\)/); // the real wallet never pins a demo server's journal
    expect(await reason(DEMO_ENV, false, w.otherDir)).toMatch(/only in demo mode/);
    expect(await reason(DEMO_ENV, true, w.realDir)).toMatch(/never pins the real journal/);
    expect(await reason({ anchor: 'demo', account: 'eyeline-journal' }, true, w.otherDir)).toMatch(/only with eyeline-demo/);
    expect((await w.service(w.realDir, { accounts: {} }).start()).reason).toMatch(/no wallet yet: npm run wallet:setup$/);
  });

  it("the demo wallet is never the real wallet, and a journal pinned by one wallet is never pinned by another", async () => {
    const w = world();
    w.add(w.realDir, 2);
    const real = w.service(w.realDir);
    expect((await real.start()).mode).toBe('journal');
    expect((await real.pinNow()).code).toBe('pinned');
    await real.stop();
    const demoAsReal = { mock: true, env: DEMO_ENV };
    expect((await w.service(w.otherDir, { ...demoAsReal, accounts: { 'eyeline-journal': REAL, 'eyeline-demo': REAL } }).start()).reason).toMatch(/demo account is the journal's real wallet/);
    // Even without an eyeline-journal account in the project: the real journal's first anchor names the wallet.
    expect((await w.service(join(tmp(), 'journal'), { ...demoAsReal, accounts: { 'eyeline-demo': REAL } }).start()).reason).toMatch(/real wallet/);
    w.add(w.otherDir, 1);
    writeFileSync(join(w.otherDir, ANCHORS_FILE), `${JSON.stringify({ v: 1, at: new Date(T0).toISOString(), tx: `0x${'1'.repeat(64)}`, from: DEMO, heads: [] })}\n`);
    expect((await w.service(w.otherDir).start()).reason).toBe('this journal is pinned by 0xde70…0002, not 0xc05a…0001');
  });

  it('a journal that is not the wallet\'s own never makes it send: the service steps aside, and the nonce would fail anyway', async () => {
    const w = world();
    w.add(w.realDir, 1);
    const real = w.service(w.realDir);
    await real.start();
    expect((await real.pinNow()).code).toBe('pinned');
    await real.stop();
    w.add(w.otherDir, 3);
    const st = await w.service(w.otherDir).start();
    expect(st).toMatchObject({ mode: 'off', reason: 'this wallet already pins another journal (1 transaction sent); this one stays unpinned' });
    // Below the service: an anchor numbered for that journal (nonce 0) is refused by the chain itself.
    const before = w.chain.txs.size;
    const a = new Anchorer({ dir: w.otherDir, sink: { anchor: async (text, o) => ({ tx: w.chain.send(REAL, text, { nonce: o?.nonce }), from: REAL }) }, check: async () => ({ ok: true, nonce: 0 }) });
    await expect(a.tick()).rejects.toThrow(/nonce too low/);
    expect(w.chain.txs.size).toBe(before);
  });
});

describe('AnchorService: the owner', () => {
  it('pins on schedule (never at start), when asked (asked pins a minute apart), and numbers each anchor', async () => {
    const w = world();
    w.add(w.realDir, 2);
    const s = w.service(w.realDir);
    expect(await s.start()).toMatchObject({ mode: 'journal', role: 'owner', pending: 2 });
    await s.poll();
    expect(readAnchors(w.realDir)).toHaveLength(0); // a restart (tsx watch) pins nothing: due one interval on
    w.chain.clock.t += 15 * 60_000;
    await s.poll();
    expect(readAnchors(w.realDir)).toHaveLength(1); // the scheduled pin
    w.add(w.realDir, 1);
    requestPin(w.realDir, process.pid + 1);
    await s.poll(); // a tap right after a scheduled pin is served at once (the lens waits 45 s at most)
    expect(readAnchors(w.realDir)).toHaveLength(2);
    w.add(w.realDir, 1);
    requestPin(w.realDir, process.pid + 1);
    await s.poll(); // a second tap within a minute of the first waits
    expect(readAnchors(w.realDir)).toHaveLength(2);
    w.chain.clock.t += 61_000;
    await s.poll();
    const recs = readAnchors(w.realDir);
    expect(recs).toHaveLength(3);
    expect(recs.map((r) => Number(w.chain.txs.get(r.tx)!.tx.nonce))).toEqual([0, 1, 2]);
    expect((await w.proof(w.realDir)).ok).toBe(true);
    await s.stop();
    expect(existsSync(join(w.realDir, '.anchor.lock'))).toBe(false);
  });

  it('more transactions sent than anchors listed: pinning stops, with an alarm', async () => {
    const w = world();
    w.add(w.realDir, 1);
    const s = w.service(w.realDir);
    await s.start();
    expect((await s.pinNow()).code).toBe('pinned');
    w.chain.mine(REAL, REAL, '0x'); // someone used the wallet for something else
    w.add(w.realDir, 1);
    w.chain.clock.t += 61_000;
    const r = await s.pinNow();
    expect(r).toMatchObject({ ok: false, code: 'out_of_step' });
    expect(r.detail).toMatch(/^the wallet has sent 2 transactions, this journal lists 1 anchor: pinning stopped/);
    expect(s.status().alarms.map((a) => a.reason)).toContain('the wallet has sent 2 transactions, this journal lists 1 anchor');
    expect(readAnchors(w.realDir)).toHaveLength(1);
  });

  it('fewer mined than listed: the last pin is not mined yet, so it waits (an alarm after 10 min)', async () => {
    const w = world();
    w.add(w.realDir, 1);
    const s = w.service(w.realDir);
    await s.start();
    const head = snapshotDay(w.realDir, DAY).entries[0]!.hash;
    writeFileSync(join(w.realDir, ANCHORS_FILE), `${JSON.stringify({ v: 1, at: new Date(w.chain.clock.t).toISOString(), tx: `0x${'ab'.repeat(32)}`, from: REAL, heads: [{ day: DAY, seq: 1, head }] })}\n`);
    w.add(w.realDir, 1);
    expect(await s.pinNow()).toMatchObject({ ok: false, code: 'not_mined', detail: 'the last pin is not mined yet' });
    w.chain.clock.t += 11 * 60_000;
    expect((await s.pinNow()).detail).toMatch(/^ALARM: the last pin is not mined after 1[12] min$/);
  });

  it('a send that timed out after it was mined is resent unchanged: one transaction, recorded once', async () => {
    const w = world();
    w.add(w.realDir, 2);
    const s = w.service(w.realDir);
    await s.start();
    w.chain.fail.next = 'after';
    expect(await s.pinNow()).toMatchObject({ ok: false, code: 'error' });
    expect(readAnchors(w.realDir)).toHaveLength(0);
    const inflight = readInflight(w.realDir)!;
    expect(inflight).toMatchObject({ nonce: 0, heads: [{ day: DAY, seq: 2 }] });
    w.add(w.realDir, 3); // new entries before the retry: rebuilding the text here meant a second, unrecorded transaction
    await s.poll();
    const recs = readAnchors(w.realDir);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.heads).toEqual(inflight.heads);
    expect(readInflight(w.realDir)).toBeNull();
    expect(w.chain.txs.size).toBe(1);
    w.chain.clock.t += 61_000;
    expect((await s.pinNow()).code).toBe('pinned'); // then the new entries, as transaction #1
    expect(readAnchors(w.realDir).map((r) => Number(w.chain.txs.get(r.tx)!.tx.nonce))).toEqual([0, 1]);
    expect((await w.proof(w.realDir)).ok).toBe(true);
  });

  it('an anchor that went out unrecorded (past the idempotency window) stops pinning until it is adopted', async () => {
    const w = world();
    w.add(w.realDir, 1);
    const s = w.service(w.realDir);
    await s.start();
    w.chain.fail.next = 'after';
    await s.pinNow();
    const tx = [...w.chain.txs.keys()][0]!;
    w.chain.forget(); // Coinbase no longer knows the request: every resend is refused for its nonce
    for (let i = 0; i < 4; i++) {
      w.chain.clock.t += 5 * 60_000; // failed resends back off (next poll, 30 s, 1 min, ...)
      await s.poll();
    }
    expect(s.status().alarms.map((a) => a.reason).join(' ')).toMatch(/nonce 0 was sent but not recorded: .* --adopt <tx>/);
    expect(w.chain.txs.size).toBe(1); // and nothing else went out
    await expect(adoptAnchor({ dir: w.realDir, rpc: w.chain.rpc, tx: w.chain.mine(REAL, REAL, '0x'), address: REAL })).rejects.toThrow(/not the anchor that was in flight/);
    const rec = await adoptAnchor({ dir: w.realDir, rpc: w.chain.rpc, tx, address: REAL });
    expect(rec.heads).toEqual([expect.objectContaining({ day: DAY, seq: 1 })]);
    expect(readInflight(w.realDir)).toBeNull();
    await s.poll();
    expect(s.status().alarms.filter((a) => /not recorded/.test(a.reason))).toEqual([]);
  });

  it("just after midnight, a tap pins yesterday's last entries, though nothing is written today yet", async () => {
    const w = world();
    w.chain.clock.t = Date.parse('2026-11-27T23:50:00Z');
    w.add(w.realDir, 2);
    const s = w.service(w.realDir);
    await s.start();
    expect((await s.pinNow()).code).toBe('pinned'); // 2026-11-27 #2
    w.chain.clock.t = Date.parse('2026-11-27T23:59:00Z');
    w.add(w.realDir, 1); // #3, after the day's last pin
    w.chain.clock.t = Date.parse('2026-11-28T00:02:00Z');
    expect(s.status()).toMatchObject({ today: { day: '2026-11-28', entries: 0, pinned: 0 }, pending: 1, next: [{ day: DAY, seq: 3 }] });
    const r = await s.pinNow();
    expect(r).toMatchObject({ ok: true, code: 'pinned' });
    expect(r.record!.heads).toEqual([expect.objectContaining({ day: DAY, seq: 3 })]);
    expect(s.status()).toMatchObject({ pending: 0, next: [] });
    expect(await s.pinNow()).toMatchObject({ ok: false, code: 'nothing_new', detail: 'no entries today' });
    expect((await w.proof(w.realDir)).ok).toBe(true);
  });

  it('gas: a faucet claim under 0.00005 ETH, at most hourly, even when the last fee was tiny', async () => {
    const w = world();
    w.add(w.realDir, 1);
    const s = w.service(w.realDir);
    await s.start();
    w.chain.gas.balance = 10_000_000_000_000n; // 0.00001 ETH: 65 anchors at 1.5e-7, 4 at the 2.3e-6 seen in a spike
    await s.poll(); // nothing due, nothing asked: the gas check
    await vi.waitFor(() => expect(w.chain.gas.claims).toBe(1));
    w.chain.gas.balance = 10_000_000_000_000n;
    w.chain.clock.t += 11 * 60_000;
    await s.poll();
    await new Promise((r) => setTimeout(r, 20));
    expect(w.chain.gas.claims).toBe(1); // claimed 11 min ago: not again within the hour
    w.chain.clock.t += 50 * 60_000;
    await s.poll(); // the scheduled pin (which sets the last fee) takes this poll
    expect(readAnchors(w.realDir)).toHaveLength(1);
    w.chain.clock.t += 5_000;
    await s.poll();
    await vi.waitFor(() => expect(w.chain.gas.claims).toBe(2));
  });

  it('a send refused for gas: the faucet claims at the next quiet poll, and the request is resent with backoff, not every 5 s', async () => {
    const w = world();
    w.add(w.realDir, 1);
    let broke = true;
    let attempts = 0;
    const s = w.service(w.realDir, {
      gate: async () => {
        attempts++;
        if (broke) throw new Error('insufficient funds for gas * price + value: balance 0');
      },
    });
    await s.start();
    w.chain.gas.balance = 10n ** 15n; // 0.001 ETH, above the floor: the chain's "no" is what counts
    expect(await s.pinNow()).toMatchObject({ ok: false, code: 'no_gas' });
    expect(s.status().inflight).toEqual([expect.objectContaining({ day: DAY, seq: 1 })]);
    await s.poll(); // the first resend: at the next poll
    expect(attempts).toBe(2);
    const t0 = w.chain.clock.t;
    await s.poll(); // backing off now: the faucet's turn
    await vi.waitFor(() => expect(w.chain.gas.claims).toBe(1));
    for (const dt of [5_000, 10_000, 15_000, 20_000, 25_000]) {
      w.chain.clock.t = Math.max(w.chain.clock.t, t0 + dt);
      await s.poll();
    }
    expect(attempts).toBe(2); // 25 s of polls, no resend
    w.chain.clock.t = t0 + 35_000;
    await s.poll();
    expect(attempts).toBe(3); // 30 s on
    broke = false;
    w.chain.clock.t += 61_000;
    await s.poll();
    expect(attempts).toBe(4); // a minute after that, and the faucet has paid for it
    expect(readAnchors(w.realDir)).toHaveLength(1);
    expect(readInflight(w.realDir)).toBeNull();
    expect((await w.proof(w.realDir)).ok).toBe(true);
    // The whole schedule: next poll, 30 s, 1, 2, 4, 8 min, then every 15 min at most.
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => resendDelayMs(n) / 1000)).toEqual([0, 30, 60, 120, 240, 480, 900, 900]);
  });

  it("the cadence stretches so the month's budget lasts the month", async () => {
    const w = world();
    w.add(w.realDir, 1);
    // 1,490 anchors already this month: 10 left, with 12 h to go.
    const recs = Array.from({ length: 1490 }, (_, i) => JSON.stringify({ v: 1, at: '2026-11-02T00:00:00.000Z', tx: `0x${i.toString(16).padStart(64, '0')}`, from: REAL, heads: [] }));
    writeFileSync(join(w.realDir, ANCHORS_FILE), `${recs.join('\n')}\n`);
    w.chain.clock.t = Date.parse('2026-11-30T12:00:00Z');
    const s = w.service(w.realDir);
    const st = await s.start();
    expect(st).toMatchObject({ mode: 'journal', everyMin: 72 });
    expect(describeAnchoring(st)).toMatch(/every 72 min when it changed$/);
  });

  it('stop() waits for a send in flight and records it before letting go of the lock', async () => {
    const w = world();
    w.add(w.realDir, 1);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = w.service(w.realDir, { gate: () => gate });
    await s.start();
    const pin = s.pinNow();
    await new Promise((r) => setTimeout(r, 20));
    let stopped = false;
    const stop = s.stop().then(() => {
      stopped = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    release();
    await stop;
    expect(readAnchors(w.realDir)).toHaveLength(1);
    expect(existsSync(join(w.realDir, '.anchor.lock'))).toBe(false);
    expect((await pin).code).toBe('pinned');
  });
});

describe('AnchorService: following the process that pins', () => {
  it('a follower asks the owner, which pins within seconds', async () => {
    const w = world();
    w.add(w.realDir, 2);
    const owner = w.service(w.realDir);
    await owner.start();
    const follower = w.service(w.realDir, {
      pid: process.pid + 1,
      sleep: async (ms) => {
        w.chain.clock.t += ms;
        await owner.poll();
      },
    });
    expect((await follower.start()).role).toBe('follower');
    expect(await follower.pinNow()).toMatchObject({ ok: true, code: 'pinned' });
    expect(readAnchors(w.realDir)).toHaveLength(1);
    await owner.stop();
  });

  it("a follower's tap after midnight asks for yesterday's tail, and waits for the pin that covers it", async () => {
    const w = world();
    w.chain.clock.t = Date.parse('2026-11-27T23:58:00Z');
    w.add(w.realDir, 2);
    const owner = w.service(w.realDir);
    await owner.start();
    const follower = w.service(w.realDir, {
      pid: process.pid + 1,
      sleep: async (ms) => {
        w.chain.clock.t += ms;
        await owner.poll();
      },
    });
    expect((await follower.start()).role).toBe('follower');
    w.chain.clock.t = Date.parse('2026-11-28T00:01:00Z');
    await owner.poll(); // the owner's heartbeat goes on
    const r = await follower.pinNow();
    expect(r).toMatchObject({ ok: true, code: 'pinned' });
    expect(r.record!.heads).toEqual([expect.objectContaining({ day: DAY, seq: 2 })]);
    await owner.stop();
  });

  it('an owner that stopped answering: the lens says for how long (an "older version" is only a v1 lock)', async () => {
    const w = world();
    w.add(w.realDir, 1);
    mkdirSync(w.realDir, { recursive: true });
    const beat = new Date(w.chain.clock.t - 120_000).toISOString();
    writeFileSync(join(w.realDir, '.anchor.lock'), JSON.stringify({ pid: process.pid, v: 2, everyMin: 15, startedAt: beat, beat }));
    const f = w.service(w.realDir, { pid: process.pid + 1 });
    expect((await f.start()).role).toBe('follower');
    const r = await f.pinNow();
    expect(r).toMatchObject({ ok: false, code: 'no_answer' });
    expect(r.detail).toBe(`pid ${process.pid} pins this journal but hasn't answered for 120 s (busy or stopped)`);
  });

  it('a tap takes over at once from an owner that died, and pins', async () => {
    const w = world();
    w.add(w.realDir, 1);
    mkdirSync(w.realDir, { recursive: true });
    const lock = join(w.realDir, '.anchor.lock');
    const at = new Date(w.chain.clock.t).toISOString();
    writeFileSync(lock, JSON.stringify({ pid: process.pid, v: 2, everyMin: 15, startedAt: at, beat: at }));
    const f = w.service(w.realDir, { pid: process.pid + 1 });
    expect((await f.start()).role).toBe('follower');
    writeFileSync(lock, JSON.stringify({ pid: 2 ** 30, v: 2, everyMin: 15, startedAt: at, beat: at })); // the watcher died
    expect(await f.pinNow()).toMatchObject({ ok: true, code: 'pinned' });
    expect(f.status().role).toBe('owner');
    await f.stop();
  });

  it('an older watcher (a v1 lock) takes no requests: the lens says so at once', async () => {
    const w = world();
    w.add(w.realDir, 1);
    mkdirSync(w.realDir, { recursive: true });
    writeFileSync(join(w.realDir, '.anchor.lock'), JSON.stringify({ pid: process.pid, startedAt: new Date(T0).toISOString() }));
    const f = w.service(w.realDir, { pid: process.pid + 1 });
    expect((await f.start()).role).toBe('follower');
    const r = await f.pinNow();
    expect(r).toMatchObject({ ok: false, code: 'no_answer' });
    expect(r.detail).toMatch(/older version/);
    expect(existsSync(join(w.realDir, '.anchor.request'))).toBe(false);
  });
});

describe('the demo wallet', () => {
  it('pins a throwaway journal only on a tap, as eyeline-demo/1, which the real proof rejects', async () => {
    const w = world();
    w.add(w.realDir, 1);
    const real = w.service(w.realDir);
    await real.start();
    await real.pinNow();
    await real.stop();
    w.add(w.otherDir, 4);
    const demo = w.service(w.otherDir, { mock: true, env: DEMO_ENV });
    expect(await demo.start()).toMatchObject({ mode: 'demo', role: 'owner', address: DEMO });
    await demo.poll();
    w.chain.clock.t += 60 * 60_000;
    await demo.poll();
    expect(readAnchors(w.otherDir)).toHaveLength(0); // never on a schedule
    const r = await demo.pinNow();
    expect(r).toMatchObject({ ok: true, code: 'pinned' });
    expect(r.record!.from).toBe(DEMO);
    const text = hexUtf8(w.chain.txs.get(r.record!.tx)!.tx.input);
    expect(text.startsWith(`${DEMO_MAGIC} `)).toBe(true);
    expect(parseAnchorText(text)).toBeNull();
    expect(parseAnchorText(text, DEMO_MAGIC)).not.toBeNull();
    const demoProof = await verifyAnchors({ dir: w.otherDir, rpc: w.chain.rpc, demo: true, refuse: [REAL] });
    expect(demoProof.ok).toBe(true);
    expect(demoProof.notes.join(' ')).toMatch(/is not checked/);
    const asReal = await verifyAnchors({ dir: w.otherDir, rpc: w.chain.rpc });
    expect(asReal.problems.join(' ')).toMatch(/not an EYELINE anchor/);
    // The real wallet's history is untouched: still exactly its one anchor.
    expect((await w.proof(w.realDir)).ok).toBe(true);
    // A demo proof refuses the real wallet's journal outright.
    expect((await verifyAnchors({ dir: w.realDir, rpc: w.chain.rpc, demo: true, refuse: [REAL] })).problems.join(' ')).toMatch(/the journal's real wallet/);
  });

  it('demo limits hold across runs: per run, and per month in <root>/.data/anchor-demo.json', async () => {
    const w = world();
    const run = async () => {
      const dir = join(tmp(), 'journal');
      w.add(dir, 1);
      const s = w.service(dir, { mock: true, env: DEMO_ENV, caps: { run: 1, month: 2 } });
      await s.start();
      return s;
    };
    const a = await run();
    expect((await a.pinNow()).code).toBe('pinned');
    w.add(a.dir, 1);
    w.chain.clock.t += 61_000;
    expect((await a.pinNow()).code).toBe('demo_limit');
    expect((await (await run()).pinNow()).code).toBe('pinned');
    const r = await (await run()).pinNow();
    expect(r).toMatchObject({ code: 'demo_limit', detail: 'demo limit: 2 pins this month' });
    expect(readDemoLedger(w.root, w.chain.clock.t).count).toBe(2);
  });
});

describe('status, the quick check and Telegram', () => {
  it('status(): what the lens shows, from the files and the chain', async () => {
    const w = world();
    w.add(w.realDir, 3);
    const s = w.service(w.realDir);
    expect(await s.start()).toMatchObject({ mode: 'journal', role: 'owner', today: { day: DAY, entries: 3, pinned: 0, chainOk: true }, pending: 3, everyMin: 15 });
    const r = await s.pinNow();
    const st = s.status();
    expect(st).toMatchObject({ today: { entries: 3, pinned: 3 }, pending: 0, alarms: [], budget: { used: 1 } });
    expect(st.last).toMatchObject({ tx: r.record!.tx, block: r.block });
    expect(await s.pinNow()).toMatchObject({ ok: false, code: 'nothing_new' });
    // A pinned entry rewritten: an alarm (and the day is never pinned again).
    const file = join(w.realDir, `${DAY}.jsonl`);
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const e = JSON.parse(lines[0]!) as { data: { usd: number } };
    e.data.usd = 999;
    lines[0] = JSON.stringify(e);
    writeFileSync(file, `${lines.join('\n')}\n`);
    expect(s.status().alarms[0]?.reason).toMatch(/no longer|chain breaks/);
  });

  it('verifyLatest: the newest anchor on chain against the journal, and nothing else sent', async () => {
    const w = world();
    w.add(w.realDir, 2);
    const s = w.service(w.realDir);
    await s.start();
    await s.pinNow();
    const ok = await verifyLatest({ dir: w.realDir, rpc: w.chain.rpc });
    expect(ok).toMatchObject({ ok: true, records: 1, sent: 1 });
    expect(ok.latest?.heads[0]).toMatchObject({ day: DAY, seq: 2 });
    w.chain.mine(REAL, REAL, '0x');
    const bad = await verifyLatest({ dir: w.realDir, rpc: w.chain.rpc });
    expect(bad.ok).toBe(false);
    expect(bad.problems).toContain('the wallet has sent 2 transactions; 1 is a listed anchor');
  });

  it('Telegram: /proof answers at once and sends what the chain says; /journal carries the pin', async () => {
    const w = world();
    w.add(w.realDir, 2);
    const s = w.service(w.realDir);
    await s.start();
    await s.pinNow();
    const commands = new Map<string, (args: string) => Promise<string | void>>();
    const sent: string[] = [];
    const captions: string[] = [];
    const bot = {
      onCommand: (n: string, h: (args: string) => Promise<string | void>) => commands.set(n, h),
      send: async (text: string) => (sent.push(text), 1),
      sendDocument: async (_name: string, _csv: string, caption?: string) => void captions.push(caption ?? ''),
    } as unknown as TelegramBot;
    registerJournalBot(bot, w.journal(w.realDir), s, { log: () => undefined, rpc: w.chain.rpc });
    expect(await commands.get('proof')!('')).toBeUndefined();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[0]).toMatch(/^Checking the journal against Base Sepolia/);
    expect(sent[1]).toMatch(/Journal proof: OK/);
    expect(sent[1]).toMatch(/1 is a listed anchor, nothing else/);
    await commands.get('journal')!('');
    expect(captions[0]).toMatch(/Pinned on Base Sepolia \(testnet\) by EYELINE's Coinbase wallet: today's entries 1-2 pinned, latest <a href="https:\/\/sepolia\.basescan\.org\/tx\/0x[0-9a-f]+">block 1,000<\/a>\./);
  });

  it("Telegram: when Base Sepolia can't be reached, /proof says so instead of going quiet", async () => {
    const w = world();
    w.add(w.realDir, 1);
    const s = w.service(w.realDir);
    await s.start();
    await s.pinNow();
    const commands = new Map<string, (args: string) => Promise<string | void>>();
    const sent: string[] = [];
    const bot = {
      onCommand: (n: string, h: (args: string) => Promise<string | void>) => commands.set(n, h),
      send: async (text: string) => (sent.push(text), 1),
      sendDocument: async () => undefined,
    } as unknown as TelegramBot;
    const down = {
      call: async () => {
        throw new Error('fetch failed');
      },
    };
    registerJournalBot(bot, w.journal(w.realDir), s, { log: () => undefined, rpc: down });
    expect(await commands.get('proof')!('')).toBeUndefined();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[0]).toMatch(/^Checking the journal against Base Sepolia/);
    expect(sent[1]).toMatch(/^Couldn't reach Base Sepolia \(fetch failed\)\. .*try \/proof again in a minute\.$/);
  });
});
