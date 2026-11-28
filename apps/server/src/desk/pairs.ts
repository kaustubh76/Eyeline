/**
 * Pairs: one funding-carry position = a short leg on one venue and a long leg
 * on another, the same number of coins. Both legs or none:
 *   - the riskier leg goes first; if the second leg fails, the first is
 *     unwound at once (reduce-only);
 *   - if the unwind fails too, the pair is UNHEDGED and says so, loudly.
 * Funding is booked from each venue's settled funding history, so the
 * numbers are what the venues actually paid.
 */
import type { Journal } from '../journal.js';
import type { Store } from '../store.js';
import type { FundingBoard } from './board.js';
import { aprPct, hourly, realizedAprPct, type Carry } from './carry.js';
import { liqEstimate, PaperVenue } from './paper.js';
import { decimals } from './venues/common.js';
import { VENUE_LABEL, type LegFill, type LegPosition, type LegVenue, type LotRule, type VenueId } from './types.js';

export interface PairLeg {
  venue: VenueId;
  side: 'long' | 'short';
  mode: 'paper' | 'testnet';
  label: string;
  qty: number;
  entryPx: number;
  feeUsd: number;
  fundingUsd: number;
  /** Funding booked up to (and including) this settlement time. */
  fundedUntil: number;
  orderIds: string[];
  /** The venue's mark-price history has been checked against this leg's liquidation price up to here. */
  checkedTo?: number;
}

export interface Pair {
  id: string;
  symbol: string;
  status: 'open' | 'closed' | 'unhedged';
  actor: 'lens' | 'cli';
  tag?: string;
  openedAt: number;
  closedAt?: number;
  sizeUsd: number;
  short: PairLeg;
  long: PairLeg;
  /** The carry as priced when it was opened. */
  entry: { netAprPct: number; grossAprPct: number; basisPct: number; feesPct: number; slippagePct: number };
  /** Price PnL realized by trims/closes, both legs. */
  realizedUsd: number;
  note?: string;
  /** Set when the pair never existed on the venue (its fills belong to an earlier pair): closed, kept for the record, out of every total. */
  void?: { reason: string; replayOf: string; at: number };
}

const FILE = 'desk/pairs.json';

export class PairBook {
  private pairs: Pair[];
  constructor(private readonly store: Store) {
    this.pairs = store.read<{ pairs: Pair[] }>(FILE, { pairs: [] }).pairs;
  }
  all(): Pair[] {
    return this.pairs;
  }
  open(): Pair[] {
    return this.pairs.filter((p) => p.status !== 'closed');
  }
  get(id: string): Pair | undefined {
    return this.pairs.find((p) => p.id === id);
  }
  add(p: Pair): void {
    this.pairs.push(p);
    this.save();
  }
  save(): void {
    this.store.write(FILE, { pairs: this.pairs });
  }
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

/** A step both venues accept (their least common multiple) and the larger minimum. */
export function commonLot(a: LotRule, b: LotRule): LotRule {
  const d = Math.min(12, Math.max(decimals(a.step), decimals(b.step)));
  const A = Math.round(a.step * 10 ** d);
  const B = Math.round(b.step * 10 ** d);
  const step = A && B ? (A / gcd(A, B)) * B / 10 ** d : Math.max(a.step, b.step);
  return { step, min: Math.max(a.min, b.min, step), minNotionalUsd: Math.max(a.minNotionalUsd ?? 0, b.minNotionalUsd ?? 0) || undefined };
}

/** Round down to the lot grid, without float dust. */
export function roundLot(qty: number, lot: LotRule): number {
  const d = Math.min(12, decimals(lot.step));
  const q = Math.floor(qty / lot.step + 1e-9) * lot.step;
  return Number(q.toFixed(d));
}

export type PairResult =
  | { ok: true; pair: Pair; fills: LegFill[] }
  | { ok: false; stage: 'size' | 'leg1' | 'leg2' | 'unwind' | 'trim'; error: string; fills: LegFill[]; unhedged?: boolean; pair?: Pair };

export interface ExecOptions {
  /** Card id: every order's client id derives from it, so one card fills once. */
  clientId: string;
  actor: 'lens' | 'cli';
  tag?: string;
  session?: string;
}

export class PairExecutor {
  constructor(
    private readonly venue: (v: VenueId) => LegVenue,
    readonly book: PairBook,
    private readonly board: FundingBoard,
    private readonly journal: Journal | null,
    private readonly o: { now?: () => number; log?: (m: string) => void } = {},
  ) {}

  private now() {
    return this.o.now?.() ?? Date.now();
  }

  private j(input: Parameters<Journal['append']>[0]) {
    this.journal?.record(input, this.o.log);
  }

  /** Coins per leg at `usd` notional, on a lot grid both venues accept. */
  async size(c: Pick<Carry, 'symbol' | 'short' | 'long'>, usd: number): Promise<{ qty: number; lot: LotRule } | { error: string }> {
    const s = this.venue(c.short.venue);
    const l = this.venue(c.long.venue);
    const [ls, ll] = await Promise.all([s.lot(c.symbol), l.lot(c.symbol)]);
    if (!ls || !ll) return { error: `no lot size for ${c.symbol} on ${!ls ? VENUE_LABEL[c.short.venue] : VENUE_LABEL[c.long.venue]}` };
    const lot = commonLot(ls, ll);
    const px = (c.short.px + c.long.px) / 2;
    const qty = roundLot(usd / px, lot);
    if (qty < lot.min) return { error: `$${usd} is below the minimum size (${lot.min} ${c.symbol})` };
    if (lot.minNotionalUsd && qty * px < lot.minNotionalUsd) return { error: `$${usd} is below the venues' minimum order` };
    return { qty, lot };
  }

  /** Open both legs of a carry, or neither. */
  async open(c: Carry, usd: number, o: ExecOptions): Promise<PairResult> {
    const sized = await this.size(c, usd);
    if ('error' in sized) {
      this.j({ event: 'pair_failed', actor: o.actor, session: o.session, symbol: c.symbol, reason: sized.error });
      return { ok: false, stage: 'size', error: sized.error, fills: [] };
    }
    const { qty } = sized;
    // Riskier leg first: the thinner market (by open interest) is the one more likely to refuse.
    const oi = (v: VenueId) => this.board.ticker(v, c.symbol)?.oiUsd ?? 0;
    const order: ('short' | 'long')[] = oi(c.short.venue) <= oi(c.long.venue) ? ['short', 'long'] : ['long', 'short'];
    const leg = (k: 'short' | 'long') => ({ k, venue: this.venue(c[k].venue), side: k === 'short' ? ('sell' as const) : ('buy' as const) });
    const first = leg(order[0]!);
    const second = leg(order[1]!);
    const fills: LegFill[] = [];

    const f1 = await first.venue.market(c.symbol, first.side, qty, { clientId: `${o.clientId}-${first.k[0]}` });
    fills.push(f1);
    // A client id seen before gets its old fill back (one card, one fill). That fill
    // already belongs to a pair: opening another on it would book a position nobody holds.
    const taken = f1.ok ? this.holder(f1.orderId) : undefined;
    if (taken) {
      const error = `order ${f1.orderId} already belongs to ${taken.id}: this client id was used before, nothing new was sent`;
      this.j({ event: 'pair_failed', actor: o.actor, session: o.session, symbol: c.symbol, reason: error });
      return { ok: false, stage: 'leg1', error, fills };
    }
    this.j({ event: f1.ok ? 'filled' : 'rejected', actor: o.actor, session: o.session, symbol: c.symbol, venue: first.venue.label, data: { leg: first.k, qty: f1.qty, px: f1.avgPx, feeUsd: f1.feeUsd, orderId: f1.orderId, error: f1.error } });
    if (!f1.ok) return { ok: false, stage: 'leg1', error: `${first.venue.label}: ${f1.error}`, fills };

    const f2 = await second.venue.market(c.symbol, second.side, f1.qty, { clientId: `${o.clientId}-${second.k[0]}` });
    fills.push(f2);
    this.j({ event: f2.ok ? 'filled' : 'rejected', actor: o.actor, session: o.session, symbol: c.symbol, venue: second.venue.label, data: { leg: second.k, qty: f2.qty, px: f2.avgPx, feeUsd: f2.feeUsd, orderId: f2.orderId, error: f2.error } });
    if (!f2.ok || f2.qty < f1.qty * 0.999) {
      // Never leave one leg alone: take the first back out at once.
      const back = f2.ok ? f1.qty - f2.qty : f1.qty;
      const u = await first.venue.market(c.symbol, first.side === 'buy' ? 'sell' : 'buy', back, { reduceOnly: true, clientId: `${o.clientId}-u` });
      fills.push(u);
      if (!u.ok) {
        this.j({ event: 'unhedged', actor: 'system', session: o.session, symbol: c.symbol, venue: first.venue.label, reason: u.error, data: { qty: back } });
        return { ok: false, stage: 'unwind', error: `${second.venue.label}: ${f2.error ?? 'partial fill'}; unwind failed: ${u.error}`, fills, unhedged: true };
      }
      this.j({ event: 'unwound', actor: 'system', session: o.session, symbol: c.symbol, venue: first.venue.label, reason: f2.error ?? 'partial fill', data: { qty: back, px: u.avgPx } });
      if (!f2.ok) return { ok: false, stage: 'leg2', error: `${second.venue.label}: ${f2.error}`, fills };
    }

    const byKey = { [first.k]: f1, [second.k]: f2 } as Record<'short' | 'long', LegFill>;
    const mk = (k: 'short' | 'long'): PairLeg => {
      const v = this.venue(c[k].venue);
      const f = byKey[k];
      return { venue: c[k].venue, side: k, mode: v.mode, label: v.label, qty: f.qty, entryPx: f.avgPx ?? c[k].px, feeUsd: f.feeUsd ?? 0, fundingUsd: 0, fundedUntil: this.now(), orderIds: f.orderId ? [f.orderId] : [] };
    };
    const pair: Pair = {
      id: `${c.symbol}-${VENUE_LABEL[c.short.venue]}-${VENUE_LABEL[c.long.venue]}-${this.now().toString(36)}`,
      symbol: c.symbol,
      status: 'open',
      actor: o.actor,
      tag: o.tag,
      openedAt: this.now(),
      sizeUsd: usd,
      short: mk('short'),
      long: mk('long'),
      entry: { netAprPct: c.netAprPct, grossAprPct: c.grossAprPct, basisPct: c.basisPct, feesPct: c.feesPct, slippagePct: c.slippagePct },
      realizedUsd: 0,
    };
    this.book.add(pair);
    this.j({ event: 'pair_opened', actor: o.actor, session: o.session, symbol: c.symbol, pair: pair.id, data: { qty: f2.qty, short: `${pair.short.label} @ ${pair.short.entryPx}`, long: `${pair.long.label} @ ${pair.long.entryPx}`, netAprPct: round(c.netAprPct), grossAprPct: round(c.grossAprPct), tag: o.tag } });
    return { ok: true, pair, fills };
  }

  /** The pair that already holds this fill, if any. */
  private holder(orderId: string | undefined): Pair | undefined {
    if (!orderId) return undefined;
    return this.book.all().find((p) => p.short.orderIds.includes(orderId) || p.long.orderIds.includes(orderId));
  }

  /**
   * A pair whose entry fills are an earlier pair's never existed: its open reused
   * a client id, and the venue returned the old fills instead of trading (the paper
   * experiment, Nov 27-28, before its client ids were unique). It is made void:
   * closed, kept for the record with the reason, out of every total. Journaled once.
   */
  voidReplays(): Pair[] {
    const owner = new Map<string, Pair>();
    const voided: Pair[] = [];
    for (const p of [...this.book.all()].sort((a, b) => a.openedAt - b.openedAt)) {
      const entry = [p.short.orderIds[0], p.long.orderIds[0]].filter((x): x is string => Boolean(x));
      const first = entry.map((id) => owner.get(id)).find(Boolean);
      if (first && !p.void) {
        const reason = `its fills (${entry.join(', ')}) are ${first.id}'s, returned again for a reused client id: no position was opened`;
        p.void = { reason, replayOf: first.id, at: this.now() };
        if (p.status !== 'closed') {
          p.status = 'closed';
          p.closedAt = this.now();
        }
        voided.push(p);
        const recorded = { fundingUsd: round(p.short.fundingUsd + p.long.fundingUsd), feesUsd: round(p.short.feeUsd + p.long.feeUsd), realizedUsd: round(p.realizedUsd) };
        this.j({ event: 'pair_void', actor: 'system', symbol: p.symbol, pair: p.id, reason, data: { replayOf: first.id, orderIds: entry, recorded, tag: p.tag } });
      }
      if (!p.void) for (const id of entry) if (!owner.has(id)) owner.set(id, p);
    }
    if (voided.length) this.book.save();
    return voided;
  }

  /** Reduce both legs by `fraction` (1 = close the pair). */
  async trim(pairId: string, fraction: number, o: ExecOptions): Promise<PairResult> {
    const pair = this.book.get(pairId);
    if (!pair || pair.status === 'closed') return { ok: false, stage: 'trim', error: 'pair not found or already closed', fills: [] };
    const s = this.venue(pair.short.venue);
    const l = this.venue(pair.long.venue);
    const closing = fraction >= 0.999;
    let qty = Math.min(pair.short.qty, pair.long.qty) * fraction;
    if (!closing) {
      const [ls, ll] = await Promise.all([s.lot(pair.symbol), l.lot(pair.symbol)]);
      if (ls && ll) qty = roundLot(qty, commonLot(ls, ll));
      if (!(qty > 0)) return { ok: false, stage: 'size', error: 'trim smaller than one lot', fills: [] };
    }
    const qs = closing ? pair.short.qty : qty;
    const ql = closing ? pair.long.qty : qty;
    // A leg that is already gone (liquidated) has nothing to close.
    const none = (leg: PairLeg, side: 'buy' | 'sell'): Promise<LegFill> => Promise.resolve({ ok: true, venue: leg.venue, symbol: pair.symbol, side, qty: 0, mode: leg.mode });
    const [fs, fl] = await Promise.all([
      qs > 0 ? s.market(pair.symbol, 'buy', qs, { reduceOnly: true, clientId: `${o.clientId}-s` }) : none(pair.short, 'buy'),
      ql > 0 ? l.market(pair.symbol, 'sell', ql, { reduceOnly: true, clientId: `${o.clientId}-l` }) : none(pair.long, 'sell'),
    ]);
    const apply = (leg: PairLeg, f: LegFill) => {
      if (!f.ok) return;
      const exit = f.avgPx ?? leg.entryPx;
      pair.realizedUsd += (leg.side === 'short' ? leg.entryPx - exit : exit - leg.entryPx) * f.qty;
      leg.feeUsd += f.feeUsd ?? 0;
      leg.qty = Number(Math.max(0, leg.qty - f.qty).toFixed(12));
      if (f.orderId) leg.orderIds.push(f.orderId);
    };
    apply(pair.short, fs);
    apply(pair.long, fl);
    const mismatch = Math.abs(pair.short.qty - pair.long.qty) > Math.max(pair.short.qty, pair.long.qty) * 0.001;
    if (pair.short.qty === 0 && pair.long.qty === 0) {
      pair.status = 'closed';
      pair.closedAt = this.now();
    } else if (mismatch) pair.status = 'unhedged';
    this.book.save();
    const event = pair.status === 'closed' ? 'pair_closed' : mismatch ? 'unhedged' : 'pair_trimmed';
    this.j({
      event,
      actor: o.actor,
      session: o.session,
      symbol: pair.symbol,
      pair: pair.id,
      reason: [fs.error && `${s.label}: ${fs.error}`, fl.error && `${l.label}: ${fl.error}`].filter(Boolean).join('; ') || undefined,
      data: { fraction, short: fs.ok ? { qty: fs.qty, px: fs.avgPx } : null, long: fl.ok ? { qty: fl.qty, px: fl.avgPx } : null, left: { short: pair.short.qty, long: pair.long.qty } },
    });
    if (!fs.ok || !fl.ok) return { ok: false, stage: 'trim', error: [fs.error && `${s.label}: ${fs.error}`, fl.error && `${l.label}: ${fl.error}`].filter(Boolean).join('; '), fills: [fs, fl], unhedged: mismatch, pair };
    return { ok: true, pair, fills: [fs, fl] };
  }

  /**
   * Book funding each leg earned or paid since it was last booked, from the
   * venues' settled funding history (shorts earn positive funding).
   */
  async accrue(pair: Pair): Promise<number> {
    let total = 0;
    const to = this.now();
    for (const leg of [pair.short, pair.long]) {
      if (!leg.qty) continue;
      const feed = this.board.feed(leg.venue);
      if (!feed) continue;
      const prints = await feed.fundingHistory(pair.symbol, leg.fundedUntil, to).catch(() => null);
      if (!prints?.length) continue;
      const px = this.board.ticker(leg.venue, pair.symbol)?.mark ?? leg.entryPx;
      let paid = 0;
      for (const p of prints) paid += (leg.side === 'short' ? 1 : -1) * p.rate * leg.qty * px;
      leg.fundingUsd += paid;
      leg.fundedUntil = prints[prints.length - 1]!.at;
      total += paid;
      this.j({ event: 'funding', actor: 'monitor', symbol: pair.symbol, pair: pair.id, venue: leg.label, data: { settlements: prints.length, usd: round(paid, 4), until: new Date(leg.fundedUntil).toISOString() } });
    }
    if (total !== 0) this.book.save();
    return total;
  }

  /**
   * A paper leg whose venue mark reached its liquidation price is gone, as it
   * would be on the venue: its whole isolated margin is lost (the move to the
   * liquidation price plus the maintenance margin the venue keeps), funding
   * booked after that moment is taken back, and the pair is UNHEDGED.
   * Real testnet legs are liquidated by their venue, not here.
   */
  async liquidate(pair: Pair, k: 'short' | 'long', o: { liqPx: number; leverage: number; at: number; source: string }): Promise<boolean> {
    const leg = pair[k];
    const v = this.venue(leg.venue);
    if (!(leg.qty > 0) || !(v instanceof PaperVenue) || pair.status === 'closed') return false;
    const qty = leg.qty;
    const lossUsd = (leg.entryPx * qty) / o.leverage;
    let backUsd = 0;
    if (leg.fundedUntil > o.at) {
      const prints = await this.board.feed(leg.venue)?.fundingHistory(pair.symbol, o.at, leg.fundedUntil).catch(() => null);
      const px = this.board.ticker(leg.venue, pair.symbol)?.mark ?? leg.entryPx;
      for (const p of prints ?? []) backUsd += (leg.side === 'short' ? 1 : -1) * p.rate * qty * px;
      leg.fundingUsd -= backUsd;
      leg.fundedUntil = o.at;
    }
    leg.qty = 0;
    pair.realizedUsd -= lossUsd;
    v.liquidate(pair.symbol, leg.side === 'long' ? qty : -qty, lossUsd);
    const other = pair[k === 'short' ? 'long' : 'short'];
    pair.status = other.qty > 0 ? 'unhedged' : 'closed';
    if (pair.status === 'closed') pair.closedAt = o.at;
    const when = new Date(o.at).toISOString();
    pair.note = `${k} leg liquidated on ${leg.label} at ${o.liqPx.toPrecision(5)} (${when.slice(0, 16).replace('T', ' ')} UTC)`;
    this.book.save();
    this.j({
      event: 'liquidated',
      actor: 'system',
      symbol: pair.symbol,
      pair: pair.id,
      venue: leg.label,
      reason: `mark reached the liquidation price (${o.source})`,
      data: { leg: k, qty, entryPx: leg.entryPx, liqPx: Number(o.liqPx.toPrecision(6)), leverage: o.leverage, lossUsd: round(lossUsd), fundingBackUsd: round(backUsd, 4), at: when },
    });
    return true;
  }
}

const round = (v: number, d = 2) => Number(v.toFixed(d));

/* ------------------------------ health ------------------------------ */

export const GUARD = {
  /** Distance from liquidation (%) below which the lens asks for attention. */
  attentionPct: 15,
  /** Below this the card interrupts, even mid-meeting. */
  urgentPct: 8,
  /** Predicted carry (APR %) below which the pair counts as flipped. */
  flipAprPct: -5,
  /** Margin budget per leg (isolated-equivalent leverage) and maintenance rate. */
  budgetLeverage: 3,
  mmr: 0.005,
};

export interface LegHealth {
  leg: PairLeg;
  mark?: number;
  liqPx?: number;
  /** % the price can move against this leg before liquidation. */
  distPct?: number;
  upnlUsd?: number;
}

export interface PairHealth {
  pair: Pair;
  short: LegHealth;
  long: LegHealth;
  /** The leg closest to liquidation. */
  worst: LegHealth;
  level: 'ok' | 'attention' | 'urgent';
  /** Funding spread on these two venues right now, annualized. */
  carryNowAprPct?: number;
  /** Spread actually settled over the last two settlements of the faster leg. */
  carryRecentAprPct?: number;
  flipped: boolean;
  fundingUsd: number;
  feesUsd: number;
  upnlUsd: number;
  netUsd: number;
}

/**
 * The desk budgets every leg as if it were isolated at `GUARD.budgetLeverage`:
 * a cross-margin testnet account full of test funds would otherwise put the
 * liquidation price absurdly far away. The guard uses whichever is closer:
 * the venue's own liquidation price, or the leg's budget.
 */
export function legHealth(leg: PairLeg, pos: LegPosition | null, boardMark?: number, o: { preferBoardMark?: boolean } = {}): LegHealth {
  const mark = o.preferBoardMark ? (boardMark ?? pos?.mark) : (pos?.mark ?? boardMark);
  const budget = liqEstimate(leg.entryPx, leg.side, GUARD.budgetLeverage, GUARD.mmr);
  const venueLiq = pos?.liqPx && pos.liqPx > 0 ? pos.liqPx : undefined;
  const liqPx = venueLiq === undefined ? budget : leg.side === 'short' ? Math.min(venueLiq, budget) : Math.max(venueLiq, budget);
  const distPct = mark && liqPx ? (leg.side === 'short' ? (liqPx - mark) / mark : (mark - liqPx) / mark) * 100 : undefined;
  const upnlUsd = mark !== undefined ? (leg.side === 'short' ? leg.entryPx - mark : mark - leg.entryPx) * leg.qty : pos?.upnlUsd;
  return { leg, mark, liqPx, distPct, upnlUsd };
}

export function pairHealth(
  pair: Pair,
  pos: { short: LegPosition | null; long: LegPosition | null },
  board: FundingBoard,
  recent?: { short: { rate: number }[]; long: { rate: number }[]; windowH: number },
  rules = GUARD,
): PairHealth {
  // During the desk demo's scripted shock the board's (shocked) prices win over the venues' own marks.
  const prefer = { preferBoardMark: board.demoShockActive };
  // A venue that answers with funding only (e.g. Binance via Hyperliquid) has no price: that leg
  // borrows its partner's mark (same coin), so a hedged pair never shows one leg's move as PnL.
  const ms = board.ticker(pair.short.venue, pair.symbol)?.mark ?? pos.short?.mark;
  const ml = board.ticker(pair.long.venue, pair.symbol)?.mark ?? pos.long?.mark;
  const sh = legHealth(pair.short, pos.short && { ...pos.short, mark: pos.short.mark ?? ml }, ms ?? ml, prefer);
  const lh = legHealth(pair.long, pos.long && { ...pos.long, mark: pos.long.mark ?? ms }, ml ?? ms, prefer);
  // A leg that is gone (liquidated) has no distance left to watch: the other leg is the one at risk.
  if (!(pair.short.qty > 0)) sh.distPct = undefined;
  if (!(pair.long.qty > 0)) lh.distPct = undefined;
  const worst = pair.short.qty > 0 && (!(pair.long.qty > 0) || (sh.distPct ?? Infinity) <= (lh.distPct ?? Infinity)) ? sh : lh;
  const d = worst.distPct;
  const level = d === undefined ? 'ok' : d < rules.urgentPct ? 'urgent' : d < rules.attentionPct ? 'attention' : 'ok';
  const ts = board.ticker(pair.short.venue, pair.symbol);
  const tl = board.ticker(pair.long.venue, pair.symbol);
  const carryNowAprPct = ts && tl ? aprPct(hourly(ts) - hourly(tl)) : undefined;
  const carryRecentAprPct = recent ? realizedAprPct(recent.short.map((r) => ({ at: 0, ...r })), recent.long.map((r) => ({ at: 0, ...r })), recent.windowH) : undefined;
  const flipped = (carryNowAprPct !== undefined && carryNowAprPct < rules.flipAprPct) || (carryRecentAprPct !== undefined && carryRecentAprPct < 0 && (carryNowAprPct ?? 0) < 0);
  const fundingUsd = pair.short.fundingUsd + pair.long.fundingUsd;
  const feesUsd = pair.short.feeUsd + pair.long.feeUsd;
  const upnlUsd = (sh.upnlUsd ?? 0) + (lh.upnlUsd ?? 0);
  return { pair, short: sh, long: lh, worst, level, carryNowAprPct, carryRecentAprPct, flipped, fundingUsd, feesUsd, upnlUsd, netUsd: fundingUsd - feesUsd + upnlUsd + pair.realizedUsd };
}
