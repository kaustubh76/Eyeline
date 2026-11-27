/** Real testnet accounts as desk legs (everything else trades on a paper twin). */
import type { HyperliquidTestnet } from '../exchange/hyperliquid.js';
import type { LegFill, LegPosition, LegVenue, LotRule, OrderSide } from './types.js';

/** The Hyperliquid testnet API wallet as one leg of a pair. */
export class HyperliquidLeg implements LegVenue {
  readonly id = 'hyperliquid' as const;
  readonly mode = 'testnet' as const;
  readonly label = 'HL testnet';
  private fills = new Map<string, LegFill>();

  constructor(private readonly hl: HyperliquidTestnet) {}

  async lot(symbol: string): Promise<LotRule | null> {
    const meta = await this.hl.info<{ universe: { name: string; szDecimals: number }[] }>({ type: 'meta' }).catch(() => null);
    const u = meta?.universe.find((x) => x.name === symbol);
    if (!u) return null;
    const step = 10 ** -u.szDecimals;
    return { step, min: step, minNotionalUsd: 10 };
  }

  async market(symbol: string, side: OrderSide, qty: number, o: { reduceOnly?: boolean; clientId?: string } = {}): Promise<LegFill> {
    const seen = o.clientId ? this.fills.get(o.clientId) : undefined;
    if (seen) return seen;
    const r = await this.hl.marketQty(symbol, side === 'buy', qty, { reduceOnly: o.reduceOnly, clientOrderId: o.clientId });
    const fill: LegFill = { ok: r.ok, venue: 'hyperliquid', symbol, side, qty: r.qty, avgPx: r.avgPx, feeUsd: r.avgPx ? r.avgPx * r.qty * 0.00045 : undefined, orderId: r.oid !== undefined ? String(r.oid) : undefined, clientId: o.clientId, mode: 'testnet', error: r.error };
    if (o.clientId && fill.ok) this.fills.set(o.clientId, fill);
    return fill;
  }

  async position(symbol: string): Promise<LegPosition | null> {
    const p = await this.hl.getPosition(symbol);
    if (!p) return null;
    return { qty: p.side === 'short' ? -p.size : p.size, entry: p.entry, mark: p.mark, liqPx: p.liqPrice, leverage: p.leverage, upnlUsd: p.unrealizedPnl };
  }
}
