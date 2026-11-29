/**
 * The Desk on the glasses: what the wearer sees and taps. Wearer delegates
 * the desk_* intents, the Desk view and desk alerts here.
 */
import { fmtPrice, fmtQty, statusCard, type Card, type DeskProvider, type Tone } from '@eyeline/conversation-kit';
import type { Journal } from '../journal.js';
import { bestCarry, evaluate, hourly, per8hPct, rankHedgeVenues, signedPct, withBooks, type Carry } from './carry.js';
import { carryCard, deskViewCard, flipCard, guardCard, pairDecisionCard, usd } from './cards.js';
import type { Desk, DeskEvent } from './desk.js';
import { VENUE_LABEL, type VenueId } from './types.js';

export interface DeskHost {
  push(card: Card): void;
  result(title: string, lines: string[], tone?: Tone): void;
  toast(text: string): void;
  undo(ms: number): Promise<{ go: true } | { go: false; why: string }>;
  /** Card id -> exchange client order id (one card, one fill). */
  clientId(cardId: string): string;
  nowMs(): number;
  session(): string | undefined;
  /** Per-conversation action budget (shared with meeting trades); null = no session limits. */
  budget(): { left: number; coolingDown: boolean } | null;
  spent(): void;
  journal: Journal;
  log(m: string): void;
}

const UNDO_MS = 1200;

export class DeskLens {
  constructor(
    private readonly desk: Desk,
    private readonly host: DeskHost,
  ) {}

  /** Price a carry for one coin on two given venues (or the best pair), against the live books. */
  async carryFor(symbol: string, usdPerLeg: number, venues?: { short: VenueId; long: VenueId }): Promise<Carry | null> {
    const p = this.desk.params(usdPerLeg);
    const list = this.desk.board.tickersFor(symbol);
    let c: Carry | null;
    if (venues) {
      const s = list.find((t) => t.venue === venues.short);
      const l = list.find((t) => t.venue === venues.long);
      if (!s || !l || s.bid === undefined || l.ask === undefined) return null;
      c = evaluate(symbol, s, l, { shortPx: s.bid, longPx: l.ask, shortMid: (s.bid + s.ask!) / 2, longMid: (l.bid! + l.ask) / 2 }, p);
    } else c = bestCarry(symbol, list, p);
    if (!c) return null;
    const s = this.desk.board.ticker(c.short.venue, symbol);
    const l = this.desk.board.ticker(c.long.venue, symbol);
    const [bs, bl] = await Promise.all([this.desk.board.book(c.short.venue, symbol).catch(() => null), this.desk.board.book(c.long.venue, symbol).catch(() => null)]);
    return (s && l && bs && bl && withBooks(c, s, l, { short: bs, long: bl }, p)) || c;
  }

  /** The framed two-leg decision for a coin (from a carry card's tap, or your own words). */
  async offer(symbol: string, usdPerLeg = this.desk.sizeUsd, o: { venues?: { short: VenueId; long: VenueId }; byVoice?: boolean; quote?: string } = {}): Promise<void> {
    this.host.push(await this.decision(symbol, usdPerLeg, o));
  }

  /** The pair decision card (journaled as offered), or a plain card saying why there is none. */
  async decision(symbol: string, usdPerLeg = this.desk.sizeUsd, o: { venues?: { short: VenueId; long: VenueId }; byVoice?: boolean; quote?: string } = {}): Promise<Card> {
    const now = this.host.nowMs();
    const c = await this.carryFor(symbol, Math.min(usdPerLeg, this.desk.maxLegUsd), o.venues);
    if (!c) return statusCard(`${symbol} CARRY: NOTHING TO OPEN`, ['no two tradable venues with live books', 'nothing was sent'], now, 70, 'attention');
    if (hourly({ rate: c.short.rate, intervalH: c.short.intervalH }) <= hourly({ rate: c.long.rate, intervalH: c.long.intervalH })) {
      return statusCard(`${symbol}: NO CARRY RIGHT NOW`, [`best short ${VENUE_LABEL[c.short.venue]} pays less than the long costs`, 'nothing was sent'], now, 70, 'attention');
    }
    const card = pairDecisionCard(c, now, {
      shortLabel: this.desk.venue(c.short.venue).label,
      longLabel: this.desk.venue(c.long.venue).label,
      startUsd: usdPerLeg,
      maxLegUsd: this.desk.maxLegUsd,
      byVoice: o.byVoice,
    });
    this.host.journal.record({ event: 'offered', actor: 'lens', session: this.host.session(), symbol, card: { id: card.id, rev: card.rev, title: card.title, lines: card.lines }, quote: o.quote, data: { netAprPct: round(c.netAprPct), short: c.short.venue, long: c.long.venue } }, this.host.log);
    return card;
  }

  /**
   * Your own words in a conversation: "put on the SOL carry, 200 a leg"
   * (a framed pair decision), "unwind the SOL carry" (a framed close of both
   * legs), "hedge half my SOL" (where a hedge earns funding: information only).
   */
  provider(positions: () => Promise<{ symbol: string; size: number; side: 'long' | 'short' }[]>): DeskProvider {
    return {
      card: async (d, nowMs) => {
        if (d.op === 'open') return this.decision(d.symbol, d.usd ?? this.desk.sizeUsd, { byVoice: true, quote: d.text });
        if (d.op === 'close') {
          const hs = (await this.desk.health()).filter((h) => h.pair.symbol === d.symbol);
          if (!hs.length) return statusCard(`NO OPEN ${d.symbol} CARRY`, ['nothing to unwind'], nowMs, 70, 'attention');
          const card = { ...flipCard(hs[0]!, nowMs), title: `UNWIND ${d.symbol} CARRY?`, priority: 92, expiresAtMs: nowMs + 30_000 };
          this.host.journal.record({ event: 'offered', actor: 'lens', session: this.host.session(), symbol: d.symbol, pair: hs[0]!.pair.id, card: { id: card.id, rev: card.rev, title: card.title, lines: card.lines }, quote: d.text }, this.host.log);
          return card;
        }
        const list = rankHedgeVenues(this.desk.board.tickersFor(d.symbol), 'short', this.desk.params());
        if (!list.length) return statusCard(`HEDGE ${d.symbol}: NO VENUE`, ['no live short venue with a book'], nowMs, 70, 'attention');
        const pos = (await positions().catch(() => [])).find((p) => p.symbol === d.symbol && p.side === 'long');
        const best = list[0]!;
        const others = list.slice(1, 3).map((v) => `${v.label} ${signedPct(per8hPct(v.earnHourly))}`).join(' | ');
        return {
          ...statusCard(`HEDGE ${d.symbol}: SHORT ON ${best.label.toUpperCase()}`, [`earns ${signedPct(per8hPct(best.earnHourly))}/8h${others ? ` | ${others}` : ''}`, pos ? `your ${d.symbol} ${pos.size} | hedge ${Number((pos.size * (d.fraction ?? 1)).toFixed(4))}` : `no ${d.symbol} long on your book`], nowMs, 75, 'attention'),
          symbol: d.symbol,
          entityKey: `hedge:${d.symbol}`,
        };
      },
    };
  }

  /** Tap on a pair decision: both legs, after the 1.2 s cancel window. */
  async open(payload: Record<string, unknown>, card: Card): Promise<void> {
    const symbol = String(payload['symbol']);
    const legUsd = Math.min(Number(payload['usd']) || this.desk.sizeUsd, this.desk.maxLegUsd);
    const venues = { short: payload['short'] as VenueId, long: payload['long'] as VenueId };
    if (!this.desk.owner) return this.host.result('DESK BUSY', ['another EYELINE process runs the desk', 'nothing was sent']);
    const b = this.host.budget();
    if (b && b.left <= 0) return this.host.result('LIMIT REACHED', ['no actions left this conversation', 'nothing was sent']);
    if (b?.coolingDown) return this.host.result('TOO SOON', ['one action every few seconds', 'nothing was sent']);
    const sl = this.desk.venue(venues.short).label;
    const ll = this.desk.venue(venues.long).label;
    this.host.push({ ...statusCard(`SENDING 2 LEGS ${symbol} $${legUsd}`, [`short ${sl} | long ${ll}`, '2x now to cancel'], this.host.nowMs(), 97, 'attention'), kind: 'result' });
    const gate = await this.host.undo(UNDO_MS);
    if (!gate.go) {
      this.host.journal.record({ event: 'cancelled', actor: 'lens', session: this.host.session(), symbol, card: snap(card), reason: gate.why }, this.host.log);
      return this.host.result('CANCELLED', [gate.why, 'nothing was sent']);
    }
    const c = await this.carryFor(symbol, legUsd, venues);
    if (!c) return this.host.result(`NOT SENT: ${symbol}`, ['venue data went stale', 'nothing was sent']);
    const r = await this.desk.exec.open(c, legUsd, { clientId: this.host.clientId(card.id), actor: 'lens', session: this.host.session() });
    this.host.spent();
    if (r.ok) {
      const p = r.pair;
      const basis = ((p.short.entryPx - p.long.entryPx) / ((p.short.entryPx + p.long.entryPx) / 2)) * 100;
      this.host.log(`desk: pair open ${p.id}`);
      return this.host.result(`DONE: ${symbol} PAIR OPEN`, [`short ${fmtQty(p.short.qty)} @ ${fmtPrice(p.short.entryPx)} ${p.short.label}`, `long ${fmtQty(p.long.qty)} @ ${fmtPrice(p.long.entryPx)} ${p.long.label}`, `basis ${basis >= 0 ? '+' : ''}${basis.toFixed(2)}% | fees ${usd(-(p.short.feeUsd + p.long.feeUsd))}`]);
    }
    if (r.unhedged) return this.host.result(`UNHEDGED: ${symbol}`, [r.error.slice(0, 80), 'close the open leg by hand'], 'attention');
    if (r.stage === 'leg2') return this.host.result('LEG 2 FAILED | LEG 1 UNWOUND', [r.error.slice(0, 80), 'you are flat on both venues']);
    return this.host.result(`NOT SENT: ${symbol}`, [r.error.slice(0, 80), 'nothing was changed']);
  }

  /** Tap on a guard or flip card: reduce both legs together. */
  async trim(payload: Record<string, unknown>, card: Card): Promise<void> {
    const pairId = String(payload['pair']);
    const fraction = Math.min(1, Math.max(0.01, Number(payload['fraction']) || 0.25));
    if (!this.desk.owner) return this.host.result('DESK BUSY', ['another EYELINE process runs the desk', 'nothing was sent']);
    const pair = this.desk.pairs.get(pairId);
    if (!pair) return this.host.result('PAIR NOT FOUND', ['nothing was sent']);
    const what = fraction >= 0.999 ? `CLOSING ${pair.symbol} BOTH LEGS` : `TRIM BOTH ${Math.round(fraction * 100)}% ${pair.symbol}`;
    this.host.push({ ...statusCard(what, [`reduce-only | ${pair.short.label} + ${pair.long.label}`, '2x now to cancel'], this.host.nowMs(), 97, 'attention'), kind: 'result' });
    const gate = await this.host.undo(UNDO_MS);
    if (!gate.go) {
      this.host.journal.record({ event: 'cancelled', actor: 'lens', session: this.host.session(), symbol: pair.symbol, pair: pairId, card: snap(card), reason: gate.why }, this.host.log);
      return this.host.result('CANCELLED', [gate.why, 'nothing was sent']);
    }
    const r = await this.desk.exec.trim(pairId, fraction, { clientId: this.host.clientId(card.id), actor: 'lens', session: this.host.session() });
    this.host.spent();
    if (r.ok) {
      const p = r.pair;
      return this.host.result(p.status === 'closed' ? `DONE: ${p.symbol} PAIR CLOSED` : `DONE: TRIMMED BOTH ${Math.round(fraction * 100)}%`, [`${p.short.label} ${p.short.qty} | ${p.long.label} ${p.long.qty} left`, `hedge intact | realized ${usd(p.realizedUsd)}`]);
    }
    return this.host.result(r.unhedged ? `UNHEDGED: ${pair.symbol}` : `NOT DONE: ${pair.symbol}`, [r.error.slice(0, 80), r.unhedged ? 'legs no longer match - check both venues' : 'nothing was changed'], 'attention');
  }

  /** Desk monitor events, as lens cards. */
  alert(e: DeskEvent): void {
    const now = this.host.nowMs();
    if (e.type === 'guard') this.host.push(guardCard(e.h, now, { demo: this.desk.board.demoShockActive }));
    else if (e.type === 'flip') this.host.push(flipCard(e.h, now));
    else this.host.push(statusCard(`UNHEDGED: ${e.pair.symbol}`, [e.error.slice(0, 80), 'legs no longer match'], now, 96, 'attention'));
  }

  async view(): Promise<Card> {
    const hs = await this.desk.health();
    const best = hs.length < 3 ? (await this.desk.opportunities(1).catch(() => []))[0] : undefined;
    return deskViewCard(hs, this.host.nowMs(), { fundingTodayUsd: this.desk.fundingToday(), best, journal: true });
  }

  /** The best carry right now, as an ambient card (null when nothing clears the bar). */
  async carry(): Promise<Card | null> {
    const b = await this.desk.best();
    return b ? carryCard(b.carry, this.host.nowMs(), { sizeUsd: this.desk.sizeUsd, realized24hAprPct: b.realized24hAprPct }) : null;
  }

  /**
   * Desk demo for the video: the desk view, then a pair decision in a coin no
   * open pair holds (SOL on real testnet legs where configured, else the best
   * carry), so the shock never touches another pair; after it opens, a scripted price
   * shock labelled DEMO walks the short leg to 7% from its liquidation so the
   * guard fires. Waits for the wearer's taps; the shock is cleared after.
   * True when it ran to the end (both legs trimmed).
   */
  async demo(waitFor: (pred: () => boolean, ms: number) => Promise<boolean>): Promise<boolean> {
    this.host.push(await this.view());
    await waitFor(() => false, 3500);
    // A pair you just opened from the lens (e.g. by voice in a conversation) is the one the shock hits.
    const recent = this.desk
      .openPairs()
      .filter((p) => p.actor === 'lens' && Date.now() - p.openedAt < 15 * 60_000)
      .sort((a, b) => b.openedAt - a.openedAt)[0];
    const before = new Set(this.desk.openPairs().map((p) => p.id));
    const fresh = () => recent ?? this.desk.openPairs().find((p) => !before.has(p.id));
    if (!recent) {
      // Two real testnet legs configured: SOL across them (real orders on camera). Otherwise the
      // product's own flow: the best carry that clears the bar, as a card; its tap brings the decision.
      // Never a coin an open pair (the experiment's included) already holds: the shock moves every
      // pair in its coin.
      const held = new Set(this.desk.openPairs().map((p) => p.symbol));
      const venues = held.has('SOL') ? undefined : this.demoVenues('SOL');
      const best = venues ? null : await this.desk.best(undefined, { exclude: held }).catch(() => null);
      if (best) this.host.push(carryCard(best.carry, this.host.nowMs(), { sizeUsd: 200, realized24hAprPct: best.realized24hAprPct }));
      else {
        const symbol = held.has('SOL') ? (await this.desk.opportunities(5 + held.size).catch(() => [])).find((c) => !held.has(c.symbol))?.symbol : 'SOL';
        if (!symbol) {
          this.host.toast('desk demo: every coin with a carry already has a pair');
          return false;
        }
        await this.offer(symbol, 200, { venues, byVoice: false });
      }
    }
    if (!(await waitFor(() => Boolean(fresh()), 60_000))) {
      this.host.toast('desk demo: no pair opened');
      return false;
    }
    const pair = fresh()!;
    const symbol = pair.symbol;
    await waitFor(() => false, 4000);
    const mark = this.desk.board.ticker(pair.short.venue, symbol)?.mark ?? pair.short.entryPx;
    const h = (await this.desk.health()).find((x) => x.pair.id === pair.id);
    const liq = h?.short.liqPx ?? pair.short.entryPx * 1.328;
    this.desk.board.setDemoShock(symbol, liq / (1.07 * mark)); // short leg 7% from liquidation
    this.host.journal.record({ event: 'guard', actor: 'system', symbol, pair: pair.id, reason: 'DEMO: scripted price shock for the video', data: { factor: round(liq / (1.07 * mark), 4) } }, this.host.log);
    const shortQty = pair.short.qty; // a number: the pair book hands out the live object, which the trim changes in place
    await this.desk.tick();
    const trimmed = await waitFor(() => (this.desk.pairs.get(pair.id)?.short.qty ?? 0) < shortQty, 60_000);
    this.desk.board.setDemoShock(symbol, 1);
    return trimmed;
  }

  /** Real testnet legs first for the demo pair, else the board's best tradable pair. */
  private demoVenues(symbol: string): { short: VenueId; long: VenueId } | undefined {
    const real = (['deribit', 'hyperliquid'] as VenueId[]).filter((v) => this.desk.venue(v).mode === 'testnet');
    if (real.length === 2) {
      const [a, b] = [this.desk.board.ticker('deribit', symbol), this.desk.board.ticker('hyperliquid', symbol)];
      if (a && b) return hourly(a) >= hourly(b) ? { short: 'deribit', long: 'hyperliquid' } : { short: 'hyperliquid', long: 'deribit' };
    }
    return undefined;
  }
}

const snap = (c: Card) => ({ id: c.id, rev: c.rev, title: c.title, lines: c.lines });
const round = (v: number, d = 2) => Number(v.toFixed(d));
