import { callCard, callNotionals, claimCard, contextCard, manageCard, questionCard, theirTradeCard, withVariant } from './cards.js';
import { detect } from './detect.js';
import { followupOwner, resolveSpeaker } from './speaker.js';
import {
  isExecuting,
  type Card,
  type ClaimCheck,
  type ContextProviders,
  type Detection,
  type Gesture,
  type Intent,
  type Owner,
  type RuleVerdict,
  type TradeRules,
  type Position,
  type Quote,
  type Side,
  type SpeakerRole,
  type TranscriptSegment,
} from './types.js';

/* ------------------------------ session ledger ------------------------------ */

export interface Mention {
  symbol: string;
  speaker: SpeakerRole;
  tMs: number;
  price?: number;
  /** Where the price came from (provenance carries into the recap). */
  source?: string;
}

export interface LedgerEntry<T> {
  tMs: number;
  speaker: SpeakerRole;
  item: T;
}

export interface SessionLedger {
  transcript: TranscriptSegment[];
  mentions: Mention[];
  claims: LedgerEntry<{ text: string; topic: string; symbol?: string; check: ClaimCheck }>[];
  calls: LedgerEntry<{ symbol: string; side: Side; price?: number; stop?: number; text: string }>[];
  /** "I'll trim half my SOL": trims and closes stated in the conversation, by whoever said them. */
  moves: LedgerEntry<{ symbol: string; op: 'trim' | 'close'; fraction: number; text: string }>[];
  questions: LedgerEntry<{ symbol?: string; text: string }>[];
  followups: LedgerEntry<{ text: string; due?: string; owner: Owner }>[];
  notes: LedgerEntry<{ text: string }>[];
  intents: LedgerEntry<{ intent: Intent; cardId: string }>[];
  /** Decisions offered on the lens that were never confirmed. */
  expired: LedgerEntry<{ title: string }>[];
}

export function emptyLedger(): SessionLedger {
  return { transcript: [], mentions: [], claims: [], calls: [], moves: [], questions: [], followups: [], notes: [], intents: [], expired: [] };
}

/* ------------------------------ engine ------------------------------ */

export interface CueEngineOptions {
  providers: ContextProviders;
  /** Engine clock in ms (session wall clock live, manual in scripted replays). */
  now: () => number;
  /** Minimum gap between two non-urgent cards. Calm by default. */
  minGapMs?: number;
  /** Don't show the same entity twice within this window. */
  entityCooldownMs?: number;
  /** How long a non-sticky card stays before the next one may replace it. */
  holdMs?: number;
  /** Cards at or above this priority may interrupt the current card. */
  urgentPriority?: number;
  /** Whether "open position" actions are offered at all. */
  canExecute?: boolean;
  /** Notional choices (USD) offered by swiping an "open" decision, already capped. */
  notionals?: number[];
  defaultNotional?: number;
  /** Label for the execution venue on decision cards, e.g. "testnet". */
  venueLabel?: string;
  /**
   * When a symbol trades on a venue of its own (e.g. ETH from a testnet wallet
   * while the rest is on paper): that venue's label and sizes, for its cards.
   */
  tradeTerms?: (symbol: string) => { venueLabel?: string; notionals?: number[]; defaultNotional?: number } | undefined;
  /** SAFE-04: the host's pre-trade rules; each decision shows their verdict and a blocked choice has no tap. */
  rules?: TradeRules;
  /** A decision must have been on the lens this long before a tap executes it. */
  minDwellMs?: number;
  /** The other person's first name, for "RAHUL: TRIM 50% SOL" (default "THEM"). */
  otherName?: string;
}

/** What the glasses report about the card the wearer actually saw when tapping. */
export interface ActContext {
  cardId?: string;
  rev?: number;
  shownForMs?: number;
}

export type ActResult =
  | { ok: true; intent: Intent; card: Card }
  | { ok: false; reason: 'no_card' | 'no_action' | 'stale_card' | 'too_fast' | 'expired' };

export type CardListener = (card: Card | null) => void;

/**
 * Turns transcript segments into a calm stream of cards.
 *
 * Rules of the road (the eye-contact contract):
 *  - at most one card on the lens at a time;
 *  - non-urgent cards wait `minGapMs` after the previous one;
 *  - the same coin/claim is not repeated within `entityCooldownMs`;
 *  - only urgent cards (a contradicted claim, a question about your position,
 *    something you just said) interrupt;
 *  - nothing executes without a tap on the exact card (id + revision) that was
 *    on the lens long enough to be read, and decisions withdraw themselves.
 */
export class CueEngine {
  readonly ledger: SessionLedger = emptyLedger();
  private queue: Card[] = [];
  private shown: Card | null = null;
  private shownAt = -Infinity;
  private lastShownAt = -Infinity;
  private mutedUntil = -Infinity;
  private cooldown = new Map<string, number>();
  private listeners = new Set<CardListener>();
  private readonly o: Required<Omit<CueEngineOptions, 'providers' | 'now' | 'notionals' | 'defaultNotional' | 'venueLabel' | 'tradeTerms' | 'rules' | 'otherName'>>;

  constructor(private readonly opts: CueEngineOptions) {
    this.o = {
      minGapMs: opts.minGapMs ?? 6000,
      entityCooldownMs: opts.entityCooldownMs ?? 45_000,
      holdMs: opts.holdMs ?? 9000,
      urgentPriority: opts.urgentPriority ?? 80,
      canExecute: opts.canExecute ?? false,
      minDwellMs: opts.minDwellMs ?? 400,
    };
  }

  onCard(l: CardListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  get current(): Card | null {
    return this.shown;
  }

  get muted(): boolean {
    return this.opts.now() < this.mutedUntil;
  }

  /** The engine clock (ms). */
  get nowMs(): number {
    return this.opts.now();
  }

  /** Feed a transcript segment. Interim segments are ignored. Returns cards produced. */
  async ingest(seg: TranscriptSegment): Promise<Card[]> {
    if (!seg.isFinal || seg.text.trim().length === 0) return [];
    this.ledger.transcript.push(seg);
    const cards: Card[] = [];
    const byVoice = seg.attribution?.by === 'voice';
    for (const raw of detect(seg.text, seg.speaker)) {
      const speaker = resolveSpeaker(raw, seg.speaker);
      // Trades are gated on the old evidence unless the voice vetoes (see Attribution).
      const gate = seg.attribution ? resolveSpeaker(raw, seg.attribution.gate) : speaker;
      const d: Detection = raw.kind === 'followup' ? { ...raw, speaker, owner: followupOwner(raw.text, speaker) } : { ...raw, speaker };
      const card = await this.handle(d, seg.endMs, { gate, byVoice });
      if (card) cards.push(card);
    }
    for (const c of cards) this.enqueue(c);
    this.pump();
    return cards;
  }

  private async handle(d: Detection, tMs: number, who: { gate: SpeakerRole; byVoice: boolean } = { gate: d.speaker, byVoice: false }): Promise<Card | null> {
    const { market, positions, facts, notes } = this.opts.providers;
    const now = this.opts.now();
    switch (d.kind) {
      case 'asset': {
        const [quote, pos, note] = await Promise.all([
          safe(() => market?.getQuote(d.symbol)),
          safe(() => positions?.getPosition(d.symbol)),
          safe(() => notes?.lookup(d.symbol)),
        ]);
        this.ledger.mentions.push({ symbol: d.symbol, speaker: d.speaker, tMs, price: quote?.price, source: quote?.source });
        return contextCard(d.symbol, quote ?? null, pos ?? null, note ?? null, now);
      }
      case 'claim': {
        const check: ClaimCheck = (await safe(() => facts?.check(d))) ?? { verdict: 'unverified', detail: 'no source for this' };
        this.ledger.claims.push({ tMs, speaker: d.speaker, item: { text: d.text, topic: d.topic, symbol: d.symbol, check } });
        return claimCard(d, check, now);
      }
      case 'position_question': {
        // A question about *your* book only matters when someone else asks it.
        if (d.speaker === 'self') return null;
        const all = (await safe(() => positions?.getPositions())) ?? [];
        this.ledger.questions.push({ tMs, speaker: d.speaker, item: { symbol: d.symbol, text: d.text } });
        return questionCard(d.symbol, all, now);
      }
      case 'call': {
        const [quote, pos] = await Promise.all([safe(() => market?.getQuote(d.symbol)), safe(() => positions?.getPosition(d.symbol))]);
        this.ledger.calls.push({
          tMs,
          speaker: d.speaker,
          item: { symbol: d.symbol, side: d.side, price: d.price ?? quote?.price, stop: d.stop, text: d.text },
        });
        // Their calls are worth knowing, never worth a button.
        if (who.gate !== 'self') return d.speaker === 'other' ? theirTradeCard(d, pos ?? null, now, this.opts.otherName) : null;
        const terms = this.opts.tradeTerms?.(d.symbol);
        const sizes = { notionals: terms?.notionals ?? this.opts.notionals, defaultNotional: terms?.defaultNotional ?? this.opts.defaultNotional };
        // SAFE-04: every size the card offers gets the host's verdict. A rule that
        // can't be checked blocks an open (fail closed).
        const rules = this.opts.rules;
        const verdicts =
          rules && this.o.canExecute
            ? await Promise.all(
                callNotionals(sizes).map(async (usd): Promise<RuleVerdict> => (await safe(() => rules.check({ type: 'open', symbol: d.symbol, notionalUsd: usd }))) ?? { ok: false, reason: 'rules unavailable' }),
              )
            : undefined;
        return callCard(d, quote ?? null, pos ?? null, now, {
          canExecute: this.o.canExecute,
          ...sizes,
          venueLabel: terms?.venueLabel ?? this.opts.venueLabel,
          byVoice: who.byVoice,
          verdicts,
        });
      }
      case 'manage': {
        this.ledger.moves.push({ tMs, speaker: d.speaker, item: { symbol: d.symbol, op: d.op, fraction: d.fraction, text: d.text } });
        const pos = (await safe(() => positions?.getPosition(d.symbol))) ?? null;
        if (who.gate !== 'self') return d.speaker === 'other' ? theirTradeCard(d, pos, now, this.opts.otherName) : null;
        // SAFE-04: reducing risk is never blocked by a rule that can't be checked (fail open).
        const rules = this.opts.rules;
        const verdict = rules && pos ? ((await safe(() => rules.check({ type: 'reduce', symbol: d.symbol, fraction: d.fraction }))) ?? { ok: true as const }) : undefined;
        return manageCard(d, pos, now, { byVoice: who.byVoice, verdict });
      }
      case 'desk': {
        // Only your own words reach the desk; someone else's "carry" is never a button.
        if (who.gate !== 'self') return null;
        return (await safe(() => this.opts.providers.desk?.card(d, now))) ?? null;
      }
      case 'followup': {
        // "Can you send me the deck?" + "I'll send you the deck" is one task.
        const dup = this.ledger.followups.findIndex((f) => similar(f.item.text, d.text) >= 0.5);
        const entry = { tMs, speaker: d.speaker, item: { text: d.text, due: d.due, owner: d.owner } };
        if (dup < 0) this.ledger.followups.push(entry);
        else if (d.speaker === 'self') {
          const prev = this.ledger.followups[dup]!;
          this.ledger.followups[dup] = { ...entry, item: { text: d.text, due: d.due ?? prev.item.due, owner: d.owner === 'unknown' ? prev.item.owner : d.owner } };
        }
        return null;
      }
    }
  }

  /** Queue a host-made card (e.g. a Telegram message) under the same calm rules. */
  offer(card: Card): void {
    this.enqueue(card);
    this.pump();
  }

  private enqueue(card: Card): void {
    const now = this.opts.now();
    const last = this.cooldown.get(card.entityKey);
    const urgent = card.priority >= this.o.urgentPriority;
    if (!urgent && last !== undefined && now - last < this.o.entityCooldownMs) return;
    this.queue = this.queue.filter((c) => c.entityKey !== card.entityKey);
    this.queue.push(card);
    this.queue.sort((a, b) => b.priority - a.priority || a.createdAtMs - b.createdAtMs);
    // Drop stale, low-value context from the queue.
    this.queue = this.queue.filter((c) => c.sticky || now - c.createdAtMs < 20_000).slice(0, 4);
  }

  /** Advance the display. Call on a timer (e.g. every 250-500 ms) and after ingest. */
  pump(): Card | null {
    const now = this.opts.now();
    const cur = this.shown;
    // ENG-06: stale non-sticky cards leave the queue on every tick, not only when another card arrives.
    if (this.queue.some((c) => !c.sticky && now - c.createdAtMs >= 20_000)) this.queue = this.queue.filter((c) => c.sticky || now - c.createdAtMs < 20_000);

    if (cur?.expiresAtMs !== undefined && now >= cur.expiresAtMs) {
      // Only an unanswered decision is worth a line in the recap.
      if (cur.tone === 'decision') this.ledger.expired.push({ tMs: now, speaker: 'self', item: { title: cur.title } });
      this.setShown(null, now);
    } else if (cur && !cur.sticky && now - this.shownAt >= this.o.holdMs) {
      this.setShown(null, now);
    }

    const head = this.queue[0];
    if (!head) return this.shown;
    const urgent = head.priority >= this.o.urgentPriority;
    if (!urgent && now < this.mutedUntil) return this.shown;

    const curNow = this.shown;
    // Low-priority status ("LISTENING") yields to any real cue at once.
    const yields = curNow !== null && curNow.priority < 20 && head.priority > curNow.priority;
    const canReplace =
      curNow === null ? urgent || yields || now - this.lastShownAt >= this.o.minGapMs : yields || (urgent && head.priority > curNow.priority);

    if (canReplace) {
      this.queue.shift();
      // A decision that sat in the queue still gets its full time on the lens.
      const fresh = head.expiresAtMs !== undefined ? { ...head, expiresAtMs: now + (head.expiresAtMs - head.createdAtMs) } : head;
      this.setShown(fresh, now);
    }
    return this.shown;
  }

  private setShown(card: Card | null, now: number): void {
    if (card) {
      this.cooldown.set(card.entityKey, now);
      this.lastShownAt = now;
      this.shownAt = now;
      // A richer card about a coin (claim, question, call, trim) already
      // carries its context: drop the queued plain context card for it.
      if (card.symbol && card.kind !== 'context') {
        const ctxKey = `ctx:${card.symbol}`;
        this.queue = this.queue.filter((c) => c.entityKey !== ctxKey);
        this.cooldown.set(ctxKey, now);
      }
    }
    this.shown = card;
    for (const l of this.listeners) l(card);
  }

  /**
   * Resolve a gesture against the card on the lens. Executing intents (orders,
   * sends) need the exact card id + revision the wearer saw, a minimum dwell,
   * and an unexpired card; anything else is refused with a reason.
   */
  act(gesture: Gesture, ctx: ActContext = {}): ActResult {
    const card = this.shown;
    if (!card) return { ok: false, reason: 'no_card' };
    const action = card.actions.find((a) => a.gesture === gesture);
    if (!action) return { ok: false, reason: 'no_action' };
    const now = this.opts.now();
    if (ctx.cardId !== undefined && (ctx.cardId !== card.id || (ctx.rev !== undefined && ctx.rev !== card.rev))) {
      return { ok: false, reason: 'stale_card' };
    }
    if (isExecuting(action.intent)) {
      if (card.expiresAtMs !== undefined && now >= card.expiresAtMs) return { ok: false, reason: 'expired' };
      const seen = ctx.shownForMs ?? now - this.shownAt;
      if (seen < this.o.minDwellMs) return { ok: false, reason: 'too_fast' };
    }
    this.ledger.intents.push({ tMs: now, speaker: 'self', item: { intent: action.intent, cardId: card.id } });
    if (action.intent.type === 'note') this.ledger.notes.push({ tMs: now, speaker: 'self', item: { text: action.intent.text } });
    this.setShown(null, now);
    // An executing tap is followed at once by the host's own card (SENDING…):
    // pulling the next queued card now would flash it and lose it under that.
    // It stays queued and shows when the result card is done.
    if (!isExecuting(action.intent)) this.pump();
    return { ok: true, intent: action.intent, card };
  }

  /** Swipe on a card with variants: show the next/previous one (rev bumps). */
  adjust(direction: 1 | -1): Card | null {
    const card = this.shown;
    if (!card?.variants || card.variants.length < 2) return null;
    const next = withVariant(card, (card.variant ?? 0) + direction);
    this.shown = next;
    for (const l of this.listeners) l(next);
    return next;
  }

  /** Hide whatever is on the lens without acting on it. */
  dismiss(): Card | null {
    const card = this.shown;
    if (!card) return null;
    this.setShown(null, this.opts.now());
    return card;
  }

  /** Show a card immediately (execution result, brief, a view). */
  push(card: Card): void {
    this.setShown(card, this.opts.now());
  }

  /** Suppress non-urgent cards for `ms`. */
  mute(ms: number): void {
    this.mutedUntil = this.opts.now() + ms;
  }

  /** Quote lookup for summary building (price now vs at mention). */
  async quote(symbol: string): Promise<Quote | null> {
    return (await safe(() => this.opts.providers.market?.getQuote(symbol))) ?? null;
  }

  async positions(): Promise<Position[]> {
    return (await safe(() => this.opts.providers.positions?.getPositions())) ?? [];
  }
}

const STOP_WORDS = new Set(['i', "i'll", 'you', 'me', 'the', 'a', 'to', 'by', 'can', 'could', 'will', 'and', 'please', 'done', 'my', 'your', 'us', 'we', 'of', 'on']);

/** Jaccard similarity of content words, ignoring who is doing it. */
function similar(a: string, b: string): number {
  const toks = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9']+/g) ?? []).filter((w) => !STOP_WORDS.has(w)));
  const x = toks(a);
  const y = toks(b);
  if (x.size === 0 || y.size === 0) return 0;
  let inter = 0;
  for (const w of x) if (y.has(w)) inter++;
  return inter / (x.size + y.size - inter);
}

async function safe<T>(fn: () => Promise<T> | T | undefined): Promise<T | undefined> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}
