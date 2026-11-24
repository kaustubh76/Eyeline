import type { MarketProvider, Position, PositionProvider, Side } from '@eyeline/conversation-kit';

export interface Fill {
  ok: boolean;
  symbol: string;
  side: 'BUY' | 'SELL';
  qty: number;
  avgPrice?: number;
  orderId?: string | number;
  venue: string;
  error?: string;
}

/** Everything EYELINE needs from an exchange: quotes, the book, and safe actions. */
export interface Exchange extends MarketProvider, PositionProvider {
  readonly venue: string;
  /** Reduce-only market order closing `fraction` of the position. */
  reduce(symbol: string, fraction: number): Promise<Fill>;
  /** Open a small position (capped notional) with an optional protective stop. */
  open(symbol: string, side: Side, notionalUsd: number, stop?: number): Promise<Fill>;
}

export type { Position };
