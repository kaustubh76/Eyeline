import { fmtPct, fmtPrice } from './format.js';
import type { Card, CardAction, ClaimCheck, Detection, Position, Quote } from './types.js';

let seq = 0;
const nextId = (p: string) => `${p}-${Date.now().toString(36)}-${(seq++).toString(36)}`;

const DISMISS: CardAction = { gesture: 'double_click', label: 'hide', intent: { type: 'dismiss' } };

function posLine(p: Position): string {
  const lev = p.leverage ? ` ${p.leverage}x` : '';
  return `YOU ${p.side.toUpperCase()}${lev} ${fmtPct(p.pnlPct)}`;
}

function posDetail(p: Position): string {
  const liq = p.liqPrice ? `liq ${fmtPrice(p.liqPrice)} | ` : '';
  return `${liq}entry ${fmtPrice(p.entry)}`;
}

export function contextCard(
  symbol: string,
  quote: Quote | null,
  position: Position | null,
  note: string | null,
  nowMs: number,
): Card | null {
  if (!quote && !position && !note) return null;
  const title = quote
    ? `${symbol} ${fmtPrice(quote.price)} ${fmtPct(quote.change24hPct)}`
    : symbol;
  const lines: string[] = [];
  if (position) {
    lines.push(posLine(position), posDetail(position));
  } else if (quote?.fundingPct !== undefined) {
    lines.push(`funding ${fmtPct(quote.fundingPct, 3)} | you: flat`);
  } else {
    lines.push('you: flat');
  }
  if (note) lines.push(`note: ${note}`);
  const actions: CardAction[] = position
    ? [{ gesture: 'click', label: 'trim 50%', intent: { type: 'reduce', symbol, fraction: 0.5 } }, DISMISS]
    : [DISMISS];
  return {
    id: nextId('ctx'),
    kind: 'context',
    priority: position ? 45 : 25,
    entityKey: `ctx:${symbol}`,
    symbol,
    title,
    lines,
    actions,
    createdAtMs: nowMs,
  };
}

export function claimCard(
  claim: Extract<Detection, { kind: 'claim' }>,
  check: ClaimCheck,
  nowMs: number,
): Card {
  const mark = check.verdict === 'contradicted' ? 'NO' : check.verdict === 'confirmed' ? 'OK' : '??';
  const quoted = claim.text.length > 26 ? `${claim.text.slice(0, 23)}...` : claim.text;
  const lines = [`${mark}: ${check.detail}`];
  if (check.source) lines.push(`src: ${check.source}`);
  return {
    id: nextId('clm'),
    kind: 'claim',
    priority: check.verdict === 'contradicted' ? 80 : check.verdict === 'confirmed' ? 30 : 28,
    entityKey: `claim:${claim.topic}:${claim.symbol ?? ''}`,
    symbol: claim.symbol,
    title: `CHECK "${quoted}"`,
    lines,
    actions: [{ gesture: 'click', label: 'save', intent: { type: 'note', text: `${claim.text} -> ${mark}: ${check.detail}` } }, DISMISS],
    createdAtMs: nowMs,
  };
}

export function questionCard(symbol: string | undefined, positions: Position[], nowMs: number): Card {
  const relevant = symbol ? positions.filter((p) => p.symbol === symbol) : positions;
  const lines: string[] = [];
  if (relevant.length === 0) {
    lines.push(symbol ? `YOU: FLAT on ${symbol}` : 'YOU: no open positions');
  } else {
    for (const p of relevant.slice(0, 2)) {
      lines.push(`${p.symbol} ${posLine(p).replace('YOU ', '')}`);
      if (relevant.length === 1) lines.push(posDetail(p));
    }
  }
  return {
    id: nextId('q'),
    kind: 'question',
    priority: 90,
    entityKey: `q:${symbol ?? '*'}`,
    symbol,
    title: `Q: your ${symbol ?? 'book'}?`,
    lines,
    actions: [DISMISS],
    createdAtMs: nowMs,
  };
}

export function callCard(
  call: Extract<Detection, { kind: 'call' }>,
  quote: Quote | null,
  existing: Position | null,
  canExecute: boolean,
  nowMs: number,
): Card {
  const px = call.price ?? quote?.price;
  const lines = [`${px ? `@ ${fmtPrice(px)}` : '@ mkt'}${call.stop ? ` | stop ${fmtPrice(call.stop)}` : ''}`];
  lines.push(existing ? `now: ${posLine(existing).replace('YOU ', '')}` : 'now: flat');
  lines.push('logged to recap');
  const actions: CardAction[] = canExecute
    ? [{ gesture: 'click', label: 'open (testnet)', intent: { type: 'open', symbol: call.symbol, side: call.side, stop: call.stop } }, DISMISS]
    : [DISMISS];
  return {
    id: nextId('call'),
    kind: 'call',
    // What you just said should confirm immediately: self-initiated cards are urgent.
    priority: 85,
    entityKey: `call:${call.symbol}`,
    symbol: call.symbol,
    title: `CALL: ${call.side.toUpperCase()} ${call.symbol}`,
    lines,
    actions,
    createdAtMs: nowMs,
    sticky: canExecute,
  };
}

export function manageCard(
  m: Extract<Detection, { kind: 'manage' }>,
  position: Position | null,
  nowMs: number,
): Card {
  const pct = Math.round(m.fraction * 100);
  if (!position) {
    return {
      id: nextId('mng'),
      kind: 'manage',
      priority: 82,
      entityKey: `mng:${m.symbol}`,
      symbol: m.symbol,
      title: `${m.op.toUpperCase()} ${m.symbol}?`,
      lines: [`no open ${m.symbol} position`],
      actions: [DISMISS],
      createdAtMs: nowMs,
    };
  }
  return {
    id: nextId('mng'),
    kind: 'manage',
    priority: 86,
    entityKey: `mng:${m.symbol}`,
    symbol: m.symbol,
    title: `${m.op === 'close' ? 'CLOSE' : `TRIM ${pct}%`} ${m.symbol}?`,
    lines: [posLine(position), 'reduce-only order'],
    actions: [
      { gesture: 'click', label: m.op === 'close' ? 'close' : `trim ${pct}%`, intent: { type: 'reduce', symbol: m.symbol, fraction: m.fraction } },
      DISMISS,
    ],
    createdAtMs: nowMs,
    sticky: true,
  };
}

export function statusCard(title: string, lines: string[], nowMs: number, priority = 50): Card {
  return {
    id: nextId('st'),
    kind: 'status',
    priority,
    entityKey: `status:${title}`,
    title,
    lines,
    actions: [],
    createdAtMs: nowMs,
  };
}
