import { ASSETS, TRADING_CONTEXT } from './assets.js';
import type { Detection, Side, SpeakerRole } from './types.js';

interface AssetHit {
  symbol: string;
  alias: string;
  index: number;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Split into sentences, keeping whether each one was a question. */
export function sentences(text: string): { text: string; question: boolean }[] {
  const out: { text: string; question: boolean }[] = [];
  const re = /[^.?!]+[.?!]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const s = m[0].trim();
    if (s.length > 0) out.push({ text: s, question: s.endsWith('?') });
  }
  return out;
}

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9$']+/g) ?? [];
}

/** Find asset mentions in order of appearance, resolving ambiguous aliases by context. */
export function findAssets(text: string): AssetHit[] {
  const hits: AssetHit[] = [];
  const lower = text.toLowerCase();
  for (const def of ASSETS) {
    const candidates = [
      ...def.aliases.map((a) => ({ alias: a, ambiguous: false })),
      ...(def.ambiguous ?? []).map((a) => ({ alias: a, ambiguous: true })),
    ];
    for (const { alias, ambiguous } of candidates) {
      const re = new RegExp(`(^|[^a-z0-9])(\\$?)(${escapeRe(alias)})(?![a-z0-9])`, 'g');
      let m: RegExpExecArray | null;
      while ((m = re.exec(lower)) !== null) {
        const start = m.index + (m[1]?.length ?? 0);
        const dollar = m[2] === '$';
        const original = text.slice(start + (dollar ? 1 : 0), start + (dollar ? 1 : 0) + alias.length);
        if (ambiguous && !dollar && !isUpper(original) && !hasTradingContext(lower, start, alias.length)) {
          continue;
        }
        hits.push({ symbol: def.symbol, alias, index: start });
      }
    }
  }
  hits.sort((a, b) => a.index - b.index);
  // keep the first hit per symbol
  const seen = new Set<string>();
  return hits.filter((h) => (seen.has(h.symbol) ? false : (seen.add(h.symbol), true)));
}

function isUpper(s: string): boolean {
  return s.length >= 2 && s === s.toUpperCase() && /[A-Z]/.test(s);
}

function hasTradingContext(lower: string, start: number, len: number): boolean {
  const before = words(lower.slice(Math.max(0, start - 40), start)).slice(-4);
  const after = words(lower.slice(start + len, start + len + 40)).slice(0, 4);
  return [...before, ...after].some((w) => TRADING_CONTEXT.has(w.replace(/^\$/, '')));
}

/* ------------------------------ numbers ------------------------------ */

const NUM_RE =
  /\$?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s?(k|m|b|bn|thousand|million|billion|%|percent)?(?![a-z0-9])/gi;

export interface NumberHit {
  value: number;
  percent: boolean;
  index: number;
  raw: string;
}

export function findNumbers(text: string): NumberHit[] {
  const out: NumberHit[] = [];
  let m: RegExpExecArray | null;
  NUM_RE.lastIndex = 0;
  while ((m = NUM_RE.exec(text)) !== null) {
    const intPart = (m[1] ?? '0').replace(/,/g, '');
    let value = Number(`${intPart}${m[2] ? `.${m[2]}` : ''}`);
    const unit = (m[3] ?? '').toLowerCase();
    let percent = false;
    if (unit === 'k' || unit === 'thousand') value *= 1e3;
    else if (unit === 'm' || unit === 'million') value *= 1e6;
    else if (unit === 'b' || unit === 'bn' || unit === 'billion') value *= 1e9;
    else if (unit === '%' || unit === 'percent') percent = true;
    if (Number.isFinite(value)) out.push({ value, percent, index: m.index, raw: m[0].trim() });
  }
  return out;
}

function numberAfter(text: string, re: RegExp): number | undefined {
  const m = re.exec(text);
  if (!m) return undefined;
  const rest = text.slice(m.index + m[0].length, m.index + m[0].length + 24);
  const n = findNumbers(rest).find((h) => !h.percent && h.index <= 3);
  return n?.value;
}

/* ------------------------------ patterns ------------------------------ */

const FIRST_PERSON = /\b(i|i'm|im|i am|i'll|i will|i'd|we|we're|we'll|let's|lets|my|me)\b/;
const NEGATION = /\b(not|never|no longer|wouldn't|won't|don't|didn't|isn't|aren't)\b/;
const LONG_WORDS = /\b(long|longing|longed|going long|buy|buying|bought|bid|bidding|add|adding)\b/;
const SHORT_WORDS = /\b(short|shorting|shorted|going short|fade|fading)\b/;
const MANAGE_RE =
  /\b(trim|trimming|take profit|taking profit|take some off|cut|cutting|reduce|reducing|close|closing|exit|exiting|get out of|getting out of)\b/;
const POSITION_Q_RE =
  /\b(are|r) (you|u) (still )?(long|short|in|holding|bullish on|bearish on|positioned)\b|\byour (position|exposure|bags?) (on|in)\b|\b(do|did) (you|u) (still )?(hold|have|own|sell|buy)\b|\b(you|u) still (in|long|short|holding)\b/;
const FOLLOWUP_RE =
  /\b(i'll|i will|let me|we'll|we will|can you|could you|please|you'll)\b[^.?!]{0,50}?\b(send|share|intro|introduce|follow up|ping|email|schedule|set up|book|loop in|forward)\b|\b(intro|introduce|send|forward|ping|email) (me|us)\b/;
const WHEN_RE =
  /\b(today|tonight|tomorrow|this week|next week|this month|next month|end of (the )?(day|week|month)|eod|eow|(on |by |next )?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)|in \d+ (days?|weeks?))\b/;

function sideOf(lower: string): Side | undefined {
  const l = LONG_WORDS.exec(lower);
  const s = SHORT_WORDS.exec(lower);
  if (l && s) return l.index < s.index ? 'long' : 'short';
  if (l) return 'long';
  if (s) return 'short';
  return undefined;
}

function fractionOf(lower: string, op: 'trim' | 'close'): number {
  if (op === 'close') return 1;
  const pct = /(\d{1,3})\s?(%|percent)/.exec(lower);
  if (pct) return Math.min(1, Math.max(0.01, Number(pct[1]) / 100));
  if (/\bhalf\b/.test(lower)) return 0.5;
  if (/\b(a )?third\b/.test(lower)) return 1 / 3;
  if (/\b(a )?quarter\b/.test(lower)) return 0.25;
  return 0.5;
}

/**
 * Extract detections from one final transcript segment.
 *
 * Pure and deterministic: no network, no model. The point is that a card can
 * reach the lens within a few hundred milliseconds of the words being said.
 */
export function detect(text: string, speaker: SpeakerRole): Detection[] {
  const out: Detection[] = [];
  const seenAsset = new Set<string>();

  for (const s of sentences(text)) {
    const lower = s.text.toLowerCase();
    const assets = findAssets(s.text);
    const primary = assets[0]?.symbol;

    for (const a of assets) {
      if (!seenAsset.has(a.symbol)) {
        seenAsset.add(a.symbol);
        out.push({ kind: 'asset', symbol: a.symbol, alias: a.alias, speaker });
      }
    }

    // Questions about the wearer's own position ("are you still long SOL?")
    if (s.question && POSITION_Q_RE.test(lower)) {
      out.push({ kind: 'position_question', symbol: primary, speaker, text: s.text });
      continue;
    }

    // Follow-ups / action items
    if (FOLLOWUP_RE.test(lower)) {
      const due = WHEN_RE.exec(lower)?.[0];
      out.push({ kind: 'followup', text: s.text, due, speaker });
    }

    if (!primary) continue;
    const firstPerson = FIRST_PERSON.test(lower);
    const negated = NEGATION.test(lower);

    // Managing an existing position ("I'm going to trim half my SOL")
    const manage = MANAGE_RE.exec(lower);
    if (manage && firstPerson && !negated && !s.question) {
      const op: 'trim' | 'close' = /close|exit|get out|getting out/.test(manage[0]) ? 'close' : 'trim';
      out.push({ kind: 'manage', symbol: primary, op, fraction: fractionOf(lower, op), speaker, text: s.text });
      continue;
    }

    // A call ("I'm long ETH here, stop 3300")
    const side = sideOf(lower);
    if (side && firstPerson && !negated && !s.question) {
      const STOP_RE = /\b(stop( loss)?( at| is| around| below| above)?|invalidation( at| is)?|invalidated (below|above))\b\s*\$?[\d,.]+\s*k?/;
      const stop = numberAfter(lower, /\b(stop( loss)?( at| is| around| below| above)?|invalidation( at| is)?|invalidated (below|above))\b/);
      // Entry price is read from the sentence with the stop clause removed,
      // so "long ETH, stop at 3,300" doesn't become an entry of 3,300.
      const price = numberAfter(lower.replace(STOP_RE, ' '), /\b(at|around|near|@|from|here at)\b/);
      out.push({ kind: 'call', symbol: primary, side, price, stop, speaker, text: s.text });
      continue;
    }

    // Claims that can be checked against live data
    const claim = detectClaim(s.text, lower, primary);
    if (claim) out.push({ ...claim, speaker });
  }

  // Claims that don't need an asset (TVL / listing) are handled in detectClaim via primary only.
  return out;
}

type ClaimNoSpeaker = Omit<Extract<Detection, { kind: 'claim' }>, 'speaker'>;

function detectClaim(text: string, lower: string, symbol: string): ClaimNoSpeaker | null {
  if (/\bunlock(s|ing)?\b/.test(lower)) {
    return { kind: 'claim', topic: 'unlock', symbol, when: WHEN_RE.exec(lower)?.[0], text };
  }
  if (/\bfunding\b/.test(lower)) {
    let sign: 1 | -1 | undefined;
    if (/\bnegative\b|flipped (red|negative)|shorts? (are )?paying/.test(lower)) sign = -1;
    else if (/\bpositive\b|longs? (are )?paying|\bhigh\b|\bexpensive\b/.test(lower)) sign = 1;
    const pct = findNumbers(lower).find((n) => n.percent);
    if (pct && sign === undefined) sign = /-\s?\d/.test(lower) ? -1 : 1;
    if (sign !== undefined) return { kind: 'claim', topic: 'funding', symbol, sign, value: pct?.value, text };
  }
  if (/\btvl\b/.test(lower)) {
    const n = findNumbers(lower).find((h) => !h.percent);
    return { kind: 'claim', topic: 'tvl', symbol, value: n?.value, text };
  }
  if (/\b(listing|listed|getting listed|list(ed)? on)\b/.test(lower) && /\b(binance|coinbase|okx|bybit|upbit|robinhood)\b/.test(lower)) {
    return { kind: 'claim', topic: 'listing', symbol, text };
  }
  const change = /\b(up|down|pumped|dumped|dropped|rallied|fell|rose|bled)\b[^.?!]{0,12}?(\d+(?:\.\d+)?)\s?(%|percent)|(\d+(?:\.\d+)?)\s?(%|percent)\s?(up|down|higher|lower)\b/.exec(lower);
  if (change) {
    const word = change[1] ?? change[6] ?? '';
    const value = Number(change[2] ?? change[4]);
    const sign: 1 | -1 = /down|dumped|dropped|fell|bled|lower/.test(word) ? -1 : 1;
    return { kind: 'claim', topic: 'change', symbol, value, sign, text };
  }
  const price = /\b(is at|trading at|sitting at|is around|is now|at like|currently)\b/.exec(lower);
  if (price) {
    const n = findNumbers(lower.slice(price.index)).find((h) => !h.percent);
    if (n) return { kind: 'claim', topic: 'price', symbol, value: n.value, text };
  }
  return null;
}
