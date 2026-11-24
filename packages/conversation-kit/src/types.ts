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
  /** Milliseconds since session start. */
  tMs: number;
}

/** A transcript segment produced by a speech-to-text engine. */
export interface TranscriptSegment {
  id: string;
  text: string;
  isFinal: boolean;
  speaker: SpeakerRole;
  /** Milliseconds since session start. */
  startMs: number;
  endMs: number;
}

export type Side = 'long' | 'short';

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
      op: 'trim' | 'close';
      fraction: number;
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
      speaker: SpeakerRole;
      text: string;
    }
  | { kind: 'position_question'; symbol?: string; speaker: SpeakerRole; text: string }
  | { kind: 'followup'; text: string; due?: string; speaker: SpeakerRole };

export type ClaimTopic = 'price' | 'change' | 'funding' | 'unlock' | 'tvl' | 'listing';

/* ------------------------------------------------------------------ */
/* Context providers: the live context Conversate's Prep Notes lack.  */
/* ------------------------------------------------------------------ */

export interface Quote {
  symbol: string;
  price: number;
  change24hPct?: number;
  /** Funding rate per interval, in percent (e.g. 0.01 = 0.01%). */
  fundingPct?: number;
}

export interface Position {
  symbol: string;
  side: Side;
  /** Absolute contract quantity. */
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

export interface ContextProviders {
  market?: MarketProvider;
  positions?: PositionProvider;
  facts?: FactProvider;
  notes?: NotesProvider;
}

/* ------------------------------------------------------------------ */
/* Cards: what reaches the lens.                                      */
/* ------------------------------------------------------------------ */

export type Gesture = 'click' | 'double_click' | 'up' | 'down' | 'long_press';

export type Intent =
  | { type: 'reduce'; symbol: string; fraction: number }
  | { type: 'open'; symbol: string; side: Side; stop?: number }
  | { type: 'log_call'; symbol: string; side: Side; price?: number; stop?: number }
  | { type: 'note'; text: string }
  | { type: 'dismiss' };

export interface CardAction {
  gesture: Gesture;
  label: string;
  intent: Intent;
}

export type CardKind = 'context' | 'claim' | 'call' | 'manage' | 'question' | 'status' | 'brief';

export interface Card {
  id: string;
  kind: CardKind;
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
  /** Cards that need a decision stay until acted on or dismissed. */
  sticky?: boolean;
}
