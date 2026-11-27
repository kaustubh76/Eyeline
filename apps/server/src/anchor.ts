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
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyLines, type JournalEntry } from './journal.js';
import { CHAIN_ID, hexUtf8, sentCount, txUrl, type Rpc, type RpcBlock, type RpcReceipt, type RpcTx } from './integrations/base-sepolia.js';

export const ANCHORS_FILE = 'anchors.jsonl';
const LOCK_FILE = '.anchor.lock';
export const MAGIC = 'eyeline-journal/1';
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
export function anchorText(heads: Head[]): string {
  return [MAGIC, ...heads.map((h) => `${h.day}:${h.seq}:${h.head}`)].join(' ');
}

const HEAD_RE = /^(\d{4}-\d{2}-\d{2}):([1-9]\d{0,8}):([0-9a-f]{64})$/;

/** Strict: the magic, then one or more heads with days strictly increasing. Anything else is not an anchor. */
export function parseAnchorText(text: string): Head[] | null {
  const parts = text.split(' ');
  if (parts[0] !== MAGIC || parts.length < 2) return null;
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
 * with an alarm is never re-anchored: that would pin the rewrite.
 */
export function pendingHeads(snaps: DaySnapshot[], records: AnchorRecord[]): { pending: Head[]; alarms: Alarm[] } {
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
    if (s.seq > top) pending.push({ day: s.day, seq: s.seq, head: s.head });
  }
  return { pending, alarms };
}

/* -------------------------------- anchoring -------------------------------- */

export interface AnchorSink {
  anchor(text: string): Promise<{ tx: string; from: string }>;
}

export interface TickResult {
  sent?: AnchorRecord;
  reason: string;
  alarms: Alarm[];
}

export class Anchorer {
  constructor(
    private readonly o: {
      dir: string;
      sink: AnchorSink;
      now?: () => number;
      budget?: number;
      log?: (m: string) => void;
    },
  ) {}

  /** One transaction for every day with new entries, or none. The record is written as soon as Coinbase returns the hash. */
  async tick(): Promise<TickResult> {
    const now = this.o.now?.() ?? Date.now();
    const records = readAnchors(this.o.dir);
    const { pending, alarms } = pendingHeads(snapshotDays(this.o.dir), records);
    for (const a of alarms) this.o.log?.(`ALARM ${a.day}: ${a.reason}`);
    if (!pending.length) return { reason: 'nothing new to anchor', alarms };
    const budget = this.o.budget ?? MONTHLY_BUDGET;
    const used = anchorsThisMonth(records, now);
    if (used >= budget) return { reason: `paused: ${used}/${budget} anchors this month (stays inside Coinbase's free tier)`, alarms };
    const { tx, from } = await this.o.sink.anchor(anchorText(pending));
    const sent: AnchorRecord = { v: 1, at: new Date(now).toISOString(), tx, from, heads: pending };
    mkdirSync(this.o.dir, { recursive: true });
    appendFileSync(join(this.o.dir, ANCHORS_FILE), `${JSON.stringify(sent)}\n`);
    return { sent, reason: `anchored ${pending.map((h) => `${h.day} #${h.seq}`).join(', ')}`, alarms };
  }
}

/** One anchoring process per journal: a second one would only race the first. */
export function takeAnchorLock(dir: string, pid = process.pid): { ok: true } | { ok: false; heldBy: number } {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, LOCK_FILE);
  const mine = JSON.stringify({ pid, startedAt: new Date().toISOString() });
  try {
    writeFileSync(p, mine, { flag: 'wx' });
    return { ok: true };
  } catch {
    try {
      const held = JSON.parse(readFileSync(p, 'utf8')) as { pid: number };
      if (held.pid !== pid && alive(held.pid)) return { ok: false, heldBy: held.pid };
    } catch {
      /* unreadable lock: take it */
    }
    writeFileSync(p, mine);
    return { ok: true };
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

/**
 * Check every anchor against Base Sepolia and the journal on disk. Needs no
 * keys: a public RPC and the files. `address` pins the wallet (the README
 * publishes it); without it, the address of the first anchor is used.
 */
export async function verifyAnchors(o: { dir: string; rpc: Rpc; address?: string; now?: () => number }): Promise<ProofReport> {
  const now = o.now?.() ?? Date.now();
  const records = readAnchors(o.dir);
  const snaps = snapshotDays(o.dir);
  const problems: string[] = [];
  const notes: string[] = [];
  const anchors: ProofReport['anchors'] = [];
  if (!records.length) return { ok: false, anchors, days: [], problems: ['no anchors yet: npm run journal:anchor'], notes };
  const address = (o.address ?? records[0]!.from).toLowerCase();
  /** First time each (day, seq) was pinned. */
  const pinnedAt = new Map<string, Map<number, number>>();
  const pinnedHead = new Map<string, string>();
  const nonces = new Set<number>();

  for (const r of records) {
    const id = shortHash(r.tx);
    if (r.from.toLowerCase() !== address) {
      problems.push(`${id}: recorded as sent from ${r.from}, not the wallet ${address}`);
      continue;
    }
    const tx = await o.rpc.call<RpcTx | null>('eth_getTransactionByHash', [r.tx]);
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
    const heads = parseAnchorText(hexUtf8(tx.input));
    if (!heads) {
      problems.push(`${id}: its input is not an EYELINE anchor`);
      continue;
    }
    if (JSON.stringify(heads) !== JSON.stringify(r.heads)) problems.push(`${id}: the heads on chain differ from ${ANCHORS_FILE} (the chain wins)`);
    const receipt = await o.rpc.call<RpcReceipt | null>('eth_getTransactionReceipt', [r.tx]);
    if (!receipt) {
      notes.push(`${id}: pending`);
      continue;
    }
    if (Number(receipt.status) !== 1) {
      problems.push(`${id}: failed on chain (status ${Number(receipt.status)})`);
      continue;
    }
    nonces.add(Number(tx.nonce));
    const block = await o.rpc.call<RpcBlock>('eth_getBlockByNumber', [receipt.blockNumber, false]);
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

  // Completeness: every transaction this wallet ever sent must be one of the anchors above.
  const sent = await sentCount(o.rpc, address);
  const missing = [...Array(sent).keys()].filter((n) => !nonces.has(n));
  if (missing.length) problems.push(`the wallet has sent ${sent} transactions but only ${nonces.size} are listed anchors (nonce ${missing.slice(0, 5).join(', ')} missing): the record of anchors is incomplete`);
  if ([...nonces].some((n) => n >= sent)) problems.push('a listed anchor has a nonce the chain has not reached');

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
