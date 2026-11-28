/**
 * The decision journal on the lens: how much of it is pinned on Base by the
 * Coinbase wallet, and a tap that pins it now. Reached from the Desk view
 * ("tap journal"); the Desk demo ends on it.
 *
 * None of these cards is a decision: pinning moves no money, so its tap skips
 * the dwell check and is not journaled. Each state is a new card (never the
 * same card updated in place, which would make the next tap a stale tap).
 */
import { fit, G2_METRICS, LENS, lensSafe, statusCard, type Card } from '@eyeline/conversation-kit';
import type { Head } from './anchor.js';
import type { AnchorStatus, PinCode, PinResult } from './anchor-service.js';
import { fmtEth } from './integrations/base-sepolia.js';

export const JOURNAL_VIEW_KEY = 'view:journal';
const HOLD_MS = 60_000;

type Action = Card['actions'][number];
const PIN: Action = { gesture: 'click', label: 'pin now', intent: { type: 'custom', name: 'journal_pin' } };
const CLOSE: Action = { gesture: 'double_click', label: 'close', intent: { type: 'dismiss' } };

const short = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '?');
const num = (n: number) => n.toLocaleString('en-US');
const hhmm = (iso: string) => `${iso.slice(11, 16)} UTC`;
const hhmmss = (iso: string) => `${iso.slice(11, 19)} UTC`;

/**
 * Words across at most `maxLines` lens lines (530 px of the G2 font). What
 * doesn't fit ends the last line with "…" at a word boundary (the full text
 * is in the server log).
 */
export function wrapLens(text: string, maxLines: number): string[] {
  const words = lensSafe(text).split(' ').filter(Boolean);
  const out: string[] = [];
  let i = 0;
  while (i < words.length && out.length < maxLines) {
    if (out.length === maxLines - 1) {
      const rest = words.slice(i).join(' ');
      if (G2_METRICS.width(rest) <= LENS.maxPx) {
        out.push(rest);
        break;
      }
      let line = words[i]!;
      for (let k = i + 1; k < words.length && G2_METRICS.width(`${line} ${words[k]}…`) <= LENS.maxPx; k++) line = `${line} ${words[k]}`;
      out.push(fit(`${line}…`));
      break;
    }
    let line = words[i++]!;
    while (i < words.length && G2_METRICS.width(`${line} ${words[i]}`) <= LENS.maxPx) line = `${line} ${words[i++]}`;
    out.push(fit(line));
  }
  return out;
}

function card(title: string, lines: string[], nowMs: number, actions: Action[], kind: Card['kind'] = 'view'): Card {
  return {
    ...statusCard(fit(title), lines.map((l) => fit(l)), nowMs, 60, 'attention'),
    kind,
    entityKey: JOURNAL_VIEW_KEY,
    sticky: true,
    expiresAtMs: nowMs + HOLD_MS,
    actions,
  };
}

/** The journal today and its pins: tap pins now, 2x closes. */
export function journalCard(s: AnchorStatus, nowMs: number): Card {
  const t = s.today;
  const title = t.entries ? `JOURNAL: ${t.entries} ${t.entries === 1 ? 'ENTRY' : 'ENTRIES'} TODAY, ${t.pinned} PINNED` : 'JOURNAL: NO ENTRIES TODAY';
  if (s.alarms.length) {
    const a = s.alarms[0]!;
    return card(`JOURNAL ALARM: ${a.day}`, [...wrapLens(a.reason, 2), 'pinning stopped | npm run journal:proof'], nowMs, [CLOSE]);
  }
  if (s.mode === 'off') {
    const chain = t.entries ? `chain ${t.chainOk ? 'intact' : 'BROKEN'}${t.head ? ` | head ${t.head.slice(0, 10)}…` : ''}` : 'nothing recorded today';
    return card(title, [chain, ...wrapLens(`not pinned: ${s.reason ?? 'off'}`, 2)], nowMs, [CLOSE]);
  }
  const last = s.last
    ? s.last.block !== undefined
      ? `last pin block ${num(s.last.block)} | ${hhmm(s.last.time ?? s.last.at)}`
      : `last pin ${hhmm(s.last.at)} | tx ${s.last.tx.slice(0, 10)}…`
    : 'no pin yet';
  const cadence = s.mode === 'demo' ? 'demo: pins on a tap' : s.role === 'follower' ? `pid ${s.heldBy} pins every ${s.everyMin} min` : `auto every ${s.everyMin} min`;
  const wallet = s.mode === 'demo' ? `DEMO wallet ${short(s.address)} | Base Sepolia` : `wallet ${short(s.address)} | Base Sepolia testnet`;
  return card(title, [last, `${s.pending ? `${s.pending} newer not pinned` : 'all pinned'} | ${cadence}`, wallet], nowMs, [PIN, CLOSE]);
}

/** Several days in one pin (just after midnight: yesterday's last entries and today's first). */
const daysLine = (heads: Head[]) => heads.map((h) => `${h.day.slice(5)} 1-${h.seq}`).join(', ');

/** Shown while the Coinbase wallet sends and Base mines (about 10 s): what this pin carries. */
export function pinningCard(s: AnchorStatus, nowMs: number): Card {
  const heads = s.inflight ?? s.next;
  const one = heads.length === 1 ? heads[0]! : undefined;
  return card(
    'PINNING ON BASE',
    [
      one ? `${one.day} entries 1-${one.seq} | head ${one.head.slice(0, 10)}…` : heads.length ? daysLine(heads) : `${s.today.day}: nothing new`,
      '0 ETH to itself on Base Sepolia (testnet)',
      s.role === 'follower' ? `asking pid ${s.heldBy} to pin it now` : 'waiting for a block, about 10 s',
    ],
    nowMs,
    [],
    'result',
  );
}

export function pinnedCard(r: PinResult, s: AnchorStatus, nowMs: number): Card {
  const rec = r.record!;
  const top = rec.heads.at(-1)!;
  return card(
    `PINNED ON BASE: BLOCK ${num(r.block!)}`,
    [
      `${rec.heads.length === 1 ? `${top.day} entries 1-${top.seq}` : daysLine(rec.heads)} | ${hhmmss(r.time ?? rec.at)}`,
      `tx ${rec.tx.slice(0, 10)}…${r.feeWei !== undefined ? ` | fee ${fmtEth(r.feeWei, 9)} ETH` : ''}`,
      s.mode === 'demo' ? 'DEMO wallet: a throwaway, not the proof' : 'check it: npm run journal:proof',
    ],
    nowMs,
    [],
    'result',
  );
}

const WHY: Record<PinCode, string> = {
  pinned: 'PINNED ON BASE',
  sent: 'SENT: NOT MINED YET',
  nothing_new: 'NOTHING NEW TO PIN',
  off: 'NOT PINNED: PINNING OFF',
  no_gas: 'NOT PINNED: OUT OF TEST ETH',
  budget: 'NOT PINNED: MONTHLY BUDGET USED',
  out_of_step: 'NOT PINNED: WALLET OUT OF STEP',
  not_mined: 'NOT PINNED: LAST PIN NOT MINED',
  no_answer: 'NOT PINNED: WATCHER DID NOT ANSWER',
  too_soon: 'NOT PINNED: TOO SOON',
  demo_limit: 'NOT PINNED: DEMO LIMIT',
  error: 'NOT PINNED',
};

/** Why nothing was pinned (or not yet), in two lines at most, plus what it means. */
export function notPinnedCard(r: PinResult, nowMs: number): Card {
  const tail = r.code === 'nothing_new' ? 'check it: npm run journal:proof' : r.code === 'sent' ? 'on its way: journal:proof shows it' : 'nothing was sent';
  return card(WHY[r.code], [...wrapLens(r.detail, 2), tail], nowMs, [], 'result');
}
