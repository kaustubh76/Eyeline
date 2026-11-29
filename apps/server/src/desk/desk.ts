/**
 * EYELINE Desk: the cross-exchange funding desk behind the lens.
 *
 * Board (public data, 5 venues) -> carry engine -> pairs on real testnets or
 * paper twins -> a 30 s monitor for the two moments that cost money away from
 * a screen: a leg nearing liquidation, and the carry flipping against you.
 * The monitor raises events; it never trades a wearer's pairs: money moves
 * only on a tap. The one exception is the paper experiment, which closes its
 * own pairs by its published rule (see experimentExits).
 * Paper legs are liquidated the way their venue would (see liquidations).
 */
import { existsSync, readFileSync } from 'node:fs';
import type { Journal } from '../journal.js';
import type { Store } from '../store.js';
import type { FundingBoard } from './board.js';
import { CARD_RULES, cardWorthy, DEFAULT_PARAMS, realizedAprPct, scan, withBooks, type Carry, type CarryParams } from './carry.js';
import { liqEstimate, PaperBook, PaperVenue } from './paper.js';
import { GUARD, PairBook, PairExecutor, pairHealth, type Pair, type PairHealth } from './pairs.js';
import { DEFAULT_TAKER, VENUE_LABEL, VENUES, type LegVenue, type VenueId } from './types.js';

export type DeskEvent =
  | { type: 'guard'; h: PairHealth; level: 'attention' | 'urgent' }
  | { type: 'flip'; h: PairHealth }
  | { type: 'unhedged'; pair: Pair; error: string };

export interface DeskOptions {
  /** Real testnet legs by venue (Hyperliquid, Deribit); every other venue trades on its paper twin. */
  real?: Partial<Record<VenueId, LegVenue>>;
  leverage?: number;
  tickMs?: number;
  accrueEveryMs?: number;
  log?: (m: string) => void;
  now?: () => number;
  /** Default notional per leg for lens cards. */
  sizeUsd?: number;
  maxLegUsd?: number;
}

const LOCK = 'desk/lock.json';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class Desk {
  readonly paper: PaperBook;
  readonly pairs: PairBook;
  readonly exec: PairExecutor;
  private readonly paperVenues = new Map<VenueId, PaperVenue>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastAccrue = 0;
  private listeners: ((e: DeskEvent) => void)[] = [];
  private levels = new Map<string, string>();
  private flips = new Set<string>();
  private unhedgedSeen = new Set<string>();
  private exitNoted = new Set<string>();
  /** A failed experiment close is retried after this time, not every tick (each attempt is journaled). */
  private exitRetryAt = new Map<string, number>();
  private ticking: Promise<void> | null = null;
  /** False when another process runs this desk: then this one only reads. */
  owner = false;

  constructor(
    readonly board: FundingBoard,
    private readonly store: Store,
    readonly journal: Journal | null,
    private readonly o: DeskOptions = {},
  ) {
    this.paper = new PaperBook(store);
    this.pairs = new PairBook(store);
    for (const v of VENUES) this.paperVenues.set(v, new PaperVenue(v, board, this.paper, { leverage: o.leverage ?? 3 }));
    this.exec = new PairExecutor((v) => this.venue(v), this.pairs, board, journal, { now: o.now, log: o.log });
  }

  private now() {
    return this.o.now?.() ?? Date.now();
  }

  get sizeUsd() {
    return this.o.sizeUsd ?? 200;
  }

  get maxLegUsd() {
    return this.o.maxLegUsd ?? 500;
  }

  /** Use a real testnet account for this venue's legs (null: back to its paper twin). */
  setReal(v: VenueId, leg: LegVenue | null): void {
    this.o.real = { ...this.o.real };
    if (leg) this.o.real[v] = leg;
    else delete this.o.real[v];
  }

  /** Real testnet legs in use, e.g. ["HL testnet", "Deribit testnet"]. */
  realLegs(): string[] {
    return Object.values(this.o.real ?? {}).map((l) => l!.label);
  }

  /** Where a leg on this venue trades: its real testnet account, or its paper twin. */
  venue(v: VenueId): LegVenue {
    return this.o.real?.[v] ?? this.paperVenues.get(v)!;
  }

  /** Venues a carry may use as a leg: real, or a paper twin with a reachable book. */
  tradable(v: VenueId): boolean {
    if (this.o.real?.[v]) return true;
    const h = this.board.health().find((x) => x.venue === v);
    return Boolean(h?.up && !h.fundingOnly);
  }

  params(sizeUsd = this.sizeUsd): CarryParams {
    return { ...DEFAULT_PARAMS, sizeUsd, fees: DEFAULT_TAKER, tradable: (v) => this.tradable(v) };
  }

  on(fn: (e: DeskEvent) => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((x) => x !== fn);
    };
  }

  private emit(e: DeskEvent) {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch (err) {
        this.o.log?.(`desk: listener failed (${(err as Error).message})`);
      }
    }
  }

  /** Take the single-writer lock; another live process keeps it, and this desk only reads. */
  private lock(): boolean {
    const p = this.store.path(LOCK);
    if (existsSync(p)) {
      try {
        const held = JSON.parse(readFileSync(p, 'utf8')) as { pid: number };
        if (held.pid !== process.pid && alive(held.pid)) return false;
      } catch {
        /* stale or broken lock: take it */
      }
    }
    this.store.write(LOCK, { pid: process.pid, startedAt: new Date(this.now()).toISOString() });
    return true;
  }

  async start(): Promise<boolean> {
    this.owner = this.lock();
    await this.board.start();
    if (!this.owner) {
      this.o.log?.('desk: another EYELINE process runs the desk; this one shows it read-only');
      return false;
    }
    this.timer ??= setInterval(() => void this.tick(), this.o.tickMs ?? 30_000);
    this.timer.unref?.();
    void this.tick();
    return true;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.board.stop();
    if (this.owner) this.store.remove(LOCK);
  }

  /** Open pairs (re-read from disk when another process owns the desk). */
  openPairs(): Pair[] {
    if (!this.owner) return new PairBook(this.store).open();
    return this.pairs.open();
  }

  /** Health of every open pair, with the latest positions. */
  async health(): Promise<PairHealth[]> {
    const out: PairHealth[] = [];
    for (const pair of this.openPairs()) {
      const [ps, pl] = await Promise.all([
        this.venue(pair.short.venue).position(pair.symbol).catch(() => null),
        this.venue(pair.long.venue).position(pair.symbol).catch(() => null),
      ]);
      out.push(pairHealth(pair, { short: ps, long: pl }, this.board));
    }
    return out;
  }

  /** Book funding, then check every pair; raise an event when a pair's state changes. */
  tick(): Promise<void> {
    if (!this.owner) return Promise.resolve();
    // One tick at a time (the experiment's closes must never run twice): a caller during a tick waits for it.
    this.ticking ??= this.tickOnce().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async tickOnce(): Promise<void> {
    for (const p of this.exec.voidReplays()) this.o.log?.(`desk: ${p.symbol} pair ${p.id} is void: ${p.void!.reason}`);
    await this.experimentTick().catch((e) => this.o.log?.(`desk: experiment check failed (${(e as Error).message})`));
    if (this.now() - this.lastAccrue >= (this.o.accrueEveryMs ?? 300_000)) {
      this.lastAccrue = this.now();
      for (const p of this.pairs.open()) await this.exec.accrue(p).catch((e) => this.o.log?.(`desk: funding for ${p.id} failed (${(e as Error).message})`));
    }
    await this.liquidations().catch((e) => this.o.log?.(`desk: liquidation check failed (${(e as Error).message})`));
    const hs = await this.health();
    for (const h of hs) {
      const id = h.pair.id;
      // The desk demo's scripted shock is not the market: an experiment pair in that coin raises no
      // guard or flip from it (no card to tap, no Telegram alert), and its exits wait it out too.
      if (h.pair.tag && this.board.isShocked(h.pair.symbol)) continue;
      const level = h.level;
      const before = this.levels.get(id) ?? 'ok';
      this.levels.set(id, level);
      if (level !== 'ok' && level !== before && !(before === 'urgent' && level === 'attention')) {
        this.journal?.record({ event: 'guard', actor: 'monitor', symbol: h.pair.symbol, pair: id, venue: h.worst.leg.label, data: { level, distPct: round(h.worst.distPct), mark: h.worst.mark, liqPx: h.worst.liqPx, demo: this.board.demoShockActive || undefined } }, this.o.log);
        this.emit({ type: 'guard', h, level });
      }
      if (h.flipped && !this.flips.has(id)) {
        this.flips.add(id);
        this.journal?.record({ event: 'flip', actor: 'monitor', symbol: h.pair.symbol, pair: id, data: { carryNowAprPct: round(h.carryNowAprPct), netUsd: round(h.netUsd) } }, this.o.log);
        this.emit({ type: 'flip', h });
      } else if (!h.flipped) this.flips.delete(id);
      // Once per pair, not every tick: the alert reaches the lens and Telegram.
      if (h.pair.status === 'unhedged' && !this.unhedgedSeen.has(id)) {
        this.unhedgedSeen.add(id);
        this.emit({ type: 'unhedged', pair: h.pair, error: h.pair.note ?? 'legs no longer match' });
      }
    }
    await this.experimentExits(hs).catch((e) => this.o.log?.(`desk: experiment exit failed (${(e as Error).message})`));
  }

  /**
   * Paper legs are liquidated the way their venue would do it: when the
   * venue's mark reaches the leg's liquidation price (isolated margin at the
   * desk's leverage). Where the venue publishes mark-price candles (Bybit),
   * those catch a wick between two 30 s samples and any gap while the desk
   * was down; elsewhere the sampled mark decides. Never during the desk demo's
   * scripted shock, which stops short of liquidation by design.
   */
  private async liquidations(): Promise<void> {
    if (this.board.demoShockActive) return;
    const now = this.now();
    let checked = false;
    for (const pair of this.pairs.open()) {
      for (const k of ['short', 'long'] as const) {
        const leg = pair[k];
        const v = this.venue(leg.venue);
        if (!(leg.qty > 0) || !(v instanceof PaperVenue)) continue;
        const liqPx = liqEstimate(leg.entryPx, leg.side, v.leverage, GUARD.mmr);
        const dir = leg.side === 'long' ? 'below' : 'above';
        const other = pair[k === 'short' ? 'long' : 'short'];
        const mark = this.board.ticker(leg.venue, pair.symbol)?.mark ?? this.board.ticker(other.venue, pair.symbol)?.mark;
        const distPct = mark ? (Math.abs(mark - liqPx) / mark) * 100 : undefined;
        let at: number | null = null;
        let source = '';
        const feed = this.board.feed(leg.venue);
        const from = leg.checkedTo ?? pair.openedAt;
        const due = now - from >= 300_000 || (distPct !== undefined && distPct < GUARD.attentionPct && now - from >= 30_000);
        if (feed?.markCross && due) {
          const hit = await feed.markCross(pair.symbol, liqPx, dir, from, now).catch(() => undefined);
          if (hit !== undefined) {
            leg.checkedTo = now;
            checked = true;
            if (hit !== null) {
              at = hit;
              source = `${VENUE_LABEL[leg.venue]} mark-price candles`;
            }
          }
        }
        if (at === null && mark !== undefined && (dir === 'below' ? mark <= liqPx : mark >= liqPx)) {
          at = now;
          source = `${VENUE_LABEL[leg.venue]} mark ${mark}`;
        }
        if (at === null) continue;
        if (await this.exec.liquidate(pair, k, { liqPx, leverage: v.leverage, at, source })) {
          this.o.log?.(`desk: LIQUIDATED ${pair.symbol} ${k} leg on ${leg.label} at ${liqPx.toPrecision(5)} (${new Date(at).toISOString()}, ${source})`);
        }
      }
    }
    if (checked) this.pairs.save();
  }

  /**
   * The paper experiment's rule, as journaled when it started: a pair is held
   * until its carry flips or the guard fires (urgent), then both legs are
   * closed; a pair left with one leg (the other liquidated) has that leg
   * closed. Only the experiment's own pairs: a wearer's pairs move only on a
   * tap. A close waits until every open leg has a reachable book, so it can
   * never close one leg and strand the other.
   */
  private async experimentExits(hs: PairHealth[]): Promise<void> {
    const st = this.experiment();
    if (!st) return;
    for (const h of hs) {
      const p = h.pair;
      if (p.tag !== st.tag || p.status === 'closed') continue;
      // The desk demo's scripted shock is not the market: the experiment neither exits nor books on it.
      if (this.board.isShocked(p.symbol)) continue;
      const reason = p.status === 'unhedged' ? 'one leg left' : h.level === 'urgent' ? 'guard' : h.flipped ? 'flip' : null;
      if (!reason) continue;
      const legs = [p.short, p.long].filter((l) => l.qty > 0);
      const blocked = (await Promise.all(legs.map((l) => this.board.book(l.venue, p.symbol).then(() => '', () => l.label)))).filter(Boolean);
      const key = `${p.id}:${reason}`;
      if (blocked.length) {
        if (!this.exitNoted.has(`${key}:blocked`)) {
          this.exitNoted.add(`${key}:blocked`);
          this.o.log?.(`desk: experiment closes ${p.symbol} (${reason}) once ${blocked.join(' and ')} has a reachable book`);
        }
        continue;
      }
      if (!this.exitNoted.has(key)) {
        this.exitNoted.add(key);
        this.journal?.record({ event: 'experiment', actor: 'cli', symbol: p.symbol, pair: p.id, reason, data: { exit: true, tag: st.tag, carryNowAprPct: round(h.carryNowAprPct), distPct: round(h.worst.distPct), netUsd: round(h.netUsd) } }, this.o.log);
      }
      if (this.now() < (this.exitRetryAt.get(p.id) ?? 0)) continue;
      const r = await this.exec.trim(p.id, 1, { clientId: `${p.id}-exit`, actor: 'cli', tag: st.tag });
      if (r.ok) {
        this.exitRetryAt.delete(p.id);
        this.o.log?.(`desk: experiment closed ${p.symbol} (${reason}) | net ${money(this.result(r.pair).netUsd)}`);
      } else {
        this.exitRetryAt.set(p.id, this.now() + 300_000);
        this.o.log?.(`desk: experiment could not close ${p.symbol} yet (retry in 5 min): ${r.error}`);
      }
    }
  }

  /** A pair's money so far: funding - fees + realized price PnL (+ open price PnL when given). */
  result(p: Pair, upnlUsd = 0): { fundingUsd: number; feesUsd: number; priceUsd: number; netUsd: number } {
    const fundingUsd = p.short.fundingUsd + p.long.fundingUsd;
    const feesUsd = p.short.feeUsd + p.long.feeUsd;
    const priceUsd = p.realizedUsd + upnlUsd;
    return { fundingUsd, feesUsd, priceUsd, netUsd: fundingUsd - feesUsd + priceUsd };
  }

  /** Every pair the experiment ever opened, closed ones included (for the record in docs/BUSINESS.md). */
  experimentPairs(): Pair[] {
    const st = this.experiment();
    if (!st) return [];
    return (this.owner ? this.pairs : new PairBook(this.store)).all().filter((p) => p.tag === st.tag);
  }

  /** Best carries right now, priced against the live books at `sizeUsd`. */
  async opportunities(n = 5, sizeUsd = this.sizeUsd): Promise<Carry[]> {
    const p = this.params(sizeUsd);
    const ranked = scan(this.board.bySymbol(2), p).slice(0, n * 3);
    const priced: Carry[] = [];
    await Promise.all(
      ranked.map(async (c) => {
        const s = this.board.ticker(c.short.venue, c.symbol);
        const l = this.board.ticker(c.long.venue, c.symbol);
        const [bs, bl] = await Promise.all([this.board.book(c.short.venue, c.symbol).catch(() => null), this.board.book(c.long.venue, c.symbol).catch(() => null)]);
        const q = s && l && bs && bl ? withBooks(c, s, l, { short: bs, long: bl }, p) : null;
        if (q) priced.push(q);
      }),
    );
    return priced.sort((a, b) => b.netAprPct - a.netAprPct).slice(0, n);
  }

  /** Funding spread these two venues actually settled over the last `windowH` hours. */
  async realizedApr(c: Pick<Carry, 'symbol' | 'short' | 'long'>, windowH = 24): Promise<number | undefined> {
    const to = this.now();
    const from = to - windowH * 3_600_000;
    const fs = this.board.feed(c.short.venue);
    const fl = this.board.feed(c.long.venue);
    if (!fs || !fl) return undefined;
    const [hs, hl] = await Promise.all([fs.fundingHistory(c.symbol, from, to).catch(() => null), fl.fundingHistory(c.symbol, from, to).catch(() => null)]);
    if (!hs?.length || !hl?.length) return undefined;
    return realizedAprPct(hs, hl, windowH);
  }

  /** The carry worth a lens card right now, if any (net, breakeven and 24 h realized rules). */
  async best(sizeUsd = this.sizeUsd, o: { exclude?: ReadonlySet<string> } = {}): Promise<{ carry: Carry; realized24hAprPct: number } | null> {
    for (const c of await this.opportunities(5 + (o.exclude?.size ?? 0), sizeUsd)) {
      if (!cardWorthy(c) || o.exclude?.has(c.symbol)) continue;
      // A pair is only offered if both legs can be managed later: a venue that failed to load in
      // the last 10 minutes could leave a trim with one leg done (UNHEDGED).
      if (this.board.shaky(c.short.venue) || this.board.shaky(c.long.venue)) continue;
      const r = await this.realizedApr(c);
      if (r !== undefined && r >= CARD_RULES.minNetAprPct) return { carry: c, realized24hAprPct: r };
    }
    return null;
  }

  /**
   * The paper experiment as a standing order: started once (rule journaled), then
   * every `everyMs` the engine re-applies the same rule and opens what passes,
   * until `n` experiment pairs are open. Nobody picks the pairs.
   */
  startExperiment(n: number, usd: number): ExperimentState {
    const cur = this.store.read<ExperimentState | null>(EXPERIMENT, null);
    if (cur) return cur;
    const state: ExperimentState = { n, usd, tag: `experiment-${new Date(this.now()).toISOString().slice(0, 10)}`, startedAt: new Date(this.now()).toISOString(), lastCheckAt: 0 };
    this.store.write(EXPERIMENT, state);
    this.journal?.record({ event: 'experiment', actor: 'cli', data: { started: true, n, usd, tag: state.tag, rule: ruleText(n, usd), checksEveryMin: 30 } }, this.o.log);
    return state;
  }

  experiment(): ExperimentState | null {
    return this.store.read<ExperimentState | null>(EXPERIMENT, null);
  }

  private async experimentTick(everyMs = 1_800_000): Promise<void> {
    const st = this.experiment();
    if (!st || this.now() - st.lastCheckAt < everyMs) return;
    st.lastCheckAt = this.now();
    this.store.write(EXPERIMENT, st);
    const open = this.pairs.open().filter((p) => p.tag === st.tag);
    const want = st.n - open.length;
    if (want <= 0) return;
    const { chosen, considered } = await this.selectExperiment(st.n + open.length, st.usd);
    const fresh = chosen.filter((c) => !open.some((p) => p.symbol === c.symbol) && !this.board.isShocked(c.symbol)).slice(0, want);
    if (!fresh.length) {
      this.o.log?.(`desk: experiment check - nothing passes the rule yet (best: ${considered.slice(0, 2).map((c) => `${c['symbol']} ${c['netAprPct']}%`).join(', ') || 'none'})`);
      return;
    }
    this.journal?.record({ event: 'experiment', actor: 'cli', data: { check: true, tag: st.tag, considered } }, this.o.log);
    for (const c of fresh) {
      // One client id per open: a coin opened again after its close must trade again, not get its first fills back.
      const nth = this.pairs.all().filter((p) => p.tag === st.tag && p.symbol === c.symbol).length + 1;
      const clientId = nth === 1 ? `${st.tag}-${c.symbol}` : `${st.tag}-${c.symbol}-${nth}`;
      const r = await this.exec.open(c, st.usd, { clientId, actor: 'cli', tag: st.tag });
      if (r.ok) this.o.log?.(`desk: experiment opened ${c.symbol} (${r.pair.short.label} / ${r.pair.long.label}, ${c.netAprPct.toFixed(0)}% net)`);
      else this.o.log?.(`desk: experiment could not open ${c.symbol}: ${r.error}`);
    }
  }

  /** The experiment's selection, without opening anything (`npm run desk:run -- --dry-run`). */
  async selectExperiment(n = 3, usd = 1000): Promise<{ chosen: Carry[]; considered: Record<string, unknown>[]; rule: string }> {
    const candidates = await this.opportunities(n * 5, usd);
    const chosen: Carry[] = [];
    const considered: Record<string, unknown>[] = [];
    for (const c of candidates) {
      if (chosen.length >= n) break;
      const base = { symbol: c.symbol, short: c.short.venue, long: c.long.venue, netAprPct: round(c.netAprPct), breakevenH: round(c.breakevenH) };
      if (!cardWorthy(c)) {
        considered.push({ ...base, skipped: 'card rules' });
        continue;
      }
      const realized = await this.realizedApr(c);
      if (realized === undefined || realized < CARD_RULES.minNetAprPct) {
        considered.push({ ...base, realized24hAprPct: realized === undefined ? null : round(realized), skipped: 'settled 24h spread below 15% APR' });
        continue;
      }
      chosen.push(c);
      considered.push({ ...base, realized24hAprPct: round(realized), chosen: true });
    }
    return { chosen, considered, rule: ruleText(n, usd) };
  }

  /** Funding booked today (UTC), from the journal; a void pair's funding never happened. */
  fundingToday(): number {
    if (!this.journal) return 0;
    const voided = new Set((this.owner ? this.pairs : new PairBook(this.store)).all().filter((p) => p.void).map((p) => p.id));
    return this.journal.read().reduce((a, e) => a + (e.event === 'funding' && !(e.pair && voided.has(e.pair)) ? Number(e.data?.['usd'] ?? 0) : 0), 0);
  }
}

const round = (v: number | undefined, d = 2) => (v === undefined || !Number.isFinite(v) ? undefined : Number(v.toFixed(d)));
const money = (v: number) => `${v < 0 ? '-' : '+'}$${Math.abs(v).toFixed(2)}`;

const EXPERIMENT = 'desk/experiment.json';

export interface ExperimentState {
  n: number;
  usd: number;
  tag: string;
  startedAt: string;
  lastCheckAt: number;
}

export const ruleText = (n: number, usd: number) =>
  `up to ${n} pairs, best net APR first (7-day hold, after fees + slippage), each needing net >= ${CARD_RULES.minNetAprPct}%, breakeven <= ${CARD_RULES.maxBreakevenH}h and a settled 24h spread >= ${CARD_RULES.minNetAprPct}% APR; $${usd}/leg on paper twins; re-checked every 30 min; held until a flip or the guard`;

export { GUARD };
