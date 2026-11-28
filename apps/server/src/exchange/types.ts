import type { Position, PositionProvider, Side } from '@eyeline/conversation-kit';

export interface StopResult {
  requested: number;
  placed: boolean;
  id?: string | number;
  error?: string;
  /** Shown next to "stop X set", e.g. "EYELINE watches it" when the venue has no stop orders. */
  note?: string;
}

export interface Fill {
  ok: boolean;
  symbol: string;
  side: 'BUY' | 'SELL';
  qty: number;
  avgPrice?: number;
  orderId?: string | number;
  clientOrderId?: string;
  venue: string;
  /** Short label of the venue that filled it (a routed exchange has several). */
  label?: string;
  /** The onchain transaction behind the fill, when there is one. */
  tx?: { hash: string; url: string };
  error?: string;
  /** Protective stop that came with an open: placed or not, never silent. */
  stop?: StopResult;
  notionalUsd?: number;
  leverage?: number;
}

export interface OrderOptions {
  /** Idempotency key: derived from the card id, so one card can never fill twice. */
  clientOrderId?: string;
}

export interface SelfCheck {
  ok: boolean;
  lines: string[];
  /** Usable, but something must happen before an order can fill (e.g. no test funds yet). */
  todo?: string;
}

export interface VenueTerms {
  label: string;
  venue: string;
  /** A tighter cap than the global one, e.g. a testnet wallet's few dollars. */
  maxNotionalUsd?: number;
  /** How the order goes out, for the SENDING card (default "market" / "reduce-only"). */
  how?: string;
}

/** Everything EYELINE needs from a venue: the book, and safe actions on it. */
export interface Exchange extends PositionProvider {
  /** Long name for recaps, e.g. "Binance Futures testnet". */
  readonly venue: string;
  /** Short label for the lens, e.g. "testnet". */
  readonly label: string;
  /** True for the in-memory demo book. */
  readonly demo: boolean;
  /** True when fills are simulated against a live order book: nothing reaches an exchange. */
  readonly paper?: boolean;
  selfCheck(): Promise<SelfCheck>;
  /** Where a symbol trades, when that depends on the symbol (a routed exchange): its lens label and size cap. */
  termsFor?(symbol: string): VenueTerms;
  /** Reduce-only market order closing `fraction` of the position. */
  reduce(symbol: string, fraction: number, o?: OrderOptions): Promise<Fill>;
  /** Open a small position (capped notional) with an optional protective stop. */
  open(symbol: string, side: Side, notionalUsd: number, stop?: number, o?: OrderOptions): Promise<Fill>;
}

export type { Position };
