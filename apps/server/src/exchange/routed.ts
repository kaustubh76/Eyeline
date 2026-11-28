/**
 * One exchange for the lens, two venues behind it: the coins the Coinbase
 * trading wallet trades (ETH) go to it as real Base Sepolia swaps; every other
 * coin goes to the venue pickExchange chose (HL paper, ...). Each fill keeps
 * the label of the venue that made it, and the lens shows each coin's own
 * venue and size before the tap.
 */
import type { Position, Side } from '@eyeline/conversation-kit';
import type { Exchange, Fill, OrderOptions, SelfCheck, VenueTerms } from './types.js';

/** What the router needs from the trading wallet. */
export interface RoutedWallet extends Exchange {
  trades(symbol: string): boolean;
  readonly maxNotionalUsd: number;
}

export class RoutedExchange implements Exchange {
  readonly demo = false;

  constructor(
    readonly wallet: RoutedWallet,
    readonly rest: Exchange,
  ) {}

  get venue(): string {
    return `${this.wallet.venue} + ${this.rest.venue}`;
  }

  get label(): string {
    return `${this.wallet.label} + ${this.rest.label}`;
  }

  get paper(): boolean | undefined {
    return this.rest.paper;
  }

  private pick(symbol: string): Exchange {
    return this.wallet.trades(symbol) ? this.wallet : this.rest;
  }

  termsFor(symbol: string): VenueTerms {
    if (this.wallet.trades(symbol)) return { label: this.wallet.label, venue: this.wallet.venue, maxNotionalUsd: this.wallet.maxNotionalUsd, how: 'swap' };
    return this.rest.termsFor?.(symbol) ?? { label: this.rest.label, venue: this.rest.venue };
  }

  async selfCheck(): Promise<SelfCheck> {
    // Read-only, as every self-check (the doctor runs it): no position reads, which may settle a paper stop.
    const [a, b] = await Promise.all([this.wallet.selfCheck(), this.rest.selfCheck()]);
    return { ok: a.ok && b.ok, lines: [...a.lines, ...b.lines], todo: [a.todo, b.todo].filter(Boolean).join('; ') || undefined };
  }

  /** The wallet's coins from the wallet, everything else from the other venue. */
  async getPositions(): Promise<Position[]> {
    const [mine, other] = await Promise.all([this.wallet.getPositions(), this.rest.getPositions()]);
    return [...mine, ...other.filter((p) => !this.wallet.trades(p.symbol))];
  }

  getPosition(symbol: string): Promise<Position | null> {
    return this.pick(symbol).getPosition(symbol);
  }

  async open(symbol: string, side: Side, notionalUsd: number, stop?: number, o?: OrderOptions): Promise<Fill> {
    const v = this.pick(symbol);
    const fill = await v.open(symbol, side, notionalUsd, stop, o);
    return { ...fill, label: fill.label ?? v.label };
  }

  async reduce(symbol: string, fraction: number, o?: OrderOptions): Promise<Fill> {
    const v = this.pick(symbol);
    const fill = await v.reduce(symbol, fraction, o);
    return { ...fill, label: fill.label ?? v.label };
  }
}
