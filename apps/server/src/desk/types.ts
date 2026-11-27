/**
 * EYELINE Desk: cross-exchange funding carry.
 *
 * Every number here is per coin (a "1000PEPE" market is divided back to one
 * PEPE) and every rate is a decimal fraction of notional (0.0001 = 0.01%).
 */

export type VenueId = 'binance' | 'bybit' | 'okx' | 'hyperliquid' | 'deribit';

export const VENUES: VenueId[] = ['binance', 'bybit', 'okx', 'hyperliquid', 'deribit'];

/** Short names for the lens (530 px is tight). */
export const VENUE_LABEL: Record<VenueId, string> = {
  binance: 'Binance',
  bybit: 'Bybit',
  okx: 'OKX',
  hyperliquid: 'HL',
  deribit: 'Deribit',
};

/**
 * Default taker fees (base tier). Deribit is read from its instruments at
 * runtime (USDC linear perps: 0.035% on 2026-11-26).
 */
export const DEFAULT_TAKER: Record<VenueId, number> = {
  binance: 0.0005,
  bybit: 0.00055,
  okx: 0.0005,
  hyperliquid: 0.00045,
  deribit: 0.00035,
};

/** One perpetual market on one venue, right now. */
export interface PerpTicker {
  venue: VenueId;
  /** Coin, e.g. "SOL" or "PEPE". */
  symbol: string;
  /** The venue's own market id, e.g. "1000PEPEUSDT", "kPEPE", "SOL_USDC-PERPETUAL". */
  market: string;
  /** Coins per market unit: 1000 for "1000PEPE" markets. Prices below are already per coin. */
  mult: number;
  mark?: number;
  bid?: number;
  ask?: number;
  /** Funding per interval, decimal. Positive: longs pay shorts. */
  rate: number;
  /** Hours per funding interval (1 on Hyperliquid, 4 or 8 on CEXs, 8-hour equivalent on Deribit). */
  intervalH: number;
  /** Next settlement, ms. */
  nextAt?: number;
  /** Funding accrues continuously (Deribit) rather than at discrete settlements. */
  continuous?: boolean;
  oiUsd?: number;
  vol24hUsd?: number;
  /** When this venue answered, ms. */
  at: number;
  /** Where the funding number came from, e.g. "Bybit" or "Binance via Hyperliquid". */
  source: string;
}

/** Price levels, per coin: [price, quantity in coins]. Best first. */
export type Level = [number, number];

export interface Book {
  venue: VenueId;
  symbol: string;
  bids: Level[];
  asks: Level[];
  at: number;
}

/** Smallest order increment and minimum, in coins. */
export interface LotRule {
  step: number;
  min: number;
  minNotionalUsd?: number;
  /** Taker fee from the venue itself, when it publishes one. */
  taker?: number;
}

/** A settled funding print: decimal rate paid at `at` for one interval (or one hour on Deribit). */
export interface FundingPrint {
  at: number;
  rate: number;
}

/** Public market data for one venue. Throws when the venue is unreachable. */
export interface VenueFeed {
  readonly id: VenueId;
  tickers(): Promise<PerpTicker[]>;
  /** Order book (per coin); throws when the venue has no reachable book. */
  book(symbol: string): Promise<Book>;
  lot(symbol: string): Promise<LotRule | null>;
  /** Settled funding prints in (fromMs, toMs]. */
  fundingHistory(symbol: string, fromMs: number, toMs: number): Promise<FundingPrint[]>;
  /**
   * The first time in [fromMs, toMs] the venue's MARK price (what liquidations
   * run on) reached `px` going `dir`, from its mark-price candles; null if it
   * didn't. Venues without that history leave it out, and the desk falls back
   * to the marks it sampled.
   */
  markCross?(symbol: string, px: number, dir: 'below' | 'above', fromMs: number, toMs: number): Promise<number | null>;
}

/* ------------------------------ execution ------------------------------ */

export type LegSide = 'long' | 'short';
export type OrderSide = 'buy' | 'sell';

export interface LegFill {
  ok: boolean;
  venue: VenueId;
  symbol: string;
  side: OrderSide;
  /** Filled quantity in coins. */
  qty: number;
  avgPx?: number;
  feeUsd?: number;
  orderId?: string;
  clientId?: string;
  mode: 'paper' | 'testnet';
  error?: string;
}

export interface LegPosition {
  /** Signed coins: positive long, negative short. */
  qty: number;
  entry: number;
  mark?: number;
  liqPx?: number;
  leverage?: number;
  upnlUsd?: number;
}

/** Where one leg of a pair actually trades: a testnet account or its paper twin. */
export interface LegVenue {
  readonly id: VenueId;
  readonly mode: 'paper' | 'testnet';
  /** Lens label, e.g. "Bybit paper" or "HL testnet". */
  readonly label: string;
  lot(symbol: string): Promise<LotRule | null>;
  market(symbol: string, side: OrderSide, qty: number, o: { reduceOnly?: boolean; clientId?: string }): Promise<LegFill>;
  position(symbol: string): Promise<LegPosition | null>;
}
