/**
 * Core types for the conversation pipeline.
 *
 * Everything here is glasses-agnostic: an adapter (Even Hub, MentraOS, a test
 * harness) feeds PCM frames + speaker roles in, and renders Cards out.
 */

/** Who spoke, as classified by the glasses' audio algorithm (G2 `speakerRole`). */
export type SpeakerRole = 'self' | 'other' | 'unknown';

/** One audio frame. G2 delivers 100 ms of 16 kHz s16le mono (3,200 bytes). */
export interface PcmFrame {
  pcm: Uint8Array;
  role: SpeakerRole;
  /** Milliseconds of audio received since session start (the audio clock). */
  tMs: number;
}

/** A transcript segment produced by a speech-to-text engine. */
export interface TranscriptSegment {
  id: string;
  text: string;
  isFinal: boolean;
  speaker: SpeakerRole;
  /** Audio-clock milliseconds since session start. */
  startMs: number;
  endMs: number;
  /** How `speaker` was decided (final segments that went through the pipeline). */
  attribution?: Attribution;
}

/**
 * Who said a sentence, and on what evidence.
 *  - `by`: 'voice' (matched against the wearer's voiceprint), 'g2' (the
 *    glasses' role), 'grammar' (nothing known: detection rules decide), or
 *    'script' (a scripted replay).
 *  - `gate`: the speaker trade cards are gated on. Voice can only veto here
 *    (someone else's voice), never add a trade the old rules wouldn't offer.
 */
export interface Attribution {
  by: 'voice' | 'g2' | 'grammar' | 'script';
  gate: SpeakerRole;
  /** Similarity to the wearer's voiceprint, when the speech was scored. */
  sim?: number;
  /** The voice track's verdict, when one ran. */
  voice?: 'self' | 'other' | 'gray' | 'mixed' | 'none';
}

export type Side = 'long' | 'short';

/** Who owes a follow-up: the wearer, the other person, or unclear (unknown speaker). */
export type Owner = 'you' | 'them' | 'unknown';

/** Something worth reacting to, extracted from one transcript segment. */
export type Detection =
  | { kind: 'asset'; symbol: string; alias: string; speaker: SpeakerRole }
  | {
      kind: 'call';
      symbol: string;
      side: Side;
      price?: number;
      stop?: number;
      speaker: SpeakerRole;
      text: string;
    }
  | {
      kind: 'manage';
      symbol: string;
      /** 'close' only when the whole position is meant; any fraction < 1 is a trim. */
      op: 'trim' | 'close';
      fraction: number;
      /** True when the fraction was not said and the default was used. */
      defaulted: boolean;
      speaker: SpeakerRole;
      text: string;
    }
  | {
      kind: 'claim';
      topic: ClaimTopic;
      symbol?: string;
      value?: number;
      /** Direction for change/funding claims: positive or negative. */
      sign?: 1 | -1;
      /** Free-form time hint, e.g. "next week". */
      when?: string;
      /** A change claim said over another window than a day ("this week"): live 24h data can't judge it. */
      window?: 'other';
      speaker: SpeakerRole;
      text: string;
    }
  | { kind: 'position_question'; symbol?: string; speaker: SpeakerRole; text: string }
  /**
   * A cross-exchange carry or hedge in your own words: "put on the SOL carry,
   * 200 a leg" (open), "unwind the SOL carry" (close), "hedge half my SOL".
   */
  | { kind: 'desk'; op: 'open' | 'close' | 'hedge'; symbol: string; usd?: number; fraction?: number; speaker: SpeakerRole; text: string }
  | { kind: 'followup'; text: string; due?: string; owner: Owner; speaker: SpeakerRole };

export type ClaimTopic = 'price' | 'change' | 'funding' | 'unlock' | 'tvl' | 'listing';

/* ------------------------------------------------------------------ */
/* Context providers: the live context Conversate's Prep Notes lack.  */
/* ------------------------------------------------------------------ */

export interface Quote {
  symbol: string;
  price: number;
  change24hPct?: number;
  /** Funding rate per funding interval, in percent (e.g. 0.01 = 0.01%). */
  fundingPct?: number;
  /** Length of the funding interval in hours (8 on Binance/Bybit, 1 on Hyperliquid). */
  fundingIntervalH?: number;
  /** Venue that supplied price and 24h change, e.g. "Bybit". */
  source?: string;
  /** Venue that supplied funding. */
  fundingSource?: string;
  /**
   * Synthetic data (testnet, demo book, offline snapshot): fine to display,
   * never good enough for a verdict about what someone said.
   */
  synthetic?: boolean;
  fundingSynthetic?: boolean;
}

export interface Position {
  symbol: string;
  side: Side;
  /** Absolute contract quantity (in coin units). */
  size: number;
  entry: number;
  mark: number;
  leverage?: number;
  liqPrice?: number;
  unrealizedPnl?: number;
  /** PnL as % of margin (ROE) when leverage is known, else % price move. */
  pnlPct?: number;
}

export interface MarketProvider {
  getQuote(symbol: string): Promise<Quote | null>;
}

export interface PositionProvider {
  getPosition(symbol: string): Promise<Position | null>;
  getPositions(): Promise<Position[]>;
}

export type Verdict = 'confirmed' | 'contradicted' | 'unverified';

export interface ClaimCheck {
  verdict: Verdict;
  /** One short line, e.g. "funding is +0.010%". */
  detail: string;
  source?: string;
}

export interface FactProvider {
  check(claim: Extract<Detection, { kind: 'claim' }>): Promise<ClaimCheck>;
}

export interface NotesProvider {
  /** Return at most one short line of the user's own notes about a symbol/topic. */
  lookup(query: string): Promise<string | null>;
}

/** A cross-exchange desk: turns your own carry/hedge words into a card (decision or info). */
export interface DeskProvider {
  card(d: Extract<Detection, { kind: 'desk' }>, nowMs: number): Promise<Card | null>;
}

export interface ContextProviders {
  market?: MarketProvider;
  positions?: PositionProvider;
  facts?: FactProvider;
  notes?: NotesProvider;
  desk?: DeskProvider;
}

/* ------------------------------------------------------------------ */
/* Cards: what reaches the lens.                                      */
/* ------------------------------------------------------------------ */

export type Gesture = 'click' | 'double_click' | 'up' | 'down' | 'long_press';

export type Intent =
  | { type: 'reduce'; symbol: string; fraction: number }
  | { type: 'open'; symbol: string; side: Side; stop?: number; notionalUsd?: number }
  | { type: 'note'; text: string }
  | { type: 'dismiss' }
  /** Host-defined actions (send a Telegram reply, start a session, ...). */
  | { type: 'custom'; name: string; payload?: Record<string, unknown> };

/** Intents that change something in the outside world need the strict confirm checks. */
/**
 * SAFE-04, the host's pre-trade rules (symbol list, size cap, daily loss limit).
 * Asked for every decision before it is shown: the verdict is a line on the
 * card ("within rules" / "BLOCKED: <reason>"), and a blocked choice has no tap.
 */
export type RuleVerdict = { ok: true } | { ok: false; reason: string };
export type RuleRequest = { type: 'open'; symbol: string; notionalUsd: number } | { type: 'reduce'; symbol: string; fraction: number };
export interface TradeRules {
  check(req: RuleRequest): Promise<RuleVerdict> | RuleVerdict;
}

export function isExecuting(intent: Intent): boolean {
  return intent.type === 'reduce' || intent.type === 'open' || (intent.type === 'custom' && intent.payload?.['executes'] === true);
}

export interface CardAction {
  gesture: Gesture;
  label: string;
  intent: Intent;
}

export type CardKind =
  | 'context'
  | 'claim'
  | 'call'
  | 'manage'
  | 'question'
  | 'status'
  | 'brief'
  | 'result'
  | 'message'
  | 'view'
  | 'recap';

/**
 * How loudly a card speaks on a monochrome display:
 *  ambient   - peripheral context, dimmed;
 *  attention - worth a glance now (a contradicted claim, a question about you);
 *  decision  - waits for your tap; framed and bright.
 */
export type Tone = 'ambient' | 'attention' | 'decision';

/** One swipe-selectable version of a decision card (e.g. trim 25/50/75%). */
export interface CardVariant {
  title: string;
  lines: string[];
  actions: CardAction[];
}

export interface Card {
  id: string;
  /** Bumped whenever the visible content of the same card changes (swipe-adjust). */
  rev: number;
  kind: CardKind;
  tone: Tone;
  /** Higher wins. 0-100. */
  priority: number;
  /** Key used for cooldown de-duplication, e.g. "ctx:SOL". */
  entityKey: string;
  /** Coin this card is about, if any. A shown card suppresses queued context for the same coin. */
  symbol?: string;
  title: string;
  lines: string[];
  actions: CardAction[];
  createdAtMs: number;
  /** Cards that need a decision stay until acted on, dismissed or expired. */
  sticky?: boolean;
  /** Decision cards withdraw themselves at this engine time (nothing is executed). */
  expiresAtMs?: number;
  /** Swipe-adjustable variants; `variant` is the one on screen. */
  variants?: CardVariant[];
  variant?: number;
}
