/**
 * Journal anchors: the decision journal's head hashes, pinned on Base Sepolia
 * (a testnet) by EYELINE's Coinbase wallet, so the record is dated, not only
 * chained. A local hash chain catches an edited line, but anyone can regenerate
 * a whole day's chain; an anchor in a public block cannot be moved.
 *
 * What an anchor proves: entries 1..N of that day existed, exactly as they are
 * now, no later than the block's time. It does NOT prove that the journal is
 * complete or true, it says nothing about entries after the last anchor, and it
 * dates when an entry was written (`at`), not when the event it describes
 * happened (`data.at`, e.g. a liquidation booked hours later).
 *
 * The record of anchors (`anchors.jsonl`, next to the day files) is checked
 * against the chain, never trusted: `verifyAnchors` requires every transaction
 * the wallet has ever sent to be a listed anchor, so an inconvenient anchor
 * can't be dropped from the record and a rewritten day re-anchored instead.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyLines, type JournalEntry } from './journal.js';
import { CHAIN_ID, hexUtf8, sentCount, txUrl, type Rpc, type RpcBlock, type RpcReceipt, type RpcTx } from './integrations/base-sepolia.js';

export const ANCHORS_FILE = 'anchors.jsonl';
const LOCK_FILE = '.anchor.lock';
const INFLIGHT_FILE = '.anchor.inflight';
const REQUEST_FILE = '.anchor.request';
export const MAGIC = 'eyeline-journal/1';
/** Demo anchors (the simulator's and e2e runs' throwaway journals): the real proof never accepts them. */
export const DEMO_MAGIC = 'eyeline-demo/1';
/** Anchors per calendar month: 3 billed operations each (send 2, policy check 1) = 4,500 of the 5,000 free. */
export const MONTHLY_BUDGET = 1500;
/** Clock skew tolerated between the journal's machine and the block producer. */
const SKEW_MS = 120_000;
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

export interface Head {
  day: string;
  seq: number;
  head: string;
}

export interface AnchorRecord {
  v: 1;
  /** When the transaction was handed to Coinbase (the block time is read from the chain). */
  at: string;
  tx: string;
  from: string;
  heads: Head[];
}

/* -------------------------------- the text -------------------------------- */

/** `eyeline-journal/1 2026-11-26:62:<sha256> 2026-11-27:35:<sha256>`, readable as UTF-8 on BaseScan. */
export function anchorText(heads: Head[], magic = MAGIC): string {
  return [magic, ...heads.map((h) => `${h.day}:${h.seq}:${h.head}`)].join(' ');
}

const HEAD_RE = /^(\d{4}-\d{2}-\d{2}):([1-9]\d{0,8}):([0-9a-f]{64})$/;

/** Strict: the magic, then one or more heads with days strictly increasing. Anything else is not an anchor. */
export function parseAnchorText(text: string, magic = MAGIC): Head[] | null {
  const parts = text.split(' ');
  if (parts[0] !== magic || parts.length < 2) return null;
  const heads: Head[] = [];
  for (const p of parts.slice(1)) {
    const m = HEAD_RE.exec(p);
    if (!m) return null;
    const prev = heads.at(-1);
    if (prev && m[1]! <= prev.day) return null;
    heads.push({ day: m[1]!, seq: Number(m[2]), head: m[3]! });
  }
  return heads;
}

/* -------------------------------- reading --------------------------------- */

export interface DaySnapshot {
  day: string;
  /** The entries whose chain verifies, in order (entry #n is entries[n - 1]). */
  entries: JournalEntry[];
  seq: number;
  head?: string;
  /** Where the chain breaks, if it does; only the part before is used. */
  broken?: { line: number; reason: string };
}

/** Complete lines only: a write in progress (no trailing newline yet) is not read. */
function completeLines(raw: string): string[] {
  return raw
    .slice(0, raw.lastIndexOf('\n') + 1)
    .split('\n')
    .filter((l) => l.trim());
}

export function snapshotDay(dir: string, day: string): DaySnapshot {
  const lines = completeLines(readFileSync(join(dir, `${day}.jsonl`), 'utf8'));
  const v = verifyLines(day, lines);
  const good = v.ok ? lines : lines.slice(0, Math.max(0, (v.brokenAtLine ?? 1) - 1));
  const entries = good.map((l) => JSON.parse(l) as JournalEntry);
  return { day, entries, seq: entries.length, head: entries.at(-1)?.hash, ...(v.ok ? {} : { broken: { line: v.brokenAtLine ?? 0, reason: v.reason ?? 'broken' } }) };
}

export function snapshotDays(dir: string): DaySnapshot[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => DAY_FILE.test(f))
    .map((f) => f.slice(0, 10))
    .sort()
    .map((day) => snapshotDay(dir, day));
}

export function readAnchors(dir: string): AnchorRecord[] {
  const f = join(dir, ANCHORS_FILE);
  if (!existsSync(f)) return [];
  const seen = new Set<string>();
  const out: AnchorRecord[] = [];
  for (const l of completeLines(readFileSync(f, 'utf8'))) {
    const r = JSON.parse(l) as AnchorRecord;
    if (seen.has(r.tx)) continue; // the same request retried: one transaction
    seen.add(r.tx);
    out.push(r);
  }
  return out;
}

export function anchorsThisMonth(records: AnchorRecord[], now: number): number {
  const month = new Date(now).toISOString().slice(0, 7);
  return records.filter((r) => r.at.startsWith(month)).length;
}

/**
 * Minutes between scheduled anchors: `everyMin` (JOURNAL_ANCHOR_MIN), stretched
 * when the month's budget would otherwise run out before the month does. A
 * journal that changes all the time is then pinned every ~30 min all month,
 * instead of every 15 min until the 16th and then not at all. With the budget
 * used up: the minutes until the next month starts.
 */
export function paceMin(records: AnchorRecord[], now: number, everyMin: number, budget = MONTHLY_BUDGET): number {
  const d = new Date(now);
  const minutesLeft = (Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - now) / 60_000;
  const left = budget - anchorsThisMonth(records, now);
  if (left <= 0) return Math.max(1, Math.ceil(minutesLeft));
  return Math.max(everyMin, Math.ceil(minutesLeft / left));
}

/** The newest anchor, for a status line on the lens or in Telegram. */
export function latestAnchor(dir: string): (AnchorRecord & { url: string }) | null {
  const r = readAnchors(dir).at(-1);
  return r ? { ...r, url: txUrl(r.tx) } : null;
}

/* ------------------------------- what's new -------------------------------- */

export interface Alarm {
  day: string;
  reason: string;
}

/**
 * Which days have entries newer than their last anchor, and which days no
 * longer match an anchor already made (a rewritten or shortened file). A day
 * with an alarm is never re-anchored: that would pin the rewrite. `newer`
 * counts the entries after each day's last anchor, every day together (just
 * after midnight, yesterday's last entries are still waiting).
 */
export function pendingHeads(snaps: DaySnapshot[], records: AnchorRecord[]): { pending: Head[]; alarms: Alarm[]; newer: number } {
  const pins = new Map<string, Map<number, string>>();
  for (const r of records) {
    for (const h of r.heads) {
      const m = pins.get(h.day) ?? new Map<number, string>();
      m.set(h.seq, h.head);
      pins.set(h.day, m);
    }
  }
  const pending: Head[] = [];
  const alarms: Alarm[] = [];
  let newer = 0;
  for (const s of snaps) {
    const p = pins.get(s.day);
    let rewritten = false;
    for (const [seq, head] of [...(p ?? [])].sort((a, b) => a[0] - b[0])) {
      const e = s.entries[seq - 1];
      if (!e) {
        alarms.push({ day: s.day, reason: `entry #${seq} was anchored but is no longer in the verified file` });
        rewritten = true;
        break;
      }
      if (e.hash !== head) {
        alarms.push({ day: s.day, reason: `entry #${seq} no longer matches its anchor (the day was rewritten)` });
        rewritten = true;
        break;
      }
    }
    if (s.broken) alarms.push({ day: s.day, reason: `chain breaks at line ${s.broken.line} (${s.broken.reason}); only the part before it is anchored` });
    if (rewritten || !s.seq || !s.head) continue;
    const top = p ? Math.max(...p.keys()) : 0;
    if (s.seq > top) {
      pending.push({ day: s.day, seq: s.seq, head: s.head });
      newer += s.seq - top;
    }
  }
  return { pending, alarms, newer };
}

/* -------------------------------- anchoring -------------------------------- */

export interface AnchorSink {
  anchor(text: string, o?: { nonce?: number }): Promise<{ tx: string; from: string }>;
}

/** The wallet's state, checked right before a new anchor is sent (see AnchorService). */
export type SendCheck = { ok: true; nonce?: number } | { ok: false; code: string; reason: string };

export interface TickResult {
  sent?: AnchorRecord;
  /** `sent` was a request already handed to Coinbase before, resent exactly. */
  resent?: boolean;
  code: 'sent' | 'nothing_new' | 'budget' | 'refused';
  /** The check's code when refused (e.g. out_of_step, not_mined, demo_limit). */
  refusal?: string;
  reason: string;
  alarms: Alarm[];
}

/**
 * An anchor handed to Coinbase but not recorded yet. Written before the send,
 * removed once the record is: a retry (even after a crash) resends exactly this
 * request, so its idempotency key returns the same transaction instead of a
 * second one that would never be recorded.
 */
export interface Inflight {
  v: 1;
  at: string;
  text: string;
  heads: Head[];
  nonce?: number;
}

export function readInflight(dir: string): Inflight | null {
  try {
    return JSON.parse(readFileSync(join(dir, INFLIGHT_FILE), 'utf8')) as Inflight;
  } catch {
    return null;
  }
}

function clearInflight(dir: string): void {
  try {
    unlinkSync(join(dir, INFLIGHT_FILE));
  } catch {
    /* gone already */
  }
}

/** Write-then-rename: a reader never sees half a file. */
function writeAtomic(p: string, data: string): void {
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, p);
}

function appendRecord(dir: string, r: AnchorRecord): AnchorRecord {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, ANCHORS_FILE), `${JSON.stringify(r)}\n`);
  clearInflight(dir);
  return r;
}

const listHeads = (heads: Head[]) => heads.map((h) => `${h.day} #${h.seq}`).join(', ');

export class Anchorer {
  constructor(
    private readonly o: {
      dir: string;
      sink: AnchorSink;
      now?: () => number;
      budget?: number;
      log?: (m: string) => void;
      /** MAGIC for the journal, DEMO_MAGIC for a demo wallet. */
      magic?: string;
      /** Must pass before a new anchor is sent; its nonce (if any) goes into the transaction. */
      check?: (records: AnchorRecord[]) => Promise<SendCheck>;
    },
  ) {}

  /**
   * One transaction for every day with new entries, or none. A request still in
   * flight goes first, exactly as it was. The record is written as soon as
   * Coinbase returns the hash.
   */
  async tick(): Promise<TickResult> {
    const now = this.o.now?.() ?? Date.now();
    const dir = this.o.dir;
    const records = readAnchors(dir);
    const { pending, alarms } = pendingHeads(snapshotDays(dir), records);
    for (const a of alarms) this.o.log?.(`ALARM ${a.day}: ${a.reason}`);
    const inflight = readInflight(dir);
    if (inflight) {
      const { tx, from } = await this.o.sink.anchor(inflight.text, inflight.nonce !== undefined ? { nonce: inflight.nonce } : {});
      const sent = appendRecord(dir, { v: 1, at: inflight.at, tx, from, heads: inflight.heads });
      return { sent, resent: true, code: 'sent', reason: `anchored ${listHeads(inflight.heads)} (the request in flight, resent unchanged)`, alarms };
    }
    if (!pending.length) return { code: 'nothing_new', reason: 'nothing new to anchor', alarms };
    const budget = this.o.budget ?? MONTHLY_BUDGET;
    const used = anchorsThisMonth(records, now);
    if (used >= budget) return { code: 'budget', reason: `paused: ${used}/${budget} anchors this month (stays inside Coinbase's free tier)`, alarms };
    const check = (await this.o.check?.(records)) ?? { ok: true };
    if (!check.ok) return { code: 'refused', refusal: check.code, reason: check.reason, alarms };
    const text = anchorText(pending, this.o.magic);
    const nonce = check.nonce;
    const inf: Inflight = { v: 1, at: new Date(now).toISOString(), text, heads: pending, ...(nonce !== undefined ? { nonce } : {}) };
    mkdirSync(dir, { recursive: true });
    writeAtomic(join(dir, INFLIGHT_FILE), JSON.stringify(inf));
    const { tx, from } = await this.o.sink.anchor(text, nonce !== undefined ? { nonce } : {});
    const sent = appendRecord(dir, { v: 1, at: inf.at, tx, from, heads: pending });
    return { sent, code: 'sent', reason: `anchored ${listHeads(pending)}`, alarms };
  }
}

/* --------------------------- one owner per journal --------------------------- */

/** `v: 2` holders beat every few seconds and take pin requests; a v1 holder (an older watcher) does neither. */
export interface AnchorLock {
  pid: number;
  v?: number;
  startedAt?: string;
  everyMin?: number;
  beat?: string;
}

export function readAnchorLock(dir: string): AnchorLock | null {
  try {
    return JSON.parse(readFileSync(join(dir, LOCK_FILE), 'utf8')) as AnchorLock;
  } catch {
    return null;
  }
}

/** One anchoring process per journal: a second one would only race the first. */
export function takeAnchorLock(dir: string, pid = process.pid, o: { everyMin?: number; now?: () => number } = {}): { ok: true } | { ok: false; heldBy: number; lock: AnchorLock | null } {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, LOCK_FILE);
  const at = new Date(o.now?.() ?? Date.now()).toISOString();
  const mine = JSON.stringify({ pid, v: 2, startedAt: at, everyMin: o.everyMin, beat: at } satisfies AnchorLock);
  try {
    writeFileSync(p, mine, { flag: 'wx' });
    return { ok: true };
  } catch {
    const held = readAnchorLock(dir);
    if (held && held.pid !== pid && alive(held.pid)) return { ok: false, heldBy: held.pid, lock: held };
    // A dead holder (or an unreadable lock): replace it whole, then make sure it is ours.
    writeAtomic(p, mine);
    const now = readAnchorLock(dir);
    if (now?.pid !== pid) return { ok: false, heldBy: now?.pid ?? 0, lock: now };
    return { ok: true };
  }
}

/** The owner's heartbeat: false when the lock is no longer this process's (then it stops pinning). */
export function beatAnchorLock(dir: string, pid = process.pid, now = Date.now()): boolean {
  const held = readAnchorLock(dir);
  if (!held || held.pid !== pid) return false;
  writeAtomic(join(dir, LOCK_FILE), JSON.stringify({ ...held, v: 2, beat: new Date(now).toISOString() }));
  return true;
}

/** "Pin now", from a process that doesn't own the journal's pins (a tap on another server's lens). Only ever means that. */
export function requestPin(dir: string, pid = process.pid, now = Date.now()): void {
  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, REQUEST_FILE), JSON.stringify({ pid, at: new Date(now).toISOString() }));
}

export function pinRequested(dir: string): boolean {
  return existsSync(join(dir, REQUEST_FILE));
}

export function clearPinRequest(dir: string): void {
  try {
    unlinkSync(join(dir, REQUEST_FILE));
  } catch {
    /* gone already */
  }
}

export function releaseAnchorLock(dir: string, pid = process.pid): void {
  const p = join(dir, LOCK_FILE);
  try {
    if ((JSON.parse(readFileSync(p, 'utf8')) as { pid: number }).pid === pid) unlinkSync(p);
  } catch {
    /* gone already */
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/* --------------------------------- proof ---------------------------------- */

export interface DayProof {
  day: string;
  entries: number;
  /** Entries 1..anchored are pinned. */
  anchored: number;
  /** Longest an entry waited between being written and its first anchor. */
  maxWaitMin?: number;
  firstAnchor?: string;
  /** Entries written after the last anchor (not pinned yet). */
  tail: number;
}

export interface ProofReport {
  ok: boolean;
  address?: string;
  anchors: { tx: string; url: string; block: number; time: string; heads: Head[] }[];
  days: DayProof[];
  problems: string[];
  notes: string[];
}

const shortHash = (h: string) => `${h.slice(0, 10)}…`;

/** Reads in flight at once while the proof fetches its anchors (public nodes throttle bursts). */
const FETCH_CONCURRENCY = 8;

/** `f` over `items`, at most `limit` at a time, results in order; the first failure rejects once the rest have settled. */
async function mapLimit<T, R>(items: T[], limit: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failure: { e: unknown } | null = null;
  const worker = async () => {
    while (next < items.length && !failure) {
      const i = next++;
      try {
        out[i] = await f(items[i]!);
      } catch (e) {
        failure ??= { e };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw (failure as { e: unknown }).e;
  return out;
}

type Fetched = { tx: RpcTx | null; receipt: RpcReceipt | null; block: RpcBlock | null } | null;

/**
 * Each anchor's transaction, receipt and block (null: not from `address`).
 * With batches: three rounds of JSON-RPC batches (about 1 s per 20 calls on a
 * public node); without, several single calls at a time.
 */
async function fetchAnchors(records: AnchorRecord[], address: string, rpc: Rpc): Promise<Fetched[]> {
  const ours = records.map((r) => r.from.toLowerCase() === address);
  if (!rpc.batch) {
    return mapLimit(records, FETCH_CONCURRENCY, async (r) => {
      if (r.from.toLowerCase() !== address) return null;
      const tx = await rpc.call<RpcTx | null>('eth_getTransactionByHash', [r.tx]);
      if (!tx) return { tx, receipt: null, block: null };
      const receipt = await rpc.call<RpcReceipt | null>('eth_getTransactionReceipt', [r.tx]);
      const block = receipt && Number(receipt.status) === 1 ? await rpc.call<RpcBlock>('eth_getBlockByNumber', [receipt.blockNumber, false]) : null;
      return { tx, receipt, block };
    });
  }
  const batch = rpc.batch.bind(rpc);
  const out: Fetched[] = records.map((_, i) => (ours[i] ? { tx: null, receipt: null, block: null } : null));
  const want = [...records.keys()].filter((i) => ours[i]);
  const txs = await batch<RpcTx | null>(want.map((i) => ({ method: 'eth_getTransactionByHash', params: [records[i]!.tx] })));
  want.forEach((i, k) => (out[i]!.tx = txs[k] ?? null));
  const found = want.filter((i) => out[i]!.tx);
  const receipts = await batch<RpcReceipt | null>(found.map((i) => ({ method: 'eth_getTransactionReceipt', params: [records[i]!.tx] })));
  found.forEach((i, k) => (out[i]!.receipt = receipts[k] ?? null));
  const mined = found.filter((i) => out[i]!.receipt && Number(out[i]!.receipt!.status) === 1);
  const blocks = await batch<RpcBlock | null>(mined.map((i) => ({ method: 'eth_getBlockByNumber', params: [out[i]!.receipt!.blockNumber, false] })));
  mined.forEach((i, k) => (out[i]!.block = blocks[k] ?? null));
  return out;
}

/**
 * Check every anchor against Base Sepolia and the journal on disk. Needs no
 * keys: a public RPC and the files. `address` pins the wallet (the README
 * publishes it); without it, the address of the first anchor is used.
 *
 * Completeness: every transaction the wallet has sent must be a listed anchor.
 * `copy`: the directory is a copy taken at some point (docs/proof); the wallet
 * kept pinning afterwards. Then every transaction up to the copy's newest
 * anchor must be listed (dropping one is still caught), and the ones after it
 * are counted in a note: they pin entries newer than the copy.
 *
 * `demo`: a throwaway journal pinned by the demo wallet. Its anchors must say
 * DEMO_MAGIC, and "every transaction of the wallet is a listed anchor" is not
 * checked (the demo wallet pins every simulator and e2e run). `refuse` lists
 * addresses a demo journal may never be pinned from (the journal's real wallet).
 */
export async function verifyAnchors(o: { dir: string; rpc: Rpc; address?: string; now?: () => number; demo?: boolean; refuse?: string[]; copy?: boolean }): Promise<ProofReport> {
  const now = o.now?.() ?? Date.now();
  const magic = o.demo ? DEMO_MAGIC : MAGIC;
  const records = readAnchors(o.dir);
  const snaps = snapshotDays(o.dir);
  const problems: string[] = [];
  const notes: string[] = [];
  const anchors: ProofReport['anchors'] = [];
  if (!records.length) return { ok: false, anchors, days: [], problems: ['no anchors yet: npm run journal:anchor'], notes };
  const address = (o.address ?? records[0]!.from).toLowerCase();
  if (o.demo && o.refuse?.some((a) => a.toLowerCase() === address)) problems.push(`${address} is the journal's real wallet: a demo journal is never pinned from it`);
  /** First time each (day, seq) was pinned. */
  const pinnedAt = new Map<string, Map<number, number>>();
  const pinnedHead = new Map<string, string>();
  const nonces = new Set<number>();

  // The chain's side of every anchor, fetched up front (in batches when the node takes them); checked in order below.
  const chain = await fetchAnchors(records, address, o.rpc);

  for (const [i, r] of records.entries()) {
    const id = shortHash(r.tx);
    const fetched = chain[i];
    if (!fetched) {
      problems.push(`${id}: recorded as sent from ${r.from}, not the wallet ${address}`);
      continue;
    }
    const tx = fetched.tx;
    if (!tx) {
      if (now - Date.parse(r.at) < 10 * 60_000) notes.push(`${id}: sent ${Math.round((now - Date.parse(r.at)) / 1000)} s ago, not visible yet`);
      else problems.push(`${id}: not on Base Sepolia (never mined, or dropped)`);
      continue;
    }
    if (tx.from.toLowerCase() !== address || tx.to?.toLowerCase() !== address) {
      problems.push(`${id}: not a transaction from the wallet to itself`);
      continue;
    }
    if (BigInt(tx.value) !== 0n) problems.push(`${id}: moved ETH (value ${BigInt(tx.value)} wei)`);
    if (tx.chainId !== undefined && Number(tx.chainId) !== CHAIN_ID) problems.push(`${id}: chain ${Number(tx.chainId)}, not Base Sepolia`);
    const heads = parseAnchorText(hexUtf8(tx.input), magic);
    if (!heads) {
      problems.push(`${id}: its input is not an EYELINE ${o.demo ? 'demo ' : ''}anchor`);
      continue;
    }
    if (JSON.stringify(heads) !== JSON.stringify(r.heads)) problems.push(`${id}: the heads on chain differ from ${ANCHORS_FILE} (the chain wins)`);
    const { receipt, block } = fetched;
    if (!receipt) {
      notes.push(`${id}: pending`);
      continue;
    }
    if (Number(receipt.status) !== 1 || !block) {
      problems.push(`${id}: failed on chain (status ${Number(receipt.status)})`);
      continue;
    }
    nonces.add(Number(tx.nonce));
    const time = Number(block.timestamp) * 1000;
    anchors.push({ tx: r.tx, url: txUrl(r.tx), block: Number(receipt.blockNumber), time: new Date(time).toISOString(), heads });
    for (const h of heads) {
      const key = `${h.day}:${h.seq}`;
      const before = pinnedHead.get(key);
      if (before && before !== h.head) problems.push(`${h.day} #${h.seq}: two anchors pin different heads (${shortHash(before)} and ${shortHash(h.head)})`);
      pinnedHead.set(key, h.head);
      const snap = snaps.find((s) => s.day === h.day);
      const e = snap?.entries[h.seq - 1];
      if (!e) {
        problems.push(`${h.day} #${h.seq}: pinned in ${id} but missing from the journal (or after a break in its chain)`);
        continue;
      }
      if (e.hash !== h.head) {
        problems.push(`${h.day} #${h.seq}: the journal's hash ${shortHash(e.hash)} doesn't match ${shortHash(h.head)} pinned in ${id} (the day was rewritten after it was anchored)`);
        continue;
      }
      const m = pinnedAt.get(h.day) ?? new Map<number, number>();
      if (!m.has(h.seq) || time < m.get(h.seq)!) m.set(h.seq, time);
      pinnedAt.set(h.day, m);
    }
  }

  // Completeness: every transaction this wallet ever sent (up to a copy's newest anchor) must be one of the anchors above.
  if (o.demo) notes.push('demo wallet: it pins every simulator and e2e run, so "every transaction of the wallet is a listed anchor" is not checked');
  else {
    const sent = await sentCount(o.rpc, address);
    if (o.copy) {
      const top = nonces.size ? Math.max(...nonces) : -1;
      const missing = [...Array(top + 1).keys()].filter((n) => !nonces.has(n));
      if (missing.length) problems.push(`the wallet's first ${top + 1} transactions (up to this copy's newest anchor) are not all listed anchors (nonce ${missing.slice(0, 5).join(', ')} missing): the record of anchors is incomplete`);
      const after = sent - (top + 1);
      const newest = anchors.at(-1)?.time;
      if (after > 0) notes.push(`a copy: the wallet has sent ${after} more transaction${after === 1 ? '' : 's'} since its newest anchor${newest ? ` (${newest.slice(0, 16).replace('T', ' ')} UTC)` : ''}; they came after this copy and are not checked here`);
    } else {
      const missing = [...Array(sent).keys()].filter((n) => !nonces.has(n));
      if (missing.length) problems.push(`the wallet has sent ${sent} transactions but only ${nonces.size} are listed anchors (nonce ${missing.slice(0, 5).join(', ')} missing): the record of anchors is incomplete`);
    }
    if ([...nonces].some((n) => n >= sent)) problems.push('a listed anchor has a nonce the chain has not reached');
  }

  const days: DayProof[] = [];
  for (const s of snaps) {
    if (s.broken) problems.push(`${s.day}: chain breaks at line ${s.broken.line} (${s.broken.reason})`);
    const m = pinnedAt.get(s.day);
    const seqs = m ? [...m.keys()].sort((a, b) => a - b) : [];
    const anchored = seqs.length ? seqs.at(-1)! : 0;
    // An entry is covered by every pin at or after its seq; the earliest of those dates it.
    const earliestFrom: number[] = [];
    for (let j = seqs.length - 1; j >= 0; j--) earliestFrom[j] = Math.min(m!.get(seqs[j]!)!, earliestFrom[j + 1] ?? Infinity);
    let maxWait = 0;
    let j = 0;
    for (const e of s.entries.slice(0, anchored)) {
      while (seqs[j]! < e.seq) j++;
      const t = earliestFrom[j]!;
      const at = Date.parse(e.at);
      if (at > t + SKEW_MS) problems.push(`${s.day} #${e.seq}: written at ${e.at}, after the block that pinned it (${new Date(t).toISOString()})`);
      maxWait = Math.max(maxWait, t - at);
    }
    days.push({
      day: s.day,
      entries: s.seq,
      anchored,
      ...(anchored ? { maxWaitMin: Math.round(maxWait / 60_000), firstAnchor: new Date(Math.min(...m!.values())).toISOString() } : {}),
      tail: s.seq - anchored,
    });
  }
  return { ok: problems.length === 0, address, anchors, days, problems, notes };
}

export interface LatestCheck {
  ok: boolean;
  address?: string;
  records: number;
  /** Mined transactions the wallet has sent (not checked for a demo wallet). */
  sent?: number;
  latest?: { tx: string; url: string; block: number; time: string; heads: Head[] };
  /** The newest anchor is sent but not mined yet. */
  pending?: boolean;
  problems: string[];
}

/**
 * The quick check for Telegram's /proof and the lens: the newest anchor read
 * from the chain and compared with the journal, every recorded pin compared
 * with the files, and (real wallet) its mined transactions equal to the listed
 * anchors. `verifyAnchors` (npm run journal:proof) checks every anchor.
 */
export async function verifyLatest(o: { dir: string; rpc: Rpc; demo?: boolean }): Promise<LatestCheck> {
  const magic = o.demo ? DEMO_MAGIC : MAGIC;
  const records = readAnchors(o.dir);
  const r = records.at(-1);
  if (!r) return { ok: false, records: 0, problems: ['no anchors yet'] };
  const address = records[0]!.from.toLowerCase();
  const problems: string[] = [];
  if (records.some((x) => x.from.toLowerCase() !== address)) problems.push('the anchors come from more than one wallet');
  for (const a of pendingHeads(snapshotDays(o.dir), records).alarms) problems.push(`${a.day}: ${a.reason}`);
  const id = shortHash(r.tx);
  const tx = await o.rpc.call<RpcTx | null>('eth_getTransactionByHash', [r.tx]);
  let latest: LatestCheck['latest'];
  let pending = false;
  if (!tx) problems.push(`${id}: the newest anchor is not on Base Sepolia`);
  else {
    if (tx.from.toLowerCase() !== address || tx.to?.toLowerCase() !== address) problems.push(`${id}: not a transaction from the wallet to itself`);
    if (BigInt(tx.value) !== 0n) problems.push(`${id}: moved ETH`);
    const heads = parseAnchorText(hexUtf8(tx.input), magic);
    if (!heads) problems.push(`${id}: its input is not an EYELINE ${o.demo ? 'demo ' : ''}anchor`);
    else if (JSON.stringify(heads) !== JSON.stringify(r.heads)) problems.push(`${id}: the heads on chain differ from ${ANCHORS_FILE}`);
    const receipt = await o.rpc.call<RpcReceipt | null>('eth_getTransactionReceipt', [r.tx]);
    if (!receipt) pending = true;
    else if (Number(receipt.status) !== 1) problems.push(`${id}: failed on chain (status ${Number(receipt.status)})`);
    else {
      const block = await o.rpc.call<RpcBlock>('eth_getBlockByNumber', [receipt.blockNumber, false]);
      const time = Number(block.timestamp) * 1000;
      latest = { tx: r.tx, url: txUrl(r.tx), block: Number(receipt.blockNumber), time: new Date(time).toISOString(), heads: heads ?? r.heads };
      for (const h of heads ?? []) {
        const e = existsSync(join(o.dir, `${h.day}.jsonl`)) ? snapshotDay(o.dir, h.day).entries[h.seq - 1] : undefined;
        if (!e) problems.push(`${h.day} #${h.seq}: pinned in ${id} but missing from the journal`);
        else if (e.hash !== h.head) problems.push(`${h.day} #${h.seq}: the journal no longer matches its pin in ${id} (rewritten after it was pinned)`);
        else if (Date.parse(e.at) > time + SKEW_MS) problems.push(`${h.day} #${h.seq}: written at ${e.at}, after the block that pinned it`);
      }
    }
  }
  let sent: number | undefined;
  if (!o.demo) {
    sent = await sentCount(o.rpc, address);
    // A newest anchor not mined yet may or may not be counted.
    const fine = sent === records.length || (pending && sent === records.length - 1);
    if (!fine) problems.push(`the wallet has sent ${sent} transaction${sent === 1 ? '' : 's'}; ${records.length} ${records.length === 1 ? 'is a listed anchor' : 'are listed anchors'}`);
  }
  return { ok: problems.length === 0, address, records: records.length, sent, latest, pending, problems };
}

/**
 * Recovery (`journal:anchor -- --adopt <tx>`): an anchor Coinbase sent whose
 * hash never got recorded (the request in flight when the process died, resent
 * after Coinbase's idempotency window, so refused for its nonce). Recorded only
 * when the transaction on chain is exactly the request in flight.
 */
export async function adoptAnchor(o: { dir: string; rpc: Rpc; tx: string; address: string }): Promise<AnchorRecord> {
  const inf = readInflight(o.dir);
  if (!inf) throw new Error('nothing in flight: there is no unrecorded anchor to adopt');
  const known = readAnchors(o.dir).find((r) => r.tx.toLowerCase() === o.tx.toLowerCase());
  if (known) {
    clearInflight(o.dir);
    return known;
  }
  const tx = await o.rpc.call<RpcTx | null>('eth_getTransactionByHash', [o.tx]);
  if (!tx) throw new Error(`${o.tx} is not on Base Sepolia`);
  const a = o.address.toLowerCase();
  if (tx.from.toLowerCase() !== a || tx.to?.toLowerCase() !== a) throw new Error('not a transaction from the wallet to itself');
  if (BigInt(tx.value) !== 0n) throw new Error('it moved ETH: not an anchor');
  if (hexUtf8(tx.input) !== inf.text) throw new Error('its input is not the anchor that was in flight');
  if (inf.nonce !== undefined && Number(tx.nonce) !== inf.nonce) throw new Error(`its nonce is ${Number(tx.nonce)}; the request in flight had ${inf.nonce}`);
  const receipt = await o.rpc.call<RpcReceipt | null>('eth_getTransactionReceipt', [o.tx]);
  if (!receipt || Number(receipt.status) !== 1) throw new Error('not mined yet, or failed on chain');
  return appendRecord(o.dir, { v: 1, at: inf.at, tx: tx.hash, from: o.address, heads: inf.heads });
}
