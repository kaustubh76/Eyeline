import { encode } from '@msgpack/msgpack';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ASSETS, venueSymbol, type Position, type Side } from '@eyeline/conversation-kit';
import { fetchJson } from '../http.js';
import type { Exchange, Fill, OrderOptions, SelfCheck, StopResult } from './types.js';

/** The only Hyperliquid API EYELINE signs for. Mainnet is not on the list. */
export const HL_TESTNET_API = 'https://api.hyperliquid-testnet.xyz';
export const HL_TESTNET_HOSTS = ['api.hyperliquid-testnet.xyz'];
export const HL_TESTNET_APP = 'https://app.hyperliquid-testnet.xyz';
/**
 * The phantom agent's `source` names the chain inside the signature: 'a' is
 * mainnet, 'b' testnet. EYELINE only ever signs 'b', so even a request that
 * somehow reached the mainnet API would carry a signature mainnet rejects.
 */
const TESTNET_SOURCE = 'b';
/** Hyperliquid rejects orders worth less than $10. */
const MIN_ORDER_USD = 10;

export function assertHyperliquidTestnet(base: string): void {
  const u = new URL(base);
  if (u.protocol !== 'https:' || !HL_TESTNET_HOSTS.includes(u.host)) {
    throw new Error(`Refusing to sign for ${base}: EYELINE only signs Hyperliquid actions for the testnet.`);
  }
}

/* ------------------------------ signing ------------------------------ */
// A byte-for-byte port of the official Python SDK (hyperliquid/utils/signing.py):
// action_hash -> construct_phantom_agent -> l1_payload -> EIP-712 -> secp256k1.
// test/hyperliquid.test.ts checks it against that SDK's own test vectors.

const utf8 = new TextEncoder();
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
function fromHex(h: string): Uint8Array {
  const s = h.startsWith('0x') ? h.slice(2) : h;
  if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw new Error('not a hex string');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
const word = (n: bigint) => fromHex(n.toString(16).padStart(64, '0'));
const keccakText = (s: string) => keccak_256(utf8.encode(s));

function secretKey(key: string): Uint8Array {
  let b: Uint8Array;
  try {
    b = fromHex(key.trim());
  } catch {
    b = new Uint8Array();
  }
  if (b.length !== 32) throw new Error('the Hyperliquid key must be 32 bytes of hex (0x + 64 characters)');
  return b;
}

/** Ethereum address of a private key, lower case. */
export function addressOf(privateKey: string): string {
  const pub = secp256k1.getPublicKey(secretKey(privateKey), false);
  return `0x${toHex(keccak_256(pub.subarray(1)).subarray(12))}`;
}

/** keccak(msgpack(action) | nonce as u64 big-endian | 0x00 for "no vault"). */
export function actionHash(action: unknown, nonce: number): Uint8Array {
  const n = new Uint8Array(8);
  new DataView(n.buffer).setBigUint64(0, BigInt(nonce));
  return keccak_256(concat(encode(action), n, new Uint8Array([0])));
}

const DOMAIN_SEPARATOR = keccak_256(
  concat(keccakText('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'), keccakText('Exchange'), keccakText('1'), word(1337n), new Uint8Array(32)),
);
const AGENT_TYPEHASH = keccakText('Agent(string source,bytes32 connectionId)');

/** EIP-712 digest of the phantom agent { source, connectionId }. */
export function agentDigest(connectionId: Uint8Array, source: 'a' | 'b'): Uint8Array {
  const struct = keccak_256(concat(AGENT_TYPEHASH, keccakText(source), connectionId));
  return keccak_256(concat(new Uint8Array([0x19, 0x01]), DOMAIN_SEPARATOR, struct));
}

export interface HlSignature {
  r: string;
  s: string;
  v: number;
}

/** Sign an L1 action. `source` stays 'b' (testnet); tests pass 'a' only to check a mainnet vector. */
export function signL1Action(privateKey: string, action: unknown, nonce: number, source: 'a' | 'b' = TESTNET_SOURCE): HlSignature {
  const digest = agentDigest(actionHash(action, nonce), source);
  // noble's "recovered" layout is recovery byte | r | s (Ethereum puts v last).
  const sig = secp256k1.sign(digest, secretKey(privateKey), { prehash: false, format: 'recovered' });
  return { r: `0x${toHex(sig.subarray(1, 33))}`, s: `0x${toHex(sig.subarray(33, 65))}`, v: 27 + sig[0]! };
}

/** The SDK's float_to_wire: at most 8 decimals, no trailing zeros, never "-0". */
export function toWire(x: number): string {
  const rounded = x.toFixed(8);
  if (Math.abs(Number(rounded) - x) >= 1e-12) throw new Error(`${x} does not fit 8 decimals`);
  const s = rounded.includes('.') ? rounded.replace(/0+$/, '').replace(/\.$/, '') : rounded;
  return s === '-0' ? '0' : s;
}

/** A valid perp price: 5 significant figures and at most 6 - szDecimals decimals (as the SDK rounds it). */
export function hlPrice(px: number, szDecimals: number): string {
  const decimals = Math.max(0, 6 - szDecimals);
  const f = 10 ** decimals;
  return toWire(Math.round(Number(px.toPrecision(5)) * f) / f);
}

const roundDown = (x: number, decimals: number) => Math.floor(x * 10 ** decimals + 1e-9) / 10 ** decimals;
const roundUp = (x: number, decimals: number) => Math.ceil(x * 10 ** decimals - 1e-9) / 10 ** decimals;

/** Hyperliquid client order id: 16 bytes of hex, derived from the card, so a card can never fill twice. */
export function hlCloid(clientOrderId: string): string {
  return `0x${toHex(keccak_256(utf8.encode(clientOrderId)).subarray(0, 16))}`;
}

/** "kPEPE" -> "PEPE"; "SOL" -> "SOL". */
export function fromHlCoin(coin: string): string {
  for (const a of ASSETS) if (a.venues?.hyperliquid?.id === coin) return a.symbol;
  return coin;
}

/* ------------------------------ venue ------------------------------ */

interface AssetInfo {
  index: number;
  coin: string;
  szDecimals: number;
  maxLeverage: number;
  mark: number;
  /** Venue units per coin (kPEPE quotes 1,000 PEPE). */
  mult: number;
}

interface HlPosition {
  coin: string;
  szi: string;
  entryPx?: string;
  unrealizedPnl?: string;
  returnOnEquity?: string;
  liquidationPx?: string | null;
  leverage?: { type: string; value: number };
}

interface HlState {
  marginSummary?: { accountValue?: string };
  withdrawable?: string;
  assetPositions?: { position: HlPosition }[];
}

type OrderStatus = { filled?: { totalSz: string; avgPx: string; oid: number }; resting?: { oid: number }; error?: string } | string;

interface OpenOrder {
  coin: string;
  oid: number;
  isTrigger?: boolean;
  reduceOnly?: boolean;
  triggerPx?: string;
  orderType?: string;
}

export class HyperliquidError extends Error {}

export interface HyperliquidOptions {
  /** API wallet ("agent") private key approved for the account; or the account's own key. */
  privateKey: string;
  /** The account that holds the positions. Default: looked up from the key (an API wallet knows its owner). */
  account?: string;
  base?: string;
  maxNotionalUsd: number;
  leverage?: number;
  /** Limit offset for market (IOC) orders and triggered stops. 5%, like the official SDK. */
  slippage?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Hyperliquid perps on the TESTNET, traded through an API wallet: it can
 * place and cancel orders for its account but cannot withdraw or transfer.
 * Positions and orders only; facts come from real venues elsewhere.
 */
export class HyperliquidTestnet implements Exchange {
  readonly venue = 'Hyperliquid testnet';
  readonly label = 'testnet';
  readonly demo = false;
  /** Address of the signing key. */
  readonly signer: string;
  private readonly base: string;
  private readonly f: typeof fetch;
  private readonly now: () => number;
  private account: string | undefined;
  private lastNonce = 0;
  private meta: { at: number; byCoin: Map<string, AssetInfo> } | null = null;
  private leverageOf = new Map<number, number>();

  constructor(private readonly o: HyperliquidOptions) {
    this.base = o.base ?? HL_TESTNET_API;
    assertHyperliquidTestnet(this.base);
    this.signer = addressOf(o.privateKey);
    this.account = o.account?.trim().toLowerCase();
    if (this.account && !/^0x[0-9a-f]{40}$/.test(this.account)) throw new Error('HYPERLIQUID_TESTNET_ACCOUNT must be a 0x address');
    this.f = o.fetchImpl ?? fetch;
    this.now = o.now ?? Date.now;
  }

  /* ------------------------------ plumbing ------------------------------ */

  private post<T>(path: '/info' | '/exchange', body: unknown): Promise<T> {
    return fetchJson<T>(`${this.base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeoutMs: this.o.timeoutMs ?? 8000, fetchImpl: this.f });
  }

  info<T>(body: Record<string, unknown>): Promise<T> {
    return this.post<T>('/info', body);
  }

  /** Sign and send one L1 action; the venue's own message on failure. */
  async act<T>(action: Record<string, unknown>): Promise<T> {
    const nonce = Math.max(this.now(), this.lastNonce + 1);
    this.lastNonce = nonce;
    const signature = signL1Action(this.o.privateKey, action, nonce);
    const r = await this.post<{ status?: string; response?: unknown }>('/exchange', { action, nonce, signature, vaultAddress: null });
    if (r?.status !== 'ok') throw new HyperliquidError(typeof r?.response === 'string' ? r.response : `unexpected reply ${JSON.stringify(r).slice(0, 120)}`);
    return r.response as T;
  }

  /** The account whose book EYELINE trades: configured, or the owner of this API wallet. */
  async owner(): Promise<string> {
    if (this.account) return this.account;
    const role = await this.info<{ role?: string; data?: { user?: string } }>({ type: 'userRole', user: this.signer });
    if (role.role === 'agent' && role.data?.user) this.account = role.data.user.toLowerCase();
    else if (role.role === 'user') this.account = this.signer;
    // "missing": generated but never authorized (or expired), or a key that never touched the testnet.
    else throw new Error(role.role === 'missing' ? `${short(this.signer)} is not an approved API wallet on the testnet yet - authorize it at ${HL_TESTNET_APP}/API` : `unsupported key role: ${role.role ?? 'unknown'}`);
    return this.account;
  }

  private async assets(): Promise<Map<string, AssetInfo>> {
    if (this.meta && this.now() - this.meta.at < 2000) return this.meta.byCoin;
    const [meta, ctxs] = await this.info<[{ universe: { name: string; szDecimals: number; maxLeverage: number; isDelisted?: boolean }[] }, { markPx?: string }[]]>({ type: 'metaAndAssetCtxs' });
    const byCoin = new Map<string, AssetInfo>();
    meta.universe.forEach((u, index) => {
      if (u.isDelisted) return;
      const symbol = fromHlCoin(u.name);
      byCoin.set(u.name, { index, coin: u.name, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage, mark: Number(ctxs[index]?.markPx), mult: venueSymbol(symbol, 'hyperliquid').mult });
    });
    this.meta = { at: this.now(), byCoin };
    return byCoin;
  }

  private async asset(symbol: string): Promise<AssetInfo> {
    const a = (await this.assets()).get(venueSymbol(symbol, 'hyperliquid').id);
    if (!a) throw new Error(`${symbol} is not listed on ${this.venue}`);
    if (!(a.mark > 0)) throw new Error(`no mark price for ${symbol}`);
    return a;
  }

  private state(account: string): Promise<HlState> {
    return this.info<HlState>({ type: 'clearinghouseState', user: account });
  }

  private openPosition(st: HlState, coin: string): HlPosition | undefined {
    return st.assetPositions?.map((x) => x.position).find((p) => p.coin === coin && Number(p.szi) !== 0);
  }

  /** One IOC order (the official SDK's market order) or trigger order; returns its status. */
  private async place(order: Record<string, unknown>): Promise<OrderStatus> {
    const r = await this.act<{ data?: { statuses?: OrderStatus[] } }>({ type: 'order', orders: [order], grouping: 'na' });
    const status = r.data?.statuses?.[0];
    if (status === undefined) throw new HyperliquidError('the venue returned no order status');
    return status;
  }

  private get slip(): number {
    return this.o.slippage ?? 0.05;
  }

  /* ------------------------------ account ------------------------------ */

  async selfCheck(): Promise<SelfCheck> {
    const lines: string[] = [];
    try {
      const account = await this.owner();
      if (account === this.signer) lines.push(`signing with the account's own key - an API wallet (${HL_TESTNET_APP}/API) cannot withdraw`);
      else {
        const role = await this.info<{ role?: string; data?: { user?: string } }>({ type: 'userRole', user: this.signer });
        if (role.role !== 'agent' || role.data?.user?.toLowerCase() !== account) {
          lines.push(`${short(this.signer)} is not an API wallet of ${short(account)} - approve it at ${HL_TESTNET_APP}/API`);
          return { ok: false, lines };
        }
        const agents = await this.info<{ name?: string; address?: string; validUntil?: number }[]>({ type: 'extraAgents', user: account }).catch(() => []);
        const me = agents.find((a) => a.address?.toLowerCase() === this.signer);
        lines.push(`API wallet${me?.name ? ` "${me.name}"` : ''} of ${short(account)}${me?.validUntil ? `, valid until ${new Date(me.validUntil).toISOString().slice(0, 10)}` : ''}`);
      }
      const [st, assets] = await Promise.all([this.state(account), this.assets()]);
      const value = Number(st.marginSummary?.accountValue ?? 0);
      lines.push(`USDC ${value.toFixed(2)}`);
      const pos = this.toPositions(st, assets);
      lines.push(`${pos.length} open position${pos.length === 1 ? '' : 's'}`);
      return { ok: true, lines, ...(value <= 0 ? { todo: `claim mock USDC at ${HL_TESTNET_APP}/drip` } : {}) };
    } catch (e) {
      // Read by a person setting up (doctor, boot log), not the lens: keep the whole hint.
      lines.push(`error: ${clean((e as Error)?.message ?? String(e)).slice(0, 240)}`);
      return { ok: false, lines };
    }
  }

  private toPositions(st: HlState, assets: Map<string, AssetInfo>): Position[] {
    const out: Position[] = [];
    for (const { position: p } of st.assetPositions ?? []) {
      const szi = Number(p.szi);
      if (!szi) continue;
      const a = assets.get(p.coin);
      const mult = a?.mult ?? 1;
      const roe = Number(p.returnOnEquity);
      const pnl = Number(p.unrealizedPnl);
      const liq = Number(p.liquidationPx);
      out.push({
        symbol: fromHlCoin(p.coin),
        side: szi > 0 ? 'long' : 'short',
        size: Math.abs(szi) * mult,
        entry: Number(p.entryPx) / mult,
        mark: (a?.mark ?? Number(p.entryPx)) / mult,
        leverage: p.leverage?.value,
        liqPrice: liq > 0 ? liq / mult : undefined,
        unrealizedPnl: Number.isFinite(pnl) ? pnl : undefined,
        pnlPct: Number.isFinite(roe) ? roe * 100 : undefined,
      });
    }
    return out;
  }

  async getPositions(): Promise<Position[]> {
    const account = await this.owner();
    const [st, assets] = await Promise.all([this.state(account), this.assets()]);
    return this.toPositions(st, assets);
  }

  async getPosition(symbol: string): Promise<Position | null> {
    const coin = venueSymbol(symbol, 'hyperliquid').id;
    return (await this.getPositions()).find((p) => venueSymbol(p.symbol, 'hyperliquid').id === coin) ?? null;
  }

  /* ------------------------------ actions ------------------------------ */

  async reduce(symbol: string, fraction: number, o: OrderOptions = {}): Promise<Fill> {
    const fail = (error: string, side: 'BUY' | 'SELL' = 'SELL'): Fill => ({ ok: false, symbol, side, qty: 0, venue: this.venue, error });
    try {
      const [a, account] = await Promise.all([this.asset(symbol), this.owner()]);
      const p = this.openPosition(await this.state(account), a.coin);
      if (!p) return fail('no open position');
      const szi = Number(p.szi);
      const isBuy = szi < 0; // closing a short buys
      const whole = fraction >= 0.999;
      const size = whole ? Math.abs(szi) : roundDown(Math.abs(szi) * Math.min(1, Math.max(0, fraction)), a.szDecimals);
      if (size <= 0) return fail('size below the minimum lot', isBuy ? 'BUY' : 'SELL');
      const status = await this.place({
        a: a.index,
        b: isBuy,
        p: hlPrice(a.mark * (isBuy ? 1 + this.slip : 1 - this.slip), a.szDecimals),
        s: toWire(size),
        r: true,
        t: { limit: { tif: 'Ioc' } },
        ...(o.clientOrderId ? { c: hlCloid(o.clientOrderId) } : {}),
      });
      const filled = typeof status === 'object' ? status.filled : undefined;
      if (!filled) return fail(statusError(status), isBuy ? 'BUY' : 'SELL');
      if (whole) await this.cancelStops(a, account).catch(() => undefined);
      return { ok: true, symbol, side: isBuy ? 'BUY' : 'SELL', qty: Number(filled.totalSz) * a.mult, avgPrice: Number(filled.avgPx) / a.mult, orderId: filled.oid, clientOrderId: o.clientOrderId, venue: this.venue };
    } catch (e) {
      return fail(shortError(e));
    }
  }

  async open(symbol: string, side: Side, notionalUsd: number, stop?: number, o: OrderOptions = {}): Promise<Fill> {
    const isBuy = side === 'long';
    const fillSide = isBuy ? 'BUY' : 'SELL';
    try {
      const a = await this.asset(symbol);
      const notional = Math.min(notionalUsd, this.o.maxNotionalUsd);
      const leverage = await this.ensureLeverage(a);
      let size = roundDown(notional / a.mark, a.szDecimals);
      if (size * a.mark < MIN_ORDER_USD) size = roundUp((MIN_ORDER_USD * 1.02) / a.mark, a.szDecimals);
      if (size * a.mark > this.o.maxNotionalUsd * 1.01) throw new Error(`the venue minimum of $${MIN_ORDER_USD} exceeds the cap`);
      const status = await this.place({
        a: a.index,
        b: isBuy,
        p: hlPrice(a.mark * (isBuy ? 1 + this.slip : 1 - this.slip), a.szDecimals),
        s: toWire(size),
        r: false,
        t: { limit: { tif: 'Ioc' } },
        ...(o.clientOrderId ? { c: hlCloid(o.clientOrderId) } : {}),
      });
      const filled = typeof status === 'object' ? status.filled : undefined;
      if (!filled) throw new HyperliquidError(statusError(status));
      const qty = Number(filled.totalSz);
      const avg = Number(filled.avgPx);
      const stopResult = stop !== undefined ? await this.placeStop(a, side, stop, avg, qty) : undefined;
      return { ok: true, symbol, side: fillSide, qty: qty * a.mult, avgPrice: avg / a.mult, orderId: filled.oid, clientOrderId: o.clientOrderId, venue: this.venue, stop: stopResult, notionalUsd: qty * avg, leverage };
    } catch (e) {
      return { ok: false, symbol, side: fillSide, qty: 0, venue: this.venue, error: shortError(e) };
    }
  }

  /**
   * A market (IOC) order for an exact number of coins: one leg of a desk pair,
   * where both legs must hold the same quantity. Capped like every open.
   */
  async marketQty(symbol: string, isBuy: boolean, coins: number, o: { reduceOnly?: boolean; clientOrderId?: string } = {}): Promise<{ ok: boolean; qty: number; avgPx?: number; oid?: number; error?: string }> {
    try {
      const a = await this.asset(symbol);
      const size = roundDown(coins / a.mult, a.szDecimals);
      if (size <= 0) return { ok: false, qty: 0, error: 'size below the minimum lot' };
      if (!o.reduceOnly && size * a.mark > this.o.maxNotionalUsd * 1.01) return { ok: false, qty: 0, error: `above the $${this.o.maxNotionalUsd} cap` };
      if (!o.reduceOnly) await this.ensureLeverage(a);
      const status = await this.place({
        a: a.index,
        b: isBuy,
        p: hlPrice(a.mark * (isBuy ? 1 + this.slip : 1 - this.slip), a.szDecimals),
        s: toWire(size),
        r: Boolean(o.reduceOnly),
        t: { limit: { tif: 'Ioc' } },
        ...(o.clientOrderId ? { c: hlCloid(o.clientOrderId) } : {}),
      });
      const filled = typeof status === 'object' ? status.filled : undefined;
      if (!filled) return { ok: false, qty: 0, error: statusError(status) };
      return { ok: true, qty: Number(filled.totalSz) * a.mult, avgPx: Number(filled.avgPx) / a.mult, oid: filled.oid };
    } catch (e) {
      return { ok: false, qty: 0, error: shortError(e) };
    }
  }

  /** Cross leverage set once per coin; if the venue refuses (an isolated position), report what it uses. */
  private async ensureLeverage(a: AssetInfo): Promise<number | undefined> {
    const want = Math.max(1, Math.min(Math.round(this.o.leverage ?? 3), a.maxLeverage || 50));
    if (this.leverageOf.get(a.index) === want) return want;
    try {
      await this.act({ type: 'updateLeverage', asset: a.index, isCross: true, leverage: want });
      this.leverageOf.set(a.index, want);
      return want;
    } catch {
      const p = this.openPosition(await this.state(await this.owner()), a.coin);
      return p?.leverage?.value;
    }
  }

  /**
   * Protective stop: a reduce-only stop-market trigger for the filled size.
   * Reported as set only once the venue lists it among the open orders.
   */
  private async placeStop(a: AssetInfo, side: Side, stop: number, avg: number, size: number): Promise<StopResult> {
    const trigger = stop * a.mult;
    if ((side === 'long' && trigger >= avg) || (side === 'short' && trigger <= avg)) return { requested: stop, placed: false, error: `stop is on the wrong side of ${avg / a.mult}` };
    const isBuy = side === 'short'; // the stop closes the position
    const triggerPx = hlPrice(trigger, a.szDecimals);
    try {
      const status = await this.place({
        a: a.index,
        b: isBuy,
        p: hlPrice(trigger * (isBuy ? 1 + this.slip : 1 - this.slip), a.szDecimals),
        s: toWire(size),
        r: true,
        t: { trigger: { isMarket: true, triggerPx, tpsl: 'sl' } },
      });
      if (typeof status === 'object' && (status.error || status.filled)) {
        return { requested: Number(triggerPx) / a.mult, placed: false, error: status.error ? clean(status.error) : 'the stop triggered at once' };
      }
      const listed = (await this.info<OpenOrder[]>({ type: 'frontendOpenOrders', user: await this.owner() })).find(
        (x) => x.coin === a.coin && x.isTrigger && x.reduceOnly && Math.abs(Number(x.triggerPx) - Number(triggerPx)) <= Number(triggerPx) * 1e-6,
      );
      const id = (typeof status === 'object' ? status.resting?.oid : undefined) ?? listed?.oid;
      return listed ? { requested: Number(triggerPx) / a.mult, placed: true, id } : { requested: Number(triggerPx) / a.mult, placed: false, error: 'the venue does not list the stop' };
    } catch (e) {
      return { requested: Number(triggerPx) / a.mult, placed: false, error: shortError(e) };
    }
  }

  /** After a full close, cancel the reduce-only stops left on that coin. */
  private async cancelStops(a: AssetInfo, account: string): Promise<void> {
    const orders = await this.info<OpenOrder[]>({ type: 'frontendOpenOrders', user: account });
    const cancels = orders.filter((x) => x.coin === a.coin && x.reduceOnly && x.isTrigger).map((x) => ({ a: a.index, o: x.oid }));
    if (cancels.length) await this.act({ type: 'cancel', cancels });
  }
}

const short = (addr: string) => `${addr.slice(0, 6)}...${addr.slice(-4)}`;
const clean = (m: string) => m.replace(/\s*asset=\d+\.?$/i, '').trim();

function statusError(status: OrderStatus): string {
  if (typeof status === 'string') return `not filled (${status})`;
  if (status.error) return shortError(new HyperliquidError(status.error));
  if (status.resting) return 'not filled (resting)';
  return 'not filled';
}

function shortError(e: unknown): string {
  const m = clean((e as Error)?.message ?? String(e));
  if (/insufficient margin/i.test(m)) return 'not enough testnet USDC';
  if (/minimum value of \$?10/i.test(m)) return 'below the $10 venue minimum';
  if (/could not immediately match/i.test(m)) return 'no liquidity within 5% of the mark';
  if ((/does not exist/i.test(m) && /wallet|user/i.test(m)) || /not an approved API wallet/i.test(m)) return 'key is not an approved API wallet';
  if (/reduce only order would increase/i.test(m)) return 'position already closed';
  return m.slice(0, 80);
}
