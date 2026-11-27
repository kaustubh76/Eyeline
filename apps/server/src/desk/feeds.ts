import { FundingBoard, type BoardOptions } from './board.js';
import type { VenueFeed, VenueId } from './types.js';
import { BinanceFeed } from './venues/binance.js';
import { BybitFeed } from './venues/bybit.js';
import { DeribitFeed } from './venues/deribit.js';
import { HlPublic, HyperliquidFeed } from './venues/hyperliquid.js';
import { OkxFeed } from './venues/okx.js';

/** The five venues EYELINE Desk watches, all public mainnet data, no keys. */
export function buildFeeds(o: { venues?: VenueId[]; fetchImpl?: typeof fetch } = {}): VenueFeed[] {
  const hl = new HlPublic({ fetchImpl: o.fetchImpl });
  const all: VenueFeed[] = [
    new BinanceFeed({ hl, fetchImpl: o.fetchImpl }),
    new BybitFeed({ fetchImpl: o.fetchImpl }),
    new OkxFeed({ fetchImpl: o.fetchImpl }),
    new HyperliquidFeed(hl),
    new DeribitFeed({ fetchImpl: o.fetchImpl }),
  ];
  return o.venues ? all.filter((f) => o.venues!.includes(f.id)) : all;
}

export function buildBoard(o: BoardOptions & { venues?: VenueId[]; fetchImpl?: typeof fetch } = {}): FundingBoard {
  return new FundingBoard(buildFeeds(o), o);
}
