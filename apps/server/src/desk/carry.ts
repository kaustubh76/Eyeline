/**
 * The carry engine: pure functions, no I/O.
 *
 * Funding is compared per hour (rate / interval), because venues pay on
 * different clocks: Hyperliquid every hour, Binance/Bybit/OKX every 4 or 8
 * hours depending on the coin, Deribit continuously. Comparing raw rates
 * across 1h and 8h venues is the classic cross-exchange bot bug.
 */
import { DEFAULT_TAKER, VENUE_LABEL, type FundingPrint, type Level, type PerpTicker, type VenueId } from './types.js';

export interface CarryParams {
  /** Notional per leg, USD. */
  sizeUsd: number;
  /** Planned holding period, hours (net APR is computed over it). */
  holdH: number;
  fees: Record<VenueId, number>;
  /** Venues a leg may be placed on (has a book, and paper or testnet execution). */
  tradable: (v: VenueId) => boolean;
  /** Ignore pairs whose venues disagree on price by more than this (not the same coin). */
  maxPriceGapPct: number;
  /** Skip thin markets. */
  minOiUsd: number;
}

export const DEFAULT_PARAMS: CarryParams = {
  sizeUsd: 500,
  holdH: 168,
  fees: DEFAULT_TAKER,
  tradable: () => true,
  maxPriceGapPct: 2,
  minOiUsd: 5_000_000,
};

/** Thresholds for showing a carry card (the lens stays quiet below them). */
export const CARD_RULES = {
  minNetAprPct: 15,
  /** Round-trip cost earned back within this many hours (< half the 7-day hold). */
  maxBreakevenH: 72,
};

export const hourly = (t: Pick<PerpTicker, 'rate' | 'intervalH'>) => t.rate / t.intervalH;
export const aprPct = (perHour: number) => perHour * 8760 * 100;
/** Per-8-hour percent, the unit traders quote (comparable across 1h/4h/8h venues). */
export const per8hPct = (perHour: number) => perHour * 8 * 100;

export interface CarryLeg {
  venue: VenueId;
  side: 'short' | 'long';
  market: string;
  rate: number;
  intervalH: number;
  hourly: number;
  nextAt?: number;
  continuous?: boolean;
  mark?: number;
  /** Expected average fill (book walk) or top of book. */
  px: number;
  source: string;
  at: number;
}

export interface Carry {
  symbol: string;
  short: CarryLeg;
  long: CarryLeg;
  sizeUsd: number;
  /** Coins per leg at `sizeUsd`. */
  qty: number;
  /** Funding spread, annualized, before costs. */
  grossAprPct: number;
  /** Taker fees, open + close, both legs, % of one leg's notional. */
  feesPct: number;
  /** Spread/slippage paid in and out, both legs, %. */
  slippagePct: number;
  /** Mid-price gap short minus long, %; a negative gap counts as a cost. */
  basisPct: number;
  netAprPct: number;
  breakevenH: number;
  holdH: number;
  /** Oldest input this is computed from, ms. */
  asOf: number;
  /** Computed from full order books (true) or top of book (false). */
  fromBooks: boolean;
}

/** Average fill price for `qty` coins against `levels` (best first). */
export function walk(levels: Level[], qty: number): { avgPx: number; filled: number } | null {
  let left = qty;
  let cost = 0;
  for (const [px, sz] of levels) {
    const take = Math.min(left, sz);
    cost += take * px;
    left -= take;
    if (left <= 1e-12) break;
  }
  const filled = qty - Math.max(0, left);
  return filled > 0 ? { avgPx: cost / filled, filled } : null;
}

const mid = (t: PerpTicker) => (t.bid !== undefined && t.ask !== undefined ? (t.bid + t.ask) / 2 : t.mark);

function priced(t: PerpTicker): boolean {
  return t.bid !== undefined && t.ask !== undefined && t.bid > 0 && t.ask > 0 && t.ask >= t.bid;
}

/** Core arithmetic shared by top-of-book and book-walk quotes. */
export function evaluate(
  symbol: string,
  s: PerpTicker,
  l: PerpTicker,
  fill: { shortPx: number; longPx: number; shortMid: number; longMid: number },
  p: Pick<CarryParams, 'sizeUsd' | 'holdH' | 'fees'>,
  fromBooks = false,
): Carry {
  const g = hourly(s) - hourly(l);
  const refMid = (fill.shortMid + fill.longMid) / 2;
  const feesPct = 2 * (p.fees[s.venue] + p.fees[l.venue]) * 100;
  // Paid on the way in, and again on the way out (same spread assumed).
  const slipIn = (fill.shortMid - fill.shortPx) / fill.shortMid + (fill.longPx - fill.longMid) / fill.longMid;
  const slippagePct = 2 * Math.max(0, slipIn) * 100;
  const basisPct = ((fill.shortMid - fill.longMid) / refMid) * 100;
  const costPct = feesPct + slippagePct + Math.max(0, -basisPct);
  const incomePct = g * p.holdH * 100;
  const netPct = incomePct - costPct;
  const leg = (t: PerpTicker, side: 'short' | 'long', px: number): CarryLeg => ({
    venue: t.venue,
    side,
    market: t.market,
    rate: t.rate,
    intervalH: t.intervalH,
    hourly: hourly(t),
    nextAt: t.nextAt,
    continuous: t.continuous,
    mark: t.mark,
    px,
    source: t.source,
    at: t.at,
  });
  return {
    symbol,
    short: leg(s, 'short', fill.shortPx),
    long: leg(l, 'long', fill.longPx),
    sizeUsd: p.sizeUsd,
    qty: p.sizeUsd / refMid,
    grossAprPct: aprPct(g),
    feesPct,
    slippagePct,
    basisPct,
    netAprPct: (netPct / p.holdH) * 8760,
    breakevenH: g > 0 ? costPct / (g * 100) : Infinity,
    holdH: p.holdH,
    asOf: Math.min(s.at, l.at),
    fromBooks,
  };
}

/**
 * Best perp-perp carry for one coin from top of book: short where funding per
 * hour is highest, long where it is lowest, among tradable venues with prices.
 */
export function bestCarry(symbol: string, tickers: PerpTicker[], p: CarryParams = DEFAULT_PARAMS): Carry | null {
  const legs = tickers.filter((t) => priced(t) && p.tradable(t.venue) && (t.oiUsd === undefined || t.oiUsd >= p.minOiUsd));
  if (legs.length < 2) return null;
  const sorted = [...legs].sort((a, b) => hourly(b) - hourly(a));
  const s = sorted[0]!;
  const l = sorted[sorted.length - 1]!;
  if (s.venue === l.venue || hourly(s) <= hourly(l)) return null;
  const ms = mid(s)!;
  const ml = mid(l)!;
  if ((Math.abs(ms - ml) / ((ms + ml) / 2)) * 100 > p.maxPriceGapPct) return null;
  return evaluate(symbol, s, l, { shortPx: s.bid!, longPx: l.ask!, shortMid: ms, longMid: ml }, p);
}

/** Every coin's best carry, best net APR first. */
export function scan(bySymbol: Map<string, PerpTicker[]>, p: CarryParams = DEFAULT_PARAMS): Carry[] {
  const out: Carry[] = [];
  for (const [symbol, tickers] of bySymbol) {
    const c = bestCarry(symbol, tickers, p);
    if (c) out.push(c);
  }
  return out.sort((a, b) => b.netAprPct - a.netAprPct);
}

/** Re-price a carry against full order books at its size (slippage included). */
export function withBooks(
  c: Carry,
  s: PerpTicker,
  l: PerpTicker,
  books: { short: { bids: Level[]; asks: Level[] }; long: { bids: Level[]; asks: Level[] } },
  p: Pick<CarryParams, 'sizeUsd' | 'holdH' | 'fees'>,
): Carry | null {
  const sMid = books.short.bids[0] && books.short.asks[0] ? (books.short.bids[0][0] + books.short.asks[0][0]) / 2 : undefined;
  const lMid = books.long.bids[0] && books.long.asks[0] ? (books.long.bids[0][0] + books.long.asks[0][0]) / 2 : undefined;
  if (!sMid || !lMid) return null;
  const qty = p.sizeUsd / ((sMid + lMid) / 2);
  const sell = walk(books.short.bids, qty);
  const buy = walk(books.long.asks, qty);
  if (!sell || !buy || sell.filled < qty * 0.999 || buy.filled < qty * 0.999) return null;
  return evaluate(c.symbol, s, l, { shortPx: sell.avgPx, longPx: buy.avgPx, shortMid: sMid, longMid: lMid }, p, true);
}

/**
 * Funding spread actually paid over the last `windowH` hours, annualized:
 * the sum of settled rates on the short venue minus the long venue. Guards
 * against opening on a one-off spike at a funding rollover.
 */
export function realizedAprPct(shortPrints: FundingPrint[], longPrints: FundingPrint[], windowH: number): number {
  const sum = (x: FundingPrint[]) => x.reduce((a, p) => a + p.rate, 0);
  return aprPct((sum(shortPrints) - sum(longPrints)) / windowH);
}

/** Should this carry reach the lens? */
export function cardWorthy(c: Carry, rules = CARD_RULES): boolean {
  return c.netAprPct >= rules.minNetAprPct && c.breakevenH <= rules.maxBreakevenH;
}

export interface HedgeVenue {
  venue: VenueId;
  label: string;
  /** Funding earned by holding `side` here, per hour (negative = you pay). */
  earnHourly: number;
  earnAprPct: number;
  takerPct: number;
  /** Earned over the hold minus the round-trip fee, % of notional. */
  scorePct: number;
}

/**
 * Where to put a single hedge leg (e.g. "hedge half my SOL" = short): venues
 * ranked by funding earned on that side over the hold, minus round-trip fees.
 */
export function rankHedgeVenues(tickers: PerpTicker[], side: 'short' | 'long', p: Pick<CarryParams, 'holdH' | 'fees' | 'tradable'> = DEFAULT_PARAMS): HedgeVenue[] {
  return tickers
    .filter((t) => priced(t) && p.tradable(t.venue))
    .map((t) => {
      const earn = (side === 'short' ? 1 : -1) * hourly(t);
      const takerPct = p.fees[t.venue] * 100;
      return { venue: t.venue, label: VENUE_LABEL[t.venue], earnHourly: earn, earnAprPct: aprPct(earn), takerPct, scorePct: earn * p.holdH * 100 - 2 * takerPct };
    })
    .sort((a, b) => b.scorePct - a.scorePct);
}

/** Signed percent with fixed decimals: +0.010%. */
export function signedPct(v: number, digits = 3): string {
  const r = Number(v.toFixed(digits));
  return `${r > 0 ? '+' : r < 0 ? '-' : ''}${Math.abs(r).toFixed(digits)}%`;
}
