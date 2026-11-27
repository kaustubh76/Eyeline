/**
 * The Desk on the lens: four cards and one view, three lines each, fitted to
 * 530 px by the kit's layoutCard. Every money action is a `custom` intent with
 * `executes: true`, so the kit's confirm checks apply (the card you saw, its
 * revision, on screen long enough).
 */
import { DECISION_TTL_MS, fmtPrice, nextCardId, type Card, type CardAction, type CardVariant } from '@eyeline/conversation-kit';
import { hourly, per8hPct, signedPct, type Carry } from './carry.js';
import type { PairHealth } from './pairs.js';
import { VENUE_LABEL, type PerpTicker } from './types.js';

const HIDE: CardAction = { gesture: 'double_click', label: 'hide', intent: { type: 'dismiss' } };
const NO: CardAction = { gesture: 'double_click', label: 'no', intent: { type: 'dismiss' } };
const KEEP: CardAction = { gesture: 'double_click', label: 'keep', intent: { type: 'dismiss' } };

export const PAIR_SIZES = [100, 200, 300, 500];
export const TRIM_BOTH = [0.25, 0.5, 1];

/** "+$0.42", "-$41", "+$1.2k". */
export function usd(v: number): string {
  if (Math.abs(v) < 0.005) return '$0.00';
  const s = v < 0 ? '-' : '+';
  const a = Math.abs(v);
  if (a >= 1000) return `${s}$${(a / 1000).toFixed(1)}k`;
  if (a >= 100) return `${s}$${a.toFixed(0)}`;
  return `${s}$${a.toFixed(2)}`;
}

const pct0 = (v: number) => `${v >= 0 ? '+' : '-'}${Math.abs(v).toFixed(0)}%`;
const rate8h = (t: { hourly: number }) => `${signedPct(per8hPct(t.hourly))}/8h`;

/** "2d 3h", "5h", "40m". */
export function held(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Ambient: a carry worth knowing about. Tap brings up the framed decision. */
export function carryCard(c: Carry, nowMs: number, o: { sizeUsd: number; realized24hAprPct?: number }): Card {
  return {
    id: nextCardId('carry'),
    rev: 0,
    kind: 'status',
    tone: 'ambient',
    priority: 45,
    entityKey: `carry:${c.symbol}`,
    symbol: c.symbol,
    title: `${c.symbol} CARRY ${pct0(c.netAprPct)} APR NET`,
    lines: [
      `short ${VENUE_LABEL[c.short.venue]} ${rate8h(c.short)} | long ${VENUE_LABEL[c.long.venue]} ${rate8h(c.long)}`,
      `gross ${c.grossAprPct.toFixed(0)}% | breakeven ${c.breakevenH.toFixed(0)}h${o.realized24hAprPct !== undefined ? ` | 24h paid ${o.realized24hAprPct.toFixed(0)}%` : ''}`,
    ],
    actions: [{ gesture: 'click', label: `open $${o.sizeUsd}`, intent: { type: 'custom', name: 'desk_offer', payload: { symbol: c.symbol, short: c.short.venue, long: c.long.venue, usd: o.sizeUsd } } }, HIDE],
    createdAtMs: nowMs,
    expiresAtMs: nowMs + 60_000,
  };
}

/**
 * Framed: open both legs. Swipe changes the size per leg; the tap sends the
 * size on screen. Labels say where each leg really goes ("HL testnet",
 * "Bybit paper").
 */
export function pairDecisionCard(c: Carry, nowMs: number, o: { shortLabel: string; longLabel: string; startUsd: number; maxLegUsd: number; byVoice?: boolean }): Card {
  const sizes = [...new Set([...PAIR_SIZES, o.startUsd])].filter((s) => s <= o.maxLegUsd).sort((a, b) => a - b);
  const variants: CardVariant[] = sizes.map((s) => ({
    title: `OPEN ${c.symbol} CARRY $${s}/LEG?`,
    lines: [`short ${o.shortLabel} | long ${o.longLabel}`, `${pct0(c.netAprPct)} net APR | breakeven ${c.breakevenH.toFixed(0)}h${o.byVoice ? ' | your voice' : ''}`],
    actions: [
      { gesture: 'click', label: 'open', intent: { type: 'custom', name: 'desk_open', payload: { executes: true, symbol: c.symbol, short: c.short.venue, long: c.long.venue, usd: s } } },
      NO,
    ],
  }));
  const start = Math.max(0, sizes.indexOf(Math.min(o.startUsd, o.maxLegUsd)));
  const v = variants[start]!;
  return {
    id: nextCardId('pair'),
    rev: 0,
    kind: 'manage',
    tone: 'decision',
    priority: 88,
    entityKey: `pair:${c.symbol}`,
    symbol: c.symbol,
    title: v.title,
    lines: v.lines,
    actions: v.actions,
    variants,
    variant: start,
    sticky: true,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + DECISION_TTL_MS,
  };
}

/**
 * The leg guard. One leg of a hedge nearing its own liquidation while the
 * other leg is fine: only a desk that sees both venues can show this. Trims
 * BOTH legs together, so the hedge stays a hedge. Urgent (< 8%) interrupts.
 */
export function guardCard(h: PairHealth, nowMs: number, o: { demo?: boolean } = {}): Card {
  const w = h.worst;
  const other = w === h.short ? h.long : h.short;
  const urgent = h.level === 'urgent';
  const dist = w.distPct ?? 0;
  const variants: CardVariant[] = TRIM_BOTH.map((f) => ({
    title: `${h.pair.symbol} ${w.leg.side.toUpperCase()} LEG ${dist.toFixed(0)}% FROM LIQ`,
    lines: [
      `${w.leg.label} | liq ${w.liqPx ? fmtPrice(w.liqPx) : '?'} | mark ${w.mark ? fmtPrice(w.mark) : '?'}`,
      `${o.demo ? 'DEMO PRICE | ' : ''}${other.leg.label} leg ${usd(other.upnlUsd ?? 0)}, safe`,
    ],
    actions: [
      { gesture: 'click', label: f >= 1 ? 'close both' : `trim both ${Math.round(f * 100)}%`, intent: { type: 'custom', name: 'desk_trim', payload: { executes: true, pair: h.pair.id, fraction: f } } },
      KEEP,
    ],
  }));
  const v = variants[0]!;
  return {
    id: nextCardId('guard'),
    rev: 0,
    kind: 'manage',
    tone: 'decision',
    priority: urgent ? 95 : 70,
    entityKey: `guard:${h.pair.id}`,
    symbol: h.pair.symbol,
    title: v.title,
    lines: v.lines,
    actions: v.actions,
    variants,
    variant: 0,
    sticky: true,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + 60_000,
  };
}

/** The carry now pays the other way: unwind both legs, or keep. */
export function flipCard(h: PairHealth, nowMs: number): Card {
  return {
    id: nextCardId('flip'),
    rev: 0,
    kind: 'manage',
    tone: 'decision',
    priority: 75,
    entityKey: `flip:${h.pair.id}`,
    symbol: h.pair.symbol,
    title: `${h.pair.symbol} CARRY FLIPPED ${pct0(h.carryNowAprPct ?? 0)} APR`,
    lines: [`held ${held(nowMs - h.pair.openedAt)} | net ${usd(h.netUsd)} | funding ${usd(h.fundingUsd)}`, `${h.pair.short.label} / ${h.pair.long.label}`],
    actions: [{ gesture: 'click', label: 'unwind both', intent: { type: 'custom', name: 'desk_trim', payload: { executes: true, pair: h.pair.id, fraction: 1 } } }, KEEP],
    sticky: true,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + 60_000,
  };
}

/** Swipe view: the whole desk in three lines. `journal`: a tap opens the decision journal and its pins on Base. */
export function deskViewCard(hs: PairHealth[], nowMs: number, o: { fundingTodayUsd: number; best?: Carry | null; journal?: boolean }): Card {
  const net = hs.reduce((a, h) => a + h.netUsd, 0);
  const lines = hs.length
    ? [...hs]
        .sort((a, b) => (a.worst.distPct ?? 99) - (b.worst.distPct ?? 99))
        .slice(0, 2)
        .map((h) => `${h.pair.symbol} ${VENUE_LABEL[h.pair.short.venue]}/${VENUE_LABEL[h.pair.long.venue]} ${usd(h.netUsd)} | now ${pct0(h.carryNowAprPct ?? 0)}${h.level !== 'ok' ? ` | ${(h.worst.distPct ?? 0).toFixed(0)}% to liq` : ''}`)
    : ['no open pairs'];
  if (hs.length > 2) lines.push(`+${hs.length - 2} more | net ${usd(net)}`);
  else if (o.best) lines.push(`best now: ${o.best.symbol} ${pct0(o.best.netAprPct)} net ${VENUE_LABEL[o.best.short.venue]}/${VENUE_LABEL[o.best.long.venue]}`);
  return {
    id: nextCardId('desk'),
    rev: 0,
    kind: 'view',
    tone: 'ambient',
    priority: 50,
    entityKey: 'view:desk',
    title: `DESK ${hs.length} pair${hs.length === 1 ? '' : 's'} | ${usd(o.fundingTodayUsd)} today`,
    lines,
    actions: [
      ...(o.journal ? [{ gesture: 'click' as const, label: 'journal', intent: { type: 'custom' as const, name: 'journal_view' } }] : []),
      { gesture: 'double_click', label: 'close', intent: { type: 'dismiss' } },
    ],
    createdAtMs: nowMs,
  };
}

/** Funding for one coin on every live venue, per 8 h, venue named; for the fact check. */
export function fundingAcross(tickers: PerpTicker[]): string[] {
  const parts = [...tickers].sort((a, b) => hourly(b) - hourly(a)).map((t) => `${VENUE_LABEL[t.venue]} ${signedPct(per8hPct(hourly(t)))}`);
  return parts.length > 3 ? [parts.slice(0, 3).join(' | '), parts.slice(3).join(' | ')] : [parts.join(' | ')];
}
