import { fmtChange, fmtPct, fmtPrice, fmtQty } from './format.js';
import type { Card, CardAction, CardVariant, ClaimCheck, Detection, Position, Quote, Tone } from './types.js';

let seq = 0;
export const nextCardId = (p: string) => `${p}-${Date.now().toString(36)}-${(seq++).toString(36)}`;

/** How long a decision waits for your tap before it withdraws itself. */
export const DECISION_TTL_MS = 30_000;

const DISMISS: CardAction = { gesture: 'double_click', label: 'hide', intent: { type: 'dismiss' } };
const DECLINE: CardAction = { gesture: 'double_click', label: 'no', intent: { type: 'dismiss' } };

function base(p: string, kind: Card['kind'], tone: Tone, priority: number, entityKey: string, nowMs: number): Omit<Card, 'title' | 'lines' | 'actions'> {
  return { id: nextCardId(p), rev: 0, kind, tone, priority, entityKey, createdAtMs: nowMs };
}

function posLine(p: Position): string {
  const lev = p.leverage ? ` ${p.leverage}x` : '';
  return `${p.side.toUpperCase()}${lev} ${fmtPct(p.pnlPct)}`;
}

function posDetail(p: Position): string {
  const liq = p.liqPrice ? `liq ${fmtPrice(p.liqPrice)} | ` : '';
  return `${liq}entry ${fmtPrice(p.entry)}`;
}

function fundingLine(q: Quote): string | null {
  if (q.fundingPct === undefined) return null;
  const every = q.fundingIntervalH ? `/${q.fundingIntervalH}h` : '';
  return `funding ${fmtPct(q.fundingPct, 3)}${every}`;
}

/**
 * Plain context when a coin comes up. Ambient: it informs, it never offers a
 * trade - a coin someone else mentions is not a decision you made.
 */
export function contextCard(
  symbol: string,
  quote: Quote | null,
  position: Position | null,
  note: string | null,
  nowMs: number,
): Card | null {
  if (!quote && !position && !note) return null;
  const title = quote ? `${symbol} ${fmtPrice(quote.price)} ${fmtChange(quote.change24hPct)}` : symbol;
  const lines: string[] = [];
  if (position) {
    lines.push(`you ${posLine(position)}`, posDetail(position));
  } else {
    const f = quote ? fundingLine(quote) : null;
    lines.push(f ? `${f} | you: flat` : 'you: flat');
  }
  if (note) lines.push(`note: ${note}`);
  return {
    ...base('ctx', 'context', 'ambient', position ? 45 : 25, `ctx:${symbol}`, nowMs),
    symbol,
    title,
    lines,
    actions: [{ gesture: 'click', label: 'save', intent: { type: 'note', text: `Flagged ${symbol}${quote ? ` @ ${fmtPrice(quote.price)}` : ''}` } }, DISMISS],
  };
}

export function claimCard(claim: Extract<Detection, { kind: 'claim' }>, check: ClaimCheck, nowMs: number): Card {
  const mark = check.verdict === 'contradicted' ? 'NO' : check.verdict === 'confirmed' ? 'OK' : '??';
  const contradicted = check.verdict === 'contradicted';
  const lines = [`"${claim.text.replace(/^(and|but|so|well|honestly|wait)[, ]+/i, '')}"`];
  if (check.source) lines.push(`source: ${check.source}`);
  return {
    ...base('clm', 'claim', contradicted ? 'attention' : 'ambient', contradicted ? 80 : check.verdict === 'confirmed' ? 30 : 28, `claim:${claim.topic}:${claim.symbol ?? ''}`, nowMs),
    symbol: claim.symbol,
    title: `${mark}: ${check.detail}`,
    lines,
    actions: [{ gesture: 'click', label: 'save', intent: { type: 'note', text: `${claim.text} -> ${mark}: ${check.detail}` } }, DISMISS],
  };
}

export function questionCard(symbol: string | undefined, positions: Position[], nowMs: number): Card {
  const relevant = symbol ? positions.filter((p) => p.symbol === symbol) : positions;
  const lines: string[] = [];
  if (relevant.length === 0) {
    lines.push(symbol ? `you are FLAT ${symbol}` : 'you: no open positions');
  } else {
    for (const p of relevant.slice(0, 3)) lines.push(`${p.symbol} ${posLine(p)}`);
    if (relevant.length === 1) lines.push(posDetail(relevant[0]!));
  }
  return {
    ...base('q', 'question', 'attention', 90, `q:${symbol ?? '*'}`, nowMs),
    symbol,
    title: `Q: your ${symbol ?? 'book'}?`,
    lines,
    actions: [DISMISS],
  };
}

export interface CallCardOptions {
  canExecute: boolean;
  /** Notional choices offered by swiping, already capped by the host. */
  notionals?: number[];
  defaultNotional?: number;
  venueLabel?: string;
}

export function callCard(
  call: Extract<Detection, { kind: 'call' }>,
  quote: Quote | null,
  existing: Position | null,
  nowMs: number,
  o: CallCardOptions,
): Card {
  const px = call.price ?? quote?.price;
  const at = px ? `@ ${fmtPrice(px)}` : '@ mkt';
  const now = existing ? `now: ${posLine(existing)}` : 'now: flat';
  const head = `${call.side.toUpperCase()} ${call.symbol} ${at}`;
  const meta = base('call', 'call', o.canExecute ? 'decision' : 'attention', 91, `call:${call.symbol}`, nowMs);
  if (!o.canExecute) {
    return { ...meta, symbol: call.symbol, title: `CALL: ${head}`, lines: [call.stop ? `stop ${fmtPrice(call.stop)}` : 'no stop said', now, 'logged to recap'], actions: [DISMISS] };
  }
  const notionals = o.notionals?.length ? o.notionals : [o.defaultNotional ?? 100];
  const variants: CardVariant[] = notionals.map((usd) => ({
    title: `OPEN ${head}?`,
    lines: [`$${usd} ${o.venueLabel ?? 'testnet'}${call.stop ? ` | stop ${fmtPrice(call.stop)}` : ''}`, now],
    actions: [
      { gesture: 'click', label: 'open', intent: { type: 'open', symbol: call.symbol, side: call.side, stop: call.stop, notionalUsd: usd } },
      DECLINE,
    ],
  }));
  const start = Math.max(0, notionals.indexOf(o.defaultNotional ?? notionals[0]!));
  const v = variants[start]!;
  return {
    ...meta,
    symbol: call.symbol,
    title: v.title,
    lines: v.lines,
    actions: v.actions,
    variants,
    variant: start,
    sticky: true,
    expiresAtMs: nowMs + DECISION_TTL_MS,
  };
}

/** Trim choices offered by swiping a reduce card. */
export const TRIM_STEPS = [0.25, 1 / 3, 0.5, 0.75, 1];

export function manageCard(m: Extract<Detection, { kind: 'manage' }>, position: Position | null, nowMs: number): Card {
  if (!position) {
    return {
      ...base('mng', 'manage', 'attention', 82, `mng:${m.symbol}`, nowMs),
      symbol: m.symbol,
      title: `${m.op === 'close' ? 'CLOSE' : 'TRIM'} ${m.symbol}: nothing to do`,
      lines: [`no open ${m.symbol} position`],
      actions: [DISMISS],
    };
  }
  const steps = TRIM_STEPS.includes(m.fraction) ? TRIM_STEPS : [...TRIM_STEPS, m.fraction].sort((a, b) => a - b);
  const variants: CardVariant[] = steps.map((f) => {
    const pct = Math.round(f * 100);
    const left = position.size * (1 - f);
    return {
      title: f >= 1 ? `CLOSE ${m.symbol}?` : `TRIM ${pct}% ${m.symbol}?`,
      lines: [`${posLine(position)} | ${fmtQty(position.size)} -> ${fmtQty(left)}`, 'reduce-only market order'],
      actions: [
        { gesture: 'click', label: f >= 1 ? 'close' : `trim ${pct}%`, intent: { type: 'reduce', symbol: m.symbol, fraction: f } },
        DECLINE,
      ],
    };
  });
  const start = steps.indexOf(m.fraction);
  const v = variants[start]!;
  return {
    ...base('mng', 'manage', 'decision', 92, `mng:${m.symbol}`, nowMs),
    symbol: m.symbol,
    title: v.title,
    lines: v.lines,
    actions: v.actions,
    variants,
    variant: start,
    sticky: true,
    expiresAtMs: nowMs + DECISION_TTL_MS,
  };
}

export function statusCard(title: string, lines: string[], nowMs: number, priority = 50, tone: Tone = 'ambient'): Card {
  return {
    ...base('st', 'status', tone, priority, `status:${title}`, nowMs),
    title,
    lines,
    actions: [],
  };
}

/** Swap a card to another of its variants; returns a new object with rev bumped. */
export function withVariant(card: Card, index: number): Card {
  const vs = card.variants;
  if (!vs || vs.length === 0) return card;
  const i = ((index % vs.length) + vs.length) % vs.length;
  const v = vs[i]!;
  return { ...card, title: v.title, lines: v.lines, actions: v.actions, variant: i, rev: card.rev + 1 };
}
