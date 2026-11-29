import { ASSETS, TRADING_CONTEXT } from './assets.js';
import { followupOwner } from './speaker.js';
import { WHEN_RE } from './time.js';
import type { Detection, Side, SpeakerRole } from './types.js';

interface AssetHit {
  symbol: string;
  alias: string;
  index: number;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Split into sentences, keeping whether each one was a question. A sentence
 * ends at . ? or ! followed by whitespace, so "0.01%" and "68.99" stay whole.
 */
export function sentences(text: string): { text: string; question: boolean }[] {
  return text
    .split(/(?<=[.?!])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => ({ text: s, question: /\?["')\]]*$/.test(s) }));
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

/** The asset an action word refers to: the first one after it, else the nearest before it. */
function assetFor(assets: AssetHit[], at: number): string | undefined {
  const after = assets.find((a) => a.index >= at);
  if (after) return after.symbol;
  return [...assets].reverse().find((a) => a.index < at)?.symbol;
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

/** The number right after the first match of `re` (a few characters at most), if any. */
function numberAfter(text: string, re: RegExp): number | undefined {
  const m = re.exec(text);
  if (!m) return undefined;
  const rest = text.slice(m.index + m[0].length, m.index + m[0].length + 24);
  const n = findNumbers(rest).find((h) => !h.percent && h.index <= 3);
  return n?.value;
}

/** The number right after any match of `re` (global): "looking at ETH ... long here at 3,412" reads 3,412. */
function numberAfterAny(text: string, re: RegExp): number | undefined {
  for (const m of text.matchAll(re)) {
    const rest = text.slice(m.index + m[0].length, m.index + m[0].length + 24);
    const n = findNumbers(rest).find((h) => !h.percent && h.index <= 3);
    if (n) return n.value;
  }
  return undefined;
}

/* ------------------------------ patterns ------------------------------ */

const FIRST_PERSON = /\b(i|i'm|im|i am|i'll|i will|i'd|we|we're|we'll|let's|lets|my|me)\b/;
const NEGATION = /\b(not|never|no longer|wouldn't|won't|don't|didn't|isn't|aren't|can't|cannot)\b/;
/** Present/future intent only: "bought", "longed", "added" describe the past and never become a trade. */
const LONG_INTENT = /\b(going long|get long|getting long|long|longing|buy|buying|bid|bidding|add to|adding to|add more|adding more|add some|load up|loading up)\b/;
const SHORT_INTENT = /\b(going short|get short|getting short|short|shorting|fade|fading)\b/;
const PAST_STATE = /\b(was|were|had been|used to be|went|got)\s+(long|short)\b/;
/** Everyday idioms that contain trading words but never mean a trade. */
const IDIOMS =
  /\b(as long as|how long|so long|long time|long[- ]term|before long|all day long|long story|long run|in short|short[- ]term|short notice|falls? short|short of|short on|cut short|for short|short while|shortlist|buy (you|me|him|her|them|us|a round|coffee|lunch|dinner|drinks)|sell (you|me|him|her|them|us) on|close to (buying|selling|longing|shorting|adding|getting|going|trimming|cutting)|close to|closer|closely|close call|close friends?|close by|up close)\b/g;
const MANAGE_RE =
  /\b(trim|trimming|take profit|taking profit|take some off|cut|cutting|reduce|reducing|sell|selling|close|closing|exit|exiting|get out of|getting out of)\b/;
const CLOSE_RE = /\b(close|closing|exit|exiting|get out of|getting out of|sell all|sell everything|dump all)\b/;
const POSITION_Q_RE =
  /\b(are|r) (you|u) (still )?(long|short|in|holding|bullish on|bearish on|positioned)\b|\byour (position|exposure|bags?|size|pnl|p&l) (on|in|to)\b|\bwhat('s| is) your (position|exposure|book|pnl|p&l)\b|\b(do|did) (you|u) (still )?(hold|have|own|sell|buy)\b|\bhow much \$?[a-z]+ (do|did) (you|u) (have|hold|own)\b|\b(you|u) still (in|long|short|holding)\b/;
const FOLLOWUP_RE =
  /\b(i'll|i will|let me|we'll|we will|can you|could you|please|you'll)\b[^.?!]{0,50}?\b(send|share|intro|introduce|follow up|ping|email|schedule|set up|book|loop in|forward)\b|\b(intro|introduce|send|forward|ping|email) (me|us)\b/;

function sideOf(lower: string): { side: Side; index: number } | undefined {
  if (PAST_STATE.test(lower)) return undefined;
  const l = LONG_INTENT.exec(lower);
  const s = SHORT_INTENT.exec(lower);
  if (l && s) return l.index < s.index ? { side: 'long', index: l.index } : { side: 'short', index: s.index };
  if (l) return { side: 'long', index: l.index };
  if (s) return { side: 'short', index: s.index };
  return undefined;
}

const CARRY_WORD = /\b(carry|carry trade|basis trade|funding trade|funding arb|funding arbitrage|delta[- ]neutral)\b/;
const CARRY_OPEN = /\b(put on|putting on|open|opening|start|starting|run|running|do|doing|take|taking|set up|setting up|get into|getting into|go into|going into)\b/;
const CARRY_CLOSE = /\b(unwind|unwinding|close|closing|take off|taking off|exit|exiting|kill|killing|get out of|getting out of|stop|stopping)\b/;
const HEDGE_RE = /\b(hedge|hedging|hedge out|hedged out)\b/;
/** "put on the SOL carry" works without "I": the imperative is the wearer talking to their own desk. */
const IMPERATIVE_DESK = /^\s*(put on|open|unwind|close|hedge|start|run|kill)\b/;

/** "200 a leg", "$300 per leg", "500 each side" -> 200 / 300 / 500 (USD per leg). */
function perLegUsd(lower: string): number | undefined {
  const m = /\$?\s?(\d[\d,]*(?:\.\d+)?)\s?(k)?\s?(dollars?|usd|bucks)?\s?(a|per|each)\s?(leg|side)\b|\b(\d[\d,]*)\s?(k)?\s?(dollars?|usd)?\s?each\b/.exec(lower);
  if (!m) return undefined;
  const raw = (m[1] ?? m[6] ?? '').replace(/,/g, '');
  const n = Number(raw) * (m[2] || m[7] ? 1000 : 1);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function deskIntent(lower: string, firstPerson: boolean, negated: boolean, question: boolean): { op: 'open' | 'close' | 'hedge'; index: number; usd?: number; fraction?: number } | null {
  if (negated || question || !firstPerson) return null;
  const carry = CARRY_WORD.exec(lower);
  if (carry) {
    const close = CARRY_CLOSE.exec(lower);
    const open = CARRY_OPEN.exec(lower);
    if (close && (!open || close.index <= open.index)) return { op: 'close', index: carry.index };
    if (open) return { op: 'open', index: carry.index, usd: perLegUsd(lower) };
    return null;
  }
  const hedge = HEDGE_RE.exec(lower);
  if (hedge) {
    const f = fractionOf(lower);
    return { op: 'hedge', index: hedge.index, fraction: f.explicit ? f.fraction : 1 };
  }
  return null;
}

/**
 * Fraction of a position the speaker means, parsed before deciding trim vs
 * close. With `from` (where the trim word is), only that clause counts:
 * "trim my SOL, it's up 40% this week" is a trim of half, not 40%.
 */
export function fractionOf(lower: string, from?: number): { fraction: number; explicit: boolean } {
  let scope = lower;
  if (from !== undefined) {
    const tail = lower.slice(from);
    scope = (tail.split(/[,;:]|\b(?:it's|its|it is|because|since|which|as it|now that|while|after it)\b/)[0] ?? tail).slice(0, 48);
  }
  const pct = /(\d{1,3}(?:\.\d+)?)\s?(%|percent)/.exec(scope);
  if (pct) return { fraction: Math.min(1, Math.max(0.01, Number(pct[1]) / 100)), explicit: true };
  if (/\bthree quarters\b/.test(scope)) return { fraction: 0.75, explicit: true };
  // "half an hour", "this quarter" are times, not sizes.
  if (/\bhalf\b(?! (an |past )?hour| time| past)/.test(scope)) return { fraction: 0.5, explicit: true };
  if (/\b(a|one) third\b|\bthird of\b|\bone-third\b/.test(scope)) return { fraction: 1 / 3, explicit: true };
  if (/\b(a|one) quarter\b|\bquarter of\b/.test(scope)) return { fraction: 0.25, explicit: true };
  if (/\b(all|everything|whole|entire|full)\b/.test(scope)) return { fraction: 1, explicit: true };
  return { fraction: 0.5, explicit: false };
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
      out.push({ kind: 'followup', text: s.text, due, owner: followupOwner(s.text, speaker), speaker });
    }

    if (!primary) continue;
    const firstPerson = FIRST_PERSON.test(lower);
    const negated = NEGATION.test(lower);
    const intentText = lower.replace(IDIOMS, (m) => ' '.repeat(m.length));

    // A cross-exchange carry or hedge, in the speaker's own words. Checked before
    // trims and calls: "close the SOL carry" is a two-leg close, not a position close.
    const desk = deskIntent(lower, firstPerson || IMPERATIVE_DESK.test(lower), negated, s.question);
    if (desk) {
      const symbol = assetFor(assets, desk.index) ?? primary;
      out.push({ kind: 'desk', op: desk.op, symbol, usd: desk.usd, fraction: desk.fraction, speaker, text: s.text });
      continue;
    }

    // Managing an existing position ("I'm going to trim half my SOL", "close half my ETH")
    const manage = MANAGE_RE.exec(intentText);
    if (manage && firstPerson && !negated && !s.question) {
      const symbol = assetFor(assets, manage.index) ?? primary;
      const { fraction, explicit } = fractionOf(lower, manage.index);
      const closing = CLOSE_RE.test(lower);
      const final = closing && !explicit ? 1 : fraction;
      out.push({
        kind: 'manage',
        symbol,
        op: final >= 1 ? 'close' : 'trim',
        fraction: final,
        defaulted: !explicit && !closing,
        speaker,
        text: s.text,
      });
      continue;
    }

    // A call ("I'm going long ETH here, stop 3300"). Past tense never becomes a call.
    const side = sideOf(intentText);
    if (side && firstPerson && !negated && !s.question) {
      const symbol = assetFor(assets, side.index) ?? primary;
      const STOP_WORDS = /\b(stop([- ]loss)?( at| is| around| below| above)?|invalidation( at| is)?|invalidated (below|above))\b/;
      const STOP_RE = new RegExp(`${STOP_WORDS.source}\\s*\\$?[\\d,.]+\\s*k?`);
      const stop = numberAfter(lower, STOP_WORDS);
      // Entry price is read from the sentence with the stop clause removed,
      // so "long ETH, stop at 3,300" doesn't become an entry of 3,300. Every
      // at/around/@ is tried, so "looking at ETH ... long here at 3,412" works.
      const price = numberAfterAny(lower.replace(STOP_RE, ' '), /(?:\b(?:here at|at|around|near|from)\b|@)/g);
      out.push({ kind: 'call', symbol, side: side.side, price, stop, speaker, text: s.text });
      continue;
    }

    // Claims that can be checked against live data
    const claim = detectClaim(s.text, lower, primary);
    if (claim) out.push({ ...claim, speaker });
  }

  return out;
}

type ClaimNoSpeaker = Omit<Extract<Detection, { kind: 'claim' }>, 'speaker'>;

/** A change said over another window than a day ("this week", "since launch", "ytd"). */
const OTHER_WINDOW =
  /\b(this|last|past|over the|in a|in the last|in the past|a) (week|month|year|weekend|quarter)\b|\b(weekly|monthly|ytd|year to date|all[- ]time|since launch|since listing|since the ath)\b|\bsince (january|february|march|april|may|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b(in|over) \d+ (days|weeks|months)\b/;

function detectClaim(text: string, lower: string, symbol: string): ClaimNoSpeaker | null {
  if (/\bunlock(s|ing)?\b/.test(lower)) {
    return { kind: 'claim', topic: 'unlock', symbol, when: WHEN_RE.exec(lower)?.[0], text };
  }
  if (/\bfunding\b/.test(lower)) {
    let sign: 1 | -1 | undefined;
    if (/\bnegative\b|flipped (red|negative)|shorts? (are )?paying/.test(lower)) sign = -1;
    else if (/\bpositive\b|longs? (are )?paying|\bhigh\b|\bexpensive\b|\b(crazy|insane|wild|huge|massive|elevated)\b|through the roof/.test(lower)) sign = 1;
    const pct = findNumbers(lower).find((n) => n.percent);
    // Only a minus right before the percentage counts ("24-7" says nothing about the sign).
    if (pct && sign === undefined) sign = /(-|−|minus |negative )\s*\$?$/.test(lower.slice(Math.max(0, pct.index - 9), pct.index)) ? -1 : 1;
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
    // Live data is the 24h change: a claim about a week or a month can't be called wrong with it.
    const window = OTHER_WINDOW.test(lower) ? ('other' as const) : undefined;
    return { kind: 'claim', topic: 'change', symbol, value, sign, ...(window ? { window } : {}), text };
  }
  // The number must follow the phrase: "ETH is now the second biggest coin, top 2" is no price claim.
  const value = numberAfter(lower, /\b(is at|trading at|sitting at|is around|is now|at like|currently)\b(?:\s+(?:at|around|about|like|near))?/);
  if (value !== undefined) return { kind: 'claim', topic: 'price', symbol, value, text };
  return null;
}
