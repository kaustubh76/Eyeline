/**
 * The decision journal: an append-only, hash-chained record of every decision
 * EYELINE offered, every tap, refusal, cancel, fill, unwind and alert.
 *
 * One JSON object per line in `<dir>/<YYYY-MM-DD>.jsonl` (UTC day). Each entry
 * carries the hash of the previous one, so editing, deleting or reordering any
 * line breaks the chain from that line on (`npm run journal:verify`).
 *
 * Privacy: `quote` holds only the wearer's own words, and only the sentence
 * that triggered a decision. Never the other person's speech, never audio.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export type JournalEvent =
  | 'offered'
  | 'confirmed'
  | 'refused'
  | 'cancelled'
  | 'limit'
  | 'expired'
  | 'filled'
  | 'rejected'
  | 'stop_failed'
  | 'pair_opened'
  | 'pair_failed'
  | 'pair_trimmed'
  | 'pair_closed'
  | 'pair_void'
  | 'unwound'
  | 'unhedged'
  | 'liquidated'
  | 'guard'
  | 'flip'
  | 'funding'
  | 'telegram_sent'
  | 'experiment';

export interface JournalInput {
  event: JournalEvent;
  /** Who caused it: a tap on the lens, a CLI rule, the desk monitor, the bot. */
  actor: 'lens' | 'cli' | 'monitor' | 'telegram' | 'system';
  session?: string;
  symbol?: string;
  /** What was on the lens, exactly. */
  card?: { id: string; rev: number; title: string; lines: string[] };
  intent?: unknown;
  /** The wearer's own sentence that triggered this decision. */
  quote?: string;
  /** How long the card had been visible when it was tapped. */
  dwellMs?: number;
  reason?: string;
  venue?: string;
  pair?: string;
  data?: Record<string, unknown>;
}

export interface JournalEntry extends JournalInput {
  seq: number;
  at: string;
  prev: string;
  hash: string;
}

/** JSON with keys sorted at every level, undefined dropped: one byte string per value. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(',')}}`;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** The chain of each day starts from a hash of its date. */
export const genesis = (day: string) => sha256(`eyeline-journal:${day}`);

export function hashEntry(e: Omit<JournalEntry, 'hash'>): string {
  return sha256(`${e.prev}\n${canonical(e)}`);
}

export interface VerifyResult {
  ok: boolean;
  entries: number;
  /** 1-based line number where the chain first breaks. */
  brokenAtLine?: number;
  reason?: string;
  head?: string;
}

/** Check one day's file: every line parses, hashes match, links match, seq counts up from 1. */
export function verifyLines(day: string, lines: string[]): VerifyResult {
  let prev = genesis(day);
  let n = 0;
  for (const [i, raw] of lines.entries()) {
    if (!raw.trim()) continue;
    let e: JournalEntry;
    try {
      e = JSON.parse(raw) as JournalEntry;
    } catch {
      return { ok: false, entries: n, brokenAtLine: i + 1, reason: 'not JSON' };
    }
    const { hash, ...rest } = e;
    if (e.prev !== prev) return { ok: false, entries: n, brokenAtLine: i + 1, reason: 'previous hash does not match (a line was removed, inserted or reordered)' };
    if (hashEntry(rest) !== hash) return { ok: false, entries: n, brokenAtLine: i + 1, reason: 'content does not match its hash (the line was edited)' };
    if (e.seq !== n + 1) return { ok: false, entries: n, brokenAtLine: i + 1, reason: `seq ${e.seq}, expected ${n + 1}` };
    prev = hash;
    n++;
  }
  return { ok: true, entries: n, head: n ? prev : undefined };
}

/** Block this thread briefly (a lock wait is a few ms; the journal stays synchronous). */
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Several processes may write one journal (the server and `npm run desk:run`).
 * So every append takes a per-day lock file and links to the LAST LINE ON DISK,
 * never to a head remembered in memory: two writers can't fork the chain.
 */
export class Journal {
  constructor(
    readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  private file(day: string) {
    return join(this.dir, `${day}.jsonl`);
  }

  /** seq and hash of the day's last entry, read from the end of its file. */
  private tail(day: string): { seq: number; prev: string } {
    const f = this.file(day);
    if (!existsSync(f)) return { seq: 0, prev: genesis(day) };
    const fd = openSync(f, 'r');
    try {
      const size = fstatSync(fd).size;
      let text = '';
      for (let span = 65_536; ; span *= 4) {
        const n = Math.min(size, span);
        const buf = Buffer.alloc(n);
        readSync(fd, buf, 0, n, size - n);
        text = buf.toString('utf8');
        // Enough when a whole last line is in view (or it is the whole file).
        if (n === size || text.trimEnd().includes('\n')) break;
      }
      const last = text.split('\n').filter((l) => l.trim()).pop();
      if (!last) return { seq: 0, prev: genesis(day) };
      const e = JSON.parse(last) as JournalEntry;
      return { seq: e.seq, prev: e.hash };
    } finally {
      closeSync(fd);
    }
  }

  /** Run `fn` holding the day's lock; a lock left by a process that died mid-append expires after 10 s. */
  private locked<T>(day: string, fn: () => T): T {
    mkdirSync(this.dir, { recursive: true });
    const lock = join(this.dir, `.${day}.lock`);
    const giveUpAt = Date.now() + 3_000;
    for (;;) {
      try {
        closeSync(openSync(lock, 'wx'));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        try {
          if (Date.now() - statSync(lock).mtimeMs > 10_000) unlinkSync(lock);
        } catch {
          /* released meanwhile */
        }
        if (Date.now() > giveUpAt) throw new Error('journal is locked by another process');
        sleepSync(5);
      }
    }
    try {
      return fn();
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        /* already gone */
      }
    }
  }

  append(input: JournalInput): JournalEntry {
    const at = new Date(this.now());
    const day = at.toISOString().slice(0, 10);
    return this.locked(day, () => {
      const { seq, prev } = this.tail(day);
      const body: Omit<JournalEntry, 'hash'> = { ...input, seq: seq + 1, at: at.toISOString(), prev };
      const entry: JournalEntry = { ...body, hash: hashEntry(body) };
      appendFileSync(this.file(day), `${JSON.stringify(entry)}\n`);
      return entry;
    });
  }

  /** Never throws: a journal failure is logged, the action itself is not blocked by it. */
  record(input: JournalInput, log?: (m: string) => void): JournalEntry | null {
    try {
      return this.append(input);
    } catch (e) {
      log?.(`journal: could not write (${(e as Error).message})`);
      return null;
    }
  }

  read(day = new Date(this.now()).toISOString().slice(0, 10)): JournalEntry[] {
    const f = this.file(day);
    if (!existsSync(f)) return [];
    return readFileSync(f, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as JournalEntry);
  }

  verify(day = new Date(this.now()).toISOString().slice(0, 10)): VerifyResult {
    const f = this.file(day);
    if (!existsSync(f)) return { ok: true, entries: 0 };
    return verifyLines(day, readFileSync(f, 'utf8').split('\n'));
  }

  days(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .map((f) => f.slice(0, 10))
      .sort();
  }

  /** The current head hash (what a recap or report pins). */
  head(): string | undefined {
    const t = this.tail(new Date(this.now()).toISOString().slice(0, 10));
    return t.seq ? t.prev : undefined;
  }
}

/** One CSV row per entry, for /journal and audits. */
export function journalCsv(entries: JournalEntry[]): string {
  const cols = ['seq', 'at', 'event', 'actor', 'symbol', 'venue', 'pair', 'card', 'quote', 'dwellMs', 'reason', 'data', 'hash'] as const;
  const cell = (v: unknown) => {
    const s = v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = entries.map((e) =>
    cols
      .map((c) => {
        if (c === 'card') return cell(e.card ? [e.card.title, ...e.card.lines].join(' / ') : undefined);
        return cell((e as unknown as Record<string, unknown>)[c]);
      })
      .join(','),
  );
  return [cols.join(','), ...rows].join('\n');
}
