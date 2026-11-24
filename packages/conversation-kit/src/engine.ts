import { callCard, claimCard, contextCard, manageCard, questionCard } from './cards.js';
import { detect } from './detect.js';
import type {
  Card,
  ClaimCheck,
  ContextProviders,
  Detection,
  Gesture,
  Intent,
  Position,
  Quote,
  Side,
  SpeakerRole,
  TranscriptSegment,
} from './types.js';

/* ------------------------------ session ledger ------------------------------ */

export interface Mention {
  symbol: string;
  speaker: SpeakerRole;
  tMs: number;
  price?: number;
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
  questions: LedgerEntry<{ symbol?: string; text: string }>[];
  followups: LedgerEntry<{ text: string; due?: string }>[];
  notes: LedgerEntry<{ text: string }>[];
  intents: LedgerEntry<{ intent: Intent; cardId: string }>[];
}

export function emptyLedger(): SessionLedger {
  return { transcript: [], mentions: [], claims: [], calls: [], questions: [], followups: [], notes: [], intents: [] };
}

/* ------------------------------ engine ------------------------------ */

export interface CueEngineOptions {
  providers: ContextProviders;
  /** Clock in ms since session start. */
  now: () => number;
  /** Minimum gap between two non-urgent cards. Calm by default. */
  minGapMs?: number;
  /** Don't show the same entity twice within this window. */
  entityCooldownMs?: number;
  /** How long a non-sticky card stays before the next one may replace it. */
  holdMs?: number;
  /** Cards at or above this priority may interrupt the current card. */
  urgentPriority?: number;
  /** How to treat frames with no speaker role (e.g. phone mic). */
  unknownSpeakerAs?: SpeakerRole;
  /** Whether "open position" actions are offered at all. */
  canExecute?: boolean;
}

export type CardListener = (card: Card | null) => void;

/**
 * Turns transcript segments into a calm stream of cards.
 *
 * Rules of the road (the eye-contact contract):
 *  - at most one card on the lens at a time, never more than 5 lines;
 *  - non-urgent cards wait `minGapMs` after the previous one;
 *  - the same coin/claim is not repeated within `entityCooldownMs`;
 *  - only urgent cards (a contradicted claim, a question about your position)
 *    interrupt; nothing executes without an explicit tap.
 */
export class CueEngine {
  readonly ledger: SessionLedger = emptyLedger();
  private queue: Card[] = [];
  private shown: Card | null = null;
  private shownAt = -Infinity;
  private lastShownAt = -Infinity;
  private cooldown = new Map<string, number>();
  private listeners = new Set<CardListener>();
  private readonly o: Required<Omit<CueEngineOptions, 'providers' | 'now'>>;

  constructor(private readonly opts: CueEngineOptions) {
    this.o = {
      minGapMs: opts.minGapMs ?? 6000,
      entityCooldownMs: opts.entityCooldownMs ?? 45_000,
      holdMs: opts.holdMs ?? 9000,
      urgentPriority: opts.urgentPriority ?? 80,
      unknownSpeakerAs: opts.unknownSpeakerAs ?? 'self',
      canExecute: opts.canExecute ?? false,
    };
  }

  onCard(l: CardListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  get current(): Card | null {
    return this.shown;
  }

  /** Feed a transcript segment. Interim segments are ignored. Returns cards produced. */
  async ingest(seg: TranscriptSegment): Promise<Card[]> {
    if (!seg.isFinal || seg.text.trim().length === 0) return [];
    const speaker: SpeakerRole = seg.speaker === 'unknown' ? this.o.unknownSpeakerAs : seg.speaker;
    const normalized = { ...seg, speaker };
    this.ledger.transcript.push(normalized);
    const detections = detect(seg.text, speaker);
    const cards: Card[] = [];
    for (const d of detections) {
      const card = await this.handle(d, seg.endMs);
      if (card) cards.push(card);
    }
    for (const c of cards) this.enqueue(c);
    this.pump();
    return cards;
  }

  private async handle(d: Detection, tMs: number): Promise<Card | null> {
    const { market, positions, facts, notes } = this.opts.providers;
    const now = this.opts.now();
    switch (d.kind) {
      case 'asset': {
        const [quote, pos, note] = await Promise.all([
          safe(() => market?.getQuote(d.symbol)),
          safe(() => positions?.getPosition(d.symbol)),
          safe(() => notes?.lookup(d.symbol)),
        ]);
        this.ledger.mentions.push({ symbol: d.symbol, speaker: d.speaker, tMs, price: quote?.price });
        return contextCard(d.symbol, quote ?? null, pos ?? null, note ?? null, now);
      }
      case 'claim': {
        const check: ClaimCheck = (await safe(() => facts?.check(d))) ?? {
          verdict: 'unverified',
          detail: 'no source for this',
        };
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
        if (d.speaker !== 'self') return null;
        const [quote, pos] = await Promise.all([
          safe(() => market?.getQuote(d.symbol)),
          safe(() => positions?.getPosition(d.symbol)),
        ]);
        this.ledger.calls.push({
          tMs,
          speaker: d.speaker,
          item: { symbol: d.symbol, side: d.side, price: d.price ?? quote?.price, stop: d.stop, text: d.text },
        });
        return callCard(d, quote ?? null, pos ?? null, this.o.canExecute, now);
      }
      case 'manage': {
        if (d.speaker !== 'self') return null;
        const pos = (await safe(() => positions?.getPosition(d.symbol))) ?? null;
        return manageCard(d, pos, now);
      }
      case 'followup': {
        // "Can you send me the deck?" + "I'll send you the deck" is one task.
        const dup = this.ledger.followups.findIndex((f) => similar(f.item.text, d.text) >= 0.5);
        const entry = { tMs, speaker: d.speaker, item: { text: d.text, due: d.due } };
        if (dup < 0) this.ledger.followups.push(entry);
        else if (d.speaker === 'self') this.ledger.followups[dup] = { ...entry, item: { text: d.text, due: d.due ?? this.ledger.followups[dup]!.item.due } };
        return null;
      }
    }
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

  /** Advance the display. Call on a timer (e.g. every 500 ms) and after ingest. */
  pump(): Card | null {
    const now = this.opts.now();
    const head = this.queue[0];
    const cur = this.shown;

    if (cur && !cur.sticky && now - this.shownAt >= this.o.holdMs) {
      this.setShown(null, now);
    }
    if (!head) return this.shown;

    const curNow = this.shown;
    const urgent = head.priority >= this.o.urgentPriority;
    const canReplace =
      curNow === null
        ? urgent || now - this.lastShownAt >= this.o.minGapMs
        : urgent && head.priority > curNow.priority;

    if (canReplace) {
      this.queue.shift();
      this.setShown(head, now);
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
   * Resolve a gesture against the current card. Returns the intent to execute
   * (the host executes it and reports back), or null if nothing applies.
   */
  act(gesture: Gesture): Intent | null {
    const card = this.shown;
    if (!card) return null;
    const action = card.actions.find((a) => a.gesture === gesture);
    if (!action) return null;
    const now = this.opts.now();
    this.ledger.intents.push({ tMs: now, speaker: 'self', item: { intent: action.intent, cardId: card.id } });
    if (action.intent.type === 'note') {
      this.ledger.notes.push({ tMs: now, speaker: 'self', item: { text: action.intent.text } });
    }
    this.setShown(null, now);
    this.pump();
    return action.intent;
  }

  /** Show a card immediately (e.g. execution result, pre-meeting brief). */
  push(card: Card): void {
    const now = this.opts.now();
    this.setShown(card, now);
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
  const toks = (s: string) =>
    new Set((s.toLowerCase().match(/[a-z0-9']+/g) ?? []).filter((w) => !STOP_WORDS.has(w)));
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
