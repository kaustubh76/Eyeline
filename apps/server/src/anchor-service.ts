/**
 * The journal's Coinbase wallet in the running product: one code path for the
 * server (lens, Telegram) and the CLI watcher (npm run journal:anchor -- --watch).
 *
 * The mode is settled once, at start, and its reason kept for the lens:
 * - journal: pins this journal with `eyeline-journal` every JOURNAL_ANCHOR_MIN
 *   minutes when it changed. Never in demo mode (EYELINE_MOCK); only when every
 *   recorded anchor came from this wallet; and each send carries nonce = the
 *   anchors recorded here, after checking that the wallet's mined transactions
 *   equal them. A journal that isn't the wallet's own can't make it send: the
 *   nonce would be wrong and the chain refuses it.
 * - demo: a throwaway journal (the simulator's, an e2e run's), pinned with
 *   `eyeline-demo` on a tap. Only with EYELINE_MOCK=1 and JOURNAL_ANCHOR=demo,
 *   never for <root>/.data/journal, never from the real wallet's address, and
 *   its anchors say `eyeline-demo/1`, which the real proof rejects.
 * - off, with the reason.
 *
 * One process per journal owns the pins (.anchor.lock, with a heartbeat); any
 * other process follows: its "pin now" asks the owner through .anchor.request.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  anchorsThisMonth,
  Anchorer,
  beatAnchorLock,
  clearPinRequest,
  DEMO_MAGIC,
  MAGIC,
  MONTHLY_BUDGET,
  paceMin,
  pendingHeads,
  pinRequested,
  readAnchorLock,
  readAnchors,
  readInflight,
  releaseAnchorLock,
  requestPin,
  snapshotDays,
  takeAnchorLock,
  type Alarm,
  type AnchorRecord,
  type Head,
  type SendCheck,
} from './anchor.js';
import { balanceOf, feeWei, fmtEth, publicRpc, sentCount, txUrl, waitForReceipt, type Rpc, type RpcBlock, type RpcReceipt } from './integrations/base-sepolia.js';
import { ACCOUNT_NAME, CoinbaseWallet, DEMO_ACCOUNT_NAME, explainCdpError, isNotFound, realCdp, type CdpLike, type WalletEnv } from './integrations/coinbase-wallet.js';

export type AnchorMode = 'journal' | 'demo' | 'off';

export type PinCode =
  | 'pinned'
  | 'sent'
  | 'nothing_new'
  | 'off'
  | 'no_gas'
  | 'budget'
  | 'out_of_step'
  | 'not_mined'
  | 'no_answer'
  | 'too_soon'
  | 'demo_limit'
  | 'error';

export interface PinResult {
  ok: boolean;
  code: PinCode;
  /** One line a person can act on. */
  detail: string;
  record?: AnchorRecord;
  block?: number;
  /** Block time (ISO). */
  time?: string;
  feeWei?: bigint;
}

export interface AnchorStatus {
  mode: AnchorMode;
  /** Why pinning is off, in plain words. */
  reason?: string;
  address?: string;
  /** owner: this process pins; follower: `heldBy` does. */
  role: 'owner' | 'follower' | 'none';
  heldBy?: number;
  /** Minutes between scheduled pins: JOURNAL_ANCHOR_MIN, stretched when needed so the month's budget lasts the month. */
  everyMin: number;
  today: { day: string; entries: number; chainOk: boolean; head?: string; pinned: number };
  last?: { tx: string; url: string; at: string; heads: Head[]; block?: number; time?: string };
  /** Entries newer than their day's last pin, every day together (after midnight, yesterday's tail counts). */
  pending: number;
  /** What a pin now would carry: the newest head of each day with new entries. */
  next: Head[];
  /** A request handed to Coinbase and not recorded yet (it is resent exactly, before anything new). */
  inflight?: Head[];
  alarms: Alarm[];
  budget: { used: number; cap: number };
  demo?: { usedThisRun: number; capRun: number; usedThisMonth: number; capMonth: number };
}

const BEAT_MS = 5_000;
/** A follower only asks an owner whose heartbeat is this fresh. */
const FRESH_BEAT_MS = 30_000;
/** Between pins that were asked for (taps). */
const MIN_GAP_MS = 60_000;
const NOT_MINED_ALARM_MS = 10 * 60_000;
const DEMO_CAPS = { run: 3, month: 50 };
/**
 * Gas: one faucet claim (0.0001 ETH) at most hourly while the balance is under
 * 0.00005 ETH, or under 20 anchors at the last fee if that is more. Fees on
 * Base Sepolia moved 15x in a day (1.5e-7 to 2.3e-6 ETH an anchor).
 */
const GAS_FLOOR_WEI = 50_000_000_000_000n;
const GAS_FLOOR_ANCHORS = 20n;
/**
 * A request in flight that failed is resent at the next poll, then after 30 s,
 * 1, 2, 4, 8 and at most every 15 min: never every 5 s for as long as Coinbase
 * refuses it (each send is a billed operation, and the faucet needs its turn).
 */
export function resendDelayMs(failures: number): number {
  return failures <= 1 ? 0 : Math.min(15 * 60_000, 30_000 * 2 ** (failures - 2));
}

/** "Nothing new to pin", in words for the lens. */
export function nothingNewDetail(s: AnchorStatus): string {
  return s.today.entries ? `${s.today.day} entries 1-${s.today.pinned} are already pinned` : 'no entries today';
}

/* ------------------------------ the demo ledger ------------------------------ */

/** Demo pins this month across every run (each run's journal is new, so it can't count them). */
export function demoLedgerPath(root: string): string {
  return join(root, '.data', 'anchor-demo.json');
}

export function readDemoLedger(root: string, now = Date.now()): { month: string; count: number } {
  const month = new Date(now).toISOString().slice(0, 7);
  try {
    const l = JSON.parse(readFileSync(demoLedgerPath(root), 'utf8')) as { month: string; count: number };
    return l.month === month ? l : { month, count: 0 };
  } catch {
    return { month, count: 0 };
  }
}

function bumpDemoLedger(root: string, now: number): void {
  const l = readDemoLedger(root, now);
  mkdirSync(dirname(demoLedgerPath(root)), { recursive: true });
  writeFileSync(demoLedgerPath(root), JSON.stringify({ month: l.month, count: l.count + 1 }));
}

/* --------------------------------- helpers --------------------------------- */

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** The same directory, through symlinks and relative parts. */
export function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
}

/** The boot line for the server's log. */
export function describeAnchoring(s: AnchorStatus): string {
  if (s.mode === 'off') return `not pinned on Base (${s.reason})`;
  const who = s.mode === 'demo' ? `the demo wallet ${short(s.address!)}` : `the Coinbase wallet ${short(s.address!)}`;
  if (s.role === 'follower') return `pinned on Base Sepolia by pid ${s.heldBy} with ${who}; a tap on the lens asks it to pin now`;
  return s.mode === 'demo' ? `${who} pins this demo journal on Base Sepolia on a tap` : `pinned on Base Sepolia by ${who} every ${s.everyMin} min when it changed`;
}

/* --------------------------------- service --------------------------------- */

export interface AnchorServiceOptions {
  /** The journal directory. */
  dir: string;
  /** The repo root: the real journal is <root>/.data/journal; the demo ledger lives next to it. */
  root: string;
  env: WalletEnv;
  /** Demo mode (EYELINE_MOCK). */
  mock: boolean;
  log?: (m: string) => void;
  /** Tests: a fake Coinbase; the real one is loaded on start only when a mode needs it. */
  cdp?: () => Promise<CdpLike>;
  rpc?: Rpc;
  now?: () => number;
  pid?: number;
  sleep?: (ms: number) => Promise<void>;
  receiptMs?: number;
  /** How long a follower waits for the owner's pin. */
  followMs?: number;
  demoCaps?: { run: number; month: number };
  /** IPv4 first for Coinbase (process-wide DNS): the CLI sets it, the server doesn't. */
  ipv4?: boolean;
  /** No timers: tests call poll() themselves. */
  manual?: boolean;
}

export class AnchorService {
  private mode: AnchorMode = 'off';
  private reason = 'starting';
  private address?: string;
  private wallet?: CoinbaseWallet;
  private anchorer?: Anchorer;
  private role: 'owner' | 'follower' | 'none' = 'none';
  private heldBy?: number;
  private timer: NodeJS.Timeout | null = null;
  private started: Promise<AnchorStatus> | null = null;
  private busy: Promise<PinResult> | null = null;
  /** The send itself (until it is recorded or failed): what stop() waits for. */
  private sending: Promise<unknown> | null = null;
  private dueAt = Infinity;
  /** The last pin someone asked for (a tap, a request): asked pins are a minute apart; scheduled ones don't count. */
  private lastAskedAt = 0;
  private lastFee?: bigint;
  private lastGasCheckAt = 0;
  private lastClaimAt = 0;
  private gasBusy = false;
  /** A send failed for gas: claim at the next chance even above the floor. */
  private needGas = false;
  private demoUsed = 0;
  private outOfStep?: string;
  /** Resends of the request in flight that failed in a row; at 3 with its nonce used on chain, pinning stops. */
  private resendFailures = 0;
  /** Failed sends in a row that left a request in flight, and when it is resent next (see resendDelayMs). */
  private sendFailures = 0;
  private retryAt = 0;
  private stuck = false;
  private stopped = false;
  private polls = 0;
  private readonly chain = new Map<string, { block: number; time: string }>();
  private readonly rpc: Rpc;
  private readonly pid: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (m: string) => void;

  constructor(private readonly o: AnchorServiceOptions) {
    this.rpc = o.rpc ?? publicRpc();
    this.pid = o.pid ?? process.pid;
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = o.log ?? (() => undefined);
  }

  get dir(): string {
    return this.o.dir;
  }

  /** Settle the mode (the only network use before a pin), then own the pins or follow their owner. */
  start(): Promise<AnchorStatus> {
    this.started ??= (async () => {
      try {
        await this.resolveMode();
      } catch (e) {
        this.off(`Coinbase: ${explainCdpError(e)}`);
      }
      if (this.mode !== 'off') {
        this.ownOrFollow();
        if (!this.o.manual) this.timer = setInterval(() => void this.poll(), BEAT_MS);
        await this.refreshChain(); // the newest anchor's block, so the first lens card and /journal can name it
      }
      return this.status();
    })();
    return this.started;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // A send in flight is finished and recorded first; the receipt wait is not needed for that.
    if (this.sending) await this.sending.catch(() => undefined);
    if (this.role === 'owner') releaseAnchorLock(this.o.dir, this.pid);
    this.role = 'none';
  }

  private off(reason: string): void {
    this.mode = 'off';
    this.reason = reason;
  }

  private async resolveMode(): Promise<void> {
    const { env, mock, dir, root } = this.o;
    if (env.anchor === 'off') return this.off('JOURNAL_ANCHOR=off');
    if (!env.keyId || !env.keySecret) return this.off('no Coinbase key: set COINBASE_API_KEY_ID/SECRET, then npm run wallet:setup');
    if (!env.walletSecret) return this.off('CDP_WALLET_SECRET is missing: nothing can be signed');
    const realDir = join(root, '.data', 'journal');
    if (env.anchor === 'demo') {
      if (!mock) return this.off('demo pins run only in demo mode (EYELINE_MOCK=1)');
      if (samePath(dir, realDir)) return this.off('demo mode never pins the real journal (.data/journal)');
      if (env.account !== DEMO_ACCOUNT_NAME) return this.off(`demo mode pins only with ${DEMO_ACCOUNT_NAME}`);
    } else {
      if (mock) return this.off('demo mode (EYELINE_MOCK): JOURNAL_ANCHOR=demo pins with the demo wallet');
      if (env.account !== ACCOUNT_NAME) return this.off(`the journal is pinned only with ${ACCOUNT_NAME}`);
    }
    const cdp = await (this.o.cdp ?? (() => realCdp(env, { ipv4: this.o.ipv4 })))();
    const wallet = new CoinbaseWallet(cdp, env.account);
    const address = await wallet.address().catch((e: unknown) => {
      if (isNotFound(e)) return null;
      throw e;
    });
    if (!address) return this.off(env.anchor === 'demo' ? 'no demo wallet yet: npm run wallet:setup -- --demo' : 'no wallet yet: npm run wallet:setup');
    const records = readAnchors(dir);
    const stranger = records.find((r) => r.from.toLowerCase() !== address.toLowerCase());
    if (stranger) return this.off(`this journal is pinned by ${short(stranger.from)}, not ${short(address)}`);
    if (env.anchor === 'demo') {
      const real = await this.realWallets(cdp);
      if (real.has(address.toLowerCase())) return this.off("refused: the demo account is the journal's real wallet");
      this.mode = 'demo';
    } else {
      const sent = await sentCount(this.rpc, address);
      if (!records.length && sent > 0) return this.off(`this wallet already pins another journal (${sent} transaction${sent === 1 ? '' : 's'} sent); this one stays unpinned`);
      this.mode = 'journal';
    }
    this.wallet = wallet;
    this.address = address;
    this.reason = '';
    this.anchorer = new Anchorer({ dir, sink: wallet, now: this.now, log: this.log, magic: this.mode === 'demo' ? DEMO_MAGIC : MAGIC, check: (r) => this.check(r) });
  }

  /** The real journal's wallet: the first anchor of <root>/.data/journal, and the eyeline-journal account (read-only lookup). */
  private async realWallets(cdp: CdpLike): Promise<Set<string>> {
    const out = new Set<string>();
    const first = readAnchors(join(this.o.root, '.data', 'journal'))[0]?.from;
    if (first) out.add(first.toLowerCase());
    const acct = await cdp.evm.getAccount({ name: ACCOUNT_NAME }).catch(() => null);
    if (acct?.address) out.add(acct.address.toLowerCase());
    return out;
  }

  private isOwner(): boolean {
    return this.role === 'owner';
  }

  /** Minutes between scheduled pins: the owner's JOURNAL_ANCHOR_MIN (from its lock, for a follower), paced to last the month's budget. */
  private cadenceMin(records: AnchorRecord[], now: number): number {
    const every = this.role === 'follower' ? (readAnchorLock(this.o.dir)?.everyMin ?? this.o.env.anchorEveryMin) : this.o.env.anchorEveryMin;
    return paceMin(records, now, every);
  }

  private ownOrFollow(): void {
    const t = takeAnchorLock(this.o.dir, this.pid, { everyMin: this.o.env.anchorEveryMin, now: this.now });
    if (t.ok) {
      if (this.role !== 'owner') {
        const records = readAnchors(this.o.dir);
        const last = records.at(-1);
        // The next scheduled pin is due one interval after the last one: never at start (tsx watch restarts often).
        this.dueAt = this.mode === 'journal' ? (last ? Date.parse(last.at) : this.now()) + this.cadenceMin(records, this.now()) * 60_000 : Infinity;
      }
      this.role = 'owner';
      this.heldBy = undefined;
    } else {
      this.role = 'follower';
      this.heldBy = t.heldBy;
    }
  }

  /** Before every new anchor: the demo's limits, or the wallet in step with this journal (nonce = anchors recorded). */
  private async check(records: AnchorRecord[]): Promise<SendCheck> {
    if (this.mode === 'demo') {
      const caps = this.o.demoCaps ?? DEMO_CAPS;
      if (this.demoUsed >= caps.run) return { ok: false, code: 'demo_limit', reason: `demo limit: ${caps.run} pins per run` };
      if (readDemoLedger(this.o.root, this.now()).count >= caps.month) return { ok: false, code: 'demo_limit', reason: `demo limit: ${caps.month} pins this month` };
      return { ok: true };
    }
    const sent = await sentCount(this.rpc, this.address!);
    const listed = records.length;
    if (sent > listed) {
      this.outOfStep = `the wallet has sent ${sent} transaction${sent === 1 ? '' : 's'}, this journal lists ${listed} anchor${listed === 1 ? '' : 's'}`;
      return { ok: false, code: 'out_of_step', reason: `${this.outOfStep}: pinning stopped (npm run journal:proof)` };
    }
    this.outOfStep = undefined;
    if (sent < listed) {
      const waited = this.now() - Date.parse(records.at(-1)!.at);
      return { ok: false, code: 'not_mined', reason: waited > NOT_MINED_ALARM_MS ? `ALARM: the last pin is not mined after ${Math.round(waited / 60_000)} min` : 'the last pin is not mined yet' };
    }
    return { ok: true, nonce: listed };
  }

  /** Every 5 s: the heartbeat; the owner pins when due, when asked, or to finish a request in flight. */
  async poll(): Promise<void> {
    if (this.mode === 'off') return;
    this.polls++;
    if (!this.isOwner()) {
      // Every 30 s: an owner that died hands over to us.
      if (this.polls % 6 === 0) {
        this.ownOrFollow();
        void this.refreshChain();
      }
      if (!this.isOwner()) return;
    }
    if (!beatAnchorLock(this.o.dir, this.pid, this.now())) {
      this.role = 'follower';
      this.heldBy = readAnchorLock(this.o.dir)?.pid;
      this.log(`another process (pid ${this.heldBy}) took the anchor lock; following it`);
      return;
    }
    if (this.busy) return;
    const now = this.now();
    const inflight = readInflight(this.o.dir);
    if (this.stuck) {
      // Stopped on an unrecorded anchor: resume once it is adopted (journal:anchor -- --adopt <tx>).
      if (inflight) return;
      this.stuck = false;
      this.outOfStep = undefined;
      this.resendFailures = 0;
      this.sendFailures = 0;
      this.retryAt = 0;
    }
    // A request in flight goes first, exactly as it was; after failures, with backoff (a schedule or a tap still resends it).
    if (inflight && now >= this.retryAt) {
      await this.pin();
      return;
    }
    if (this.mode === 'journal' && now >= this.dueAt) {
      const r = await this.pin();
      this.dueAt = now + this.cadenceMin(readAnchors(this.o.dir), now) * 60_000;
      if (r.code === 'nothing_new') this.log(r.detail);
      return;
    }
    if (pinRequested(this.o.dir) && now - this.lastAskedAt >= MIN_GAP_MS) {
      clearPinRequest(this.o.dir);
      if ((await this.pin()).record) this.lastAskedAt = now;
      return;
    }
    void this.gas();
  }

  /** "Pin now" from the lens: this process pins, or asks the process that owns the pins. */
  async pinNow(): Promise<PinResult> {
    await (this.started ?? this.start());
    if (this.mode === 'off') return { ok: false, code: 'off', detail: this.reason };
    if (this.stopped) return { ok: false, code: 'off', detail: 'the server is shutting down' };
    // An owner that died hands over at once, not at the next 30 s check.
    if (this.role !== 'owner') this.ownOrFollow();
    if (this.role !== 'owner') return this.follow();
    if (this.busy) return this.busy;
    const st = this.status();
    if (!st.next.length && !st.inflight) return { ok: false, code: 'nothing_new', detail: nothingNewDetail(st) };
    const wait = MIN_GAP_MS - (this.now() - this.lastAskedAt);
    if (this.lastAskedAt && wait > 0) return { ok: false, code: 'too_soon', detail: `one pin a minute: try again in ${Math.ceil(wait / 1000)} s` };
    const asked = this.now();
    const r = await this.pin();
    if (r.record) this.lastAskedAt = asked;
    return r;
  }

  /** The CLI's one-shot `journal:anchor`: pin now if anything is new, as the owner. */
  async pinOnce(): Promise<PinResult> {
    await (this.started ?? this.start());
    if (this.mode === 'off') return { ok: false, code: 'off', detail: this.reason };
    if (this.role !== 'owner') return { ok: false, code: 'no_answer', detail: `pid ${this.heldBy} pins this journal` };
    return this.pin();
  }

  private pin(): Promise<PinResult> {
    this.busy ??= this.doPin().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  private async doPin(): Promise<PinResult> {
    if (this.stuck) return { ok: false, code: 'out_of_step', detail: this.outOfStep ?? 'pinning stopped' };
    const resend = readInflight(this.o.dir);
    try {
      const sending = this.anchorer!.tick();
      this.sending = sending;
      const r = await sending.finally(() => {
        this.sending = null;
      });
      if (r.code === 'nothing_new') return { ok: false, code: 'nothing_new', detail: r.reason };
      if (r.code === 'budget') return { ok: false, code: 'budget', detail: r.reason };
      if (r.code === 'refused') {
        this.log(r.reason);
        return { ok: false, code: (r.refusal as PinCode) ?? 'error', detail: r.reason };
      }
      const sent = r.sent!;
      this.resendFailures = 0;
      this.sendFailures = 0;
      this.retryAt = 0;
      if (this.mode === 'demo') {
        this.demoUsed++;
        bumpDemoLedger(this.o.root, this.now());
      }
      this.log(r.reason);
      this.log(`  ${txUrl(sent.tx)}`);
      const rc = await waitForReceipt(this.rpc, sent.tx, { maxMs: this.o.receiptMs ?? 90_000, now: this.now, sleep: this.sleep });
      if (!rc) {
        this.log('  not mined within 90 s; journal:proof shows it once it is');
        return { ok: false, code: 'sent', detail: 'sent, not mined within 90 s: journal:proof shows it once it is', record: sent };
      }
      if (Number(rc.status) !== 1) {
        this.log(`  FAILED on chain (status ${Number(rc.status)})`);
        return { ok: false, code: 'error', detail: `the transaction failed on chain (status ${Number(rc.status)})`, record: sent };
      }
      this.lastFee = feeWei(rc);
      const block = Number(rc.blockNumber);
      const time = await this.blockTime(rc.blockNumber).catch(() => sent.at);
      this.chain.set(sent.tx, { block, time });
      this.log(`  mined in block ${block}, fee ${fmtEth(this.lastFee, 9)} ETH`);
      return { ok: true, code: 'pinned', detail: `block ${block}`, record: sent, block, time, feeWei: this.lastFee };
    } catch (e) {
      const detail = explainCdpError(e);
      // The request stays in flight: resent at the next poll, then with backoff.
      const left = readInflight(this.o.dir) !== null;
      if (left) {
        this.sendFailures++;
        this.retryAt = this.now() + resendDelayMs(this.sendFailures);
      }
      const delay = this.retryAt - this.now();
      this.log(`anchor failed: ${detail}${left && delay > 0 ? ` (resent in ${Math.round(delay / 1000)} s)` : ''}`);
      // A timed-out send is simply resent (same request, same key, same transaction). Only when
      // resending keeps failing while its nonce is used on chain did it go out unrecorded.
      if (resend && this.mode === 'journal' && resend.nonce !== undefined && this.address && ++this.resendFailures >= 3) {
        const sent = await sentCount(this.rpc, this.address).catch(() => undefined);
        if (sent !== undefined && sent > resend.nonce) {
          this.stuck = true;
          this.outOfStep = `the anchor with nonce ${resend.nonce} was sent but not recorded: find it on BaseScan, then npm run journal:anchor -- --adopt <tx>`;
          this.log(`ALARM: ${this.outOfStep}`);
          return { ok: false, code: 'out_of_step', detail: this.outOfStep };
        }
      }
      if (/insufficient funds|exceeds balance|not enough/i.test(detail)) {
        // A claim at the next quiet poll (still at most hourly), whatever the floor says: the chain just said no.
        this.needGas = true;
        this.lastGasCheckAt = 0;
        return { ok: false, code: 'no_gas', detail: 'out of test ETH: the faucet tops it up hourly' };
      }
      return { ok: false, code: 'error', detail };
    }
  }

  /** Not the owner: ask it through .anchor.request, then wait for records covering every head waiting to be pinned. */
  private async follow(): Promise<PinResult> {
    const lock = readAnchorLock(this.o.dir);
    if (!lock) return { ok: false, code: 'no_answer', detail: 'nobody pins this journal right now: try again in a moment' };
    if (lock.v !== 2) return { ok: false, code: 'no_answer', detail: `pid ${lock.pid} pins this journal every ${lock.everyMin ?? this.o.env.anchorEveryMin} min and takes no requests (an older version)` };
    const ageMs = lock.beat ? this.now() - Date.parse(lock.beat) : Infinity;
    if (!(ageMs < FRESH_BEAT_MS)) return { ok: false, code: 'no_answer', detail: `pid ${lock.pid} pins this journal but hasn't answered for ${Number.isFinite(ageMs) ? `${Math.round(ageMs / 1000)} s` : 'a while'} (busy or stopped)` };
    const st = this.status();
    if (!st.next.length && !st.inflight) return { ok: false, code: 'nothing_new', detail: nothingNewDetail(st) };
    // The owner resends a request in flight before anything new; otherwise each day's newest entry.
    const want = st.inflight ?? st.next;
    requestPin(this.o.dir, this.pid, this.now());
    const end = this.now() + (this.o.followMs ?? 45_000);
    while (this.now() < end) {
      await this.sleep(1000);
      const recs = readAnchors(this.o.dir);
      const covering = want.map((w) => recs.findIndex((r) => r.heads.some((h) => h.day === w.day && h.seq >= w.seq)));
      if (covering.some((i) => i < 0)) continue;
      const rec = recs[Math.max(...covering)]!;
      const rc = await waitForReceipt(this.rpc, rec.tx, { maxMs: this.o.receiptMs ?? 90_000, now: this.now, sleep: this.sleep });
      if (!rc) return { ok: false, code: 'sent', detail: 'sent by the watcher, not mined within 90 s', record: rec };
      if (Number(rc.status) !== 1) return { ok: false, code: 'error', detail: 'the transaction failed on chain', record: rec };
      const block = Number(rc.blockNumber);
      const time = await this.blockTime(rc.blockNumber).catch(() => rec.at);
      this.chain.set(rec.tx, { block, time });
      return { ok: true, code: 'pinned', detail: `block ${block}`, record: rec, block, time, feeWei: feeWei(rc) };
    }
    return { ok: false, code: 'no_answer', detail: `the anchoring process (pid ${lock.pid}) did not pin within ${Math.round((this.o.followMs ?? 45_000) / 1000)} s` };
  }

  /** Gas outside any pin: the balance at most every 10 min, a faucet claim at most hourly. */
  private async gas(): Promise<void> {
    if (!this.wallet || !this.address || this.gasBusy || this.now() - this.lastGasCheckAt < 10 * 60_000) return;
    this.gasBusy = true;
    this.lastGasCheckAt = this.now();
    try {
      const bal = await balanceOf(this.rpc, this.address);
      const byFee = this.lastFee ? GAS_FLOOR_ANCHORS * this.lastFee : 0n;
      const floor = byFee > GAS_FLOOR_WEI ? byFee : GAS_FLOOR_WEI;
      if ((bal >= floor && !this.needGas) || this.now() - this.lastClaimAt < 3_600_000) return;
      this.lastClaimAt = this.now();
      this.log(`gas: ${fmtEth(bal)} ETH${bal < floor ? `, under ${fmtEth(floor)}` : ' and a send failed for gas'}: a faucet claim`);
      this.needGas = false;
      await this.wallet.fund(this.rpc, { minWei: bal + 1n, maxClaims: 1, log: this.log, sleep: this.sleep });
    } catch (e) {
      this.log(`faucet: ${explainCdpError(e)}`);
    } finally {
      this.gasBusy = false;
    }
  }

  private async blockTime(blockNumber: string): Promise<string> {
    const b = await this.rpc.call<RpcBlock>('eth_getBlockByNumber', [blockNumber, false]);
    return new Date(Number(b.timestamp) * 1000).toISOString();
  }

  /** The newest anchor's block, for the lens (once per transaction). */
  private async refreshChain(): Promise<void> {
    const last = readAnchors(this.o.dir).at(-1);
    if (!last || this.chain.has(last.tx)) return;
    try {
      const rc = await this.rpc.call<RpcReceipt | null>('eth_getTransactionReceipt', [last.tx]);
      if (rc && Number(rc.status) === 1) this.chain.set(last.tx, { block: Number(rc.blockNumber), time: await this.blockTime(rc.blockNumber) });
    } catch {
      /* the lens shows the record's own time */
    }
  }

  /** What the lens and Telegram show: files only, plus chain facts already fetched. Cheap and synchronous. */
  status(): AnchorStatus {
    const now = this.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const dir = this.o.dir;
    const records = existsSync(dir) ? readAnchors(dir) : [];
    const snaps = existsSync(dir) ? snapshotDays(dir) : [];
    const today = snaps.find((s) => s.day === day);
    const entries = today?.seq ?? 0;
    const pinnedToday = records.reduce((m, r) => Math.max(m, ...r.heads.filter((h) => h.day === day).map((h) => h.seq)), 0);
    const pinned = Math.min(pinnedToday, entries);
    const last = records.at(-1);
    const facts = last ? this.chain.get(last.tx) : undefined;
    const { pending: next, alarms, newer } = pendingHeads(snaps, records);
    if (this.outOfStep) alarms.push({ day, reason: this.outOfStep });
    const inflight = existsSync(dir) ? readInflight(dir) : null;
    const caps = this.o.demoCaps ?? DEMO_CAPS;
    return {
      mode: this.mode,
      ...(this.mode === 'off' ? { reason: this.reason } : {}),
      address: this.address,
      role: this.role,
      heldBy: this.heldBy,
      everyMin: this.cadenceMin(records, now),
      today: { day, entries, chainOk: !today?.broken, head: today?.head, pinned },
      last: last ? { tx: last.tx, url: txUrl(last.tx), at: last.at, heads: last.heads, ...(facts ?? {}) } : undefined,
      pending: newer,
      next,
      ...(inflight ? { inflight: inflight.heads } : {}),
      alarms,
      budget: { used: anchorsThisMonth(records, now), cap: MONTHLY_BUDGET },
      ...(this.mode === 'demo' ? { demo: { usedThisRun: this.demoUsed, capRun: caps.run, usedThisMonth: readDemoLedger(this.o.root, now).count, capMonth: caps.month } } : {}),
    };
  }
}
