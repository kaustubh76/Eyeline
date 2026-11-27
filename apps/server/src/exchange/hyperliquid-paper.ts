/**
 * Hyperliquid MAINNET, read-only, with paper fills.
 *
 * EYELINE never signs for mainnet. This module has no signing code and calls
 * one URL, Hyperliquid's public info API. It reads the real account behind your
 * API wallet (for the doctor and the boot log), and fills every tap on a paper
 * book against the LIVE mainnet order book, under Hyperliquid's own order
 * rules: size rounded to the coin's szDecimals, the $10 minimum, an IOC limit
 * 5% from the mark, the 0.045% taker fee, cross margin. Funding and forced
 * liquidation are not simulated.
 *
 * The book is one JSON file in the data dir. It is read again before every
 * operation and written right after it (the doctor, the seed script and the
 * server share it), and changes run one at a time, so two taps never race.
 */
import { existsSync, readFileSync } from 'node:fs';
import { venueSymbol, type Position, type Side } from '@eyeline/conversation-kit';
import { fetchJson } from '../http.js';
import type { Store } from '../store.js';
import { fromHlCoin, hlPrice } from './hyperliquid.js';
import type { Exchange, Fill, OrderOptions, SelfCheck, StopResult } from './types.js';

/** The only URL this module ever calls: Hyperliquid's public, read-only info API. */
export const HL_MAINNET_INFO = 'https://api.hyperliquid.xyz/info';
const HL_MAINNET_APP = 'https://app.hyperliquid.xyz';
/** Base-tier perps taker fee, what the account pays today (userFees.userCrossRate). */
export const HL_TAKER = 0.00045;
/** Hyperliquid refuses orders worth under $10 (MinTradeNtl); closing a whole position is exempt. */
const MIN_ORDER_USD = 10;
/** Market orders are IOC limits this far from the mark, like the official SDK and the testnet client. */
const IOC_BAND = 0.05;
/** Hyperliquid's triggered TP/SL market orders tolerate 10% slippage. */
const STOP_BAND = 0.1;
/** metaAndAssetCtxs costs 20 of the 1,200 request weight per minute Hyperliquid allows an IP. */
const META_TTL_MS = 5000;
const FILE = 'hyperliquid-paper.json';
const MAX_FILLS = 1000;

/* ------------------------------ the paper book ------------------------------ */
// Venue units throughout, as Hyperliquid quotes them: contracts (one kPEPE is
// 1,000 PEPE) and prices per contract. Coin units appear only at the edges.

interface PaperStop {
  triggerPx: number;
  sz: number;
  id: string;
}

interface PaperPosition {
  /** Signed size in contracts: above 0 long, below 0 short. */
  szi: number;
  entryPx: number;
  leverage: number;
  stop?: PaperStop;
}

export interface PaperBookState {
  v: 1;
  startUsd: number;
  /** Start plus realized PnL minus fees. Equity adds the open positions' unrealized PnL. */
  cash: number;
  createdAt: string;
  /** By Hyperliquid coin name ("SOL", "kPEPE"). */
  positions: Record<string, PaperPosition>;
  /** By client order id: one card, one fill, across restarts. */
  fills: Record<string, Fill>;
  seq: number;
  realizedUsd: number;
  feesUsd: number;
}

function isBook(x: unknown): x is PaperBookState {
  const s = x as PaperBookState | undefined;
  return (
    !!s &&
    s.v === 1 &&
    Number.isFinite(s.cash) &&
    Number.isFinite(s.seq) &&
    typeof s.fills === 'object' &&
    s.fills !== null &&
    typeof s.positions === 'object' &&
    s.positions !== null &&
    Object.values(s.positions).every((p) => !!p && Number.isFinite(p.szi) && Number.isFinite(p.entryPx) && Number.isFinite(p.leverage) && p.leverage > 0)
  );
}

export class PaperBookError extends Error {}

interface AssetInfo {
  coin: string;
  szDecimals: number;
  maxLeverage: number;
  mark: number;
  /** Coins per contract (1,000 for kPEPE). */
  mult: number;
}

type Level = readonly [px: number, sz: number];

const roundDown = (x: number, d: number) => Math.floor(x * 10 ** d + 1e-9) / 10 ** d;
const roundUp = (x: number, d: number) => Math.ceil(x * 10 ** d - 1e-9) / 10 ** d;
/** Snap to the lot grid: adding and subtracting sizes drifts in floating point. */
const lots = (x: number, d: number) => Number(x.toFixed(d));
/** Less than half a lot is nothing. */
const isFlat = (szi: number, d: number) => Math.abs(szi) < 0.5 * 10 ** -d;
const short = (addr: string) => `${addr.slice(0, 6)}...${addr.slice(-4)}`;
const usd = (x: number) => x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const isAddress = (a: string) => /^0x[0-9a-f]{40}$/.test(a);

/** Walk one side of the book for `qty` contracts, never past `limit`: an IOC limit order. */
export function walkBook(levels: readonly Level[], qty: number, limit: number, isBuy: boolean): { filled: number; avgPx: number } {
  let left = qty;
  let cost = 0;
  for (const [px, sz] of levels) {
    if (left <= 1e-12 || (isBuy ? px > limit : px < limit)) break;
    const take = Math.min(left, sz);
    cost += take * px;
    left -= take;
  }
  const filled = qty - Math.max(0, left);
  // 12 significant digits: an average of book prices without float noise (100.1, not 100.09999999999998)
  return { filled, avgPx: filled > 0 ? Number((cost / filled).toPrecision(12)) : 0 };
}

/**
 * Cross-margin liquidation price of one position, Hyperliquid's formula: the
 * price at which the account's equity falls to its maintenance margin, other
 * marks unchanged. `q` is the signed size, `equity` the whole account's (this
 * position's unrealized PnL included), `mmOthers` the other positions'
 * maintenance margin. Undefined when the account covers any move to zero.
 */
export function crossLiqPx(q: number, mark: number, mmr: number, equity: number, mmOthers: number): number | undefined {
  const den = q - Math.abs(q) * mmr;
  if (!q || !den) return undefined;
  const p = (q * mark + mmOthers - equity) / den;
  if (!(p > 0) || !Number.isFinite(p)) return undefined;
  // equity already under maintenance: the formula lands past the mark
  return q > 0 ? Math.min(p, mark) : Math.max(p, mark);
}

function shortError(e: unknown): string {
  if (e instanceof PaperBookError) return e.message;
  const m = (e as Error)?.message ?? String(e);
  if (/timeout|timed out|aborted/i.test(m)) return 'Hyperliquid did not answer in time';
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN/i.test(m)) return 'Hyperliquid unreachable';
  return m.slice(0, 80);
}

/* ------------------------------ venue ------------------------------ */

export interface HyperliquidPaperOptions {
  /** Holds the paper book (`hyperliquid-paper.json` in the data dir). */
  store: Store;
  /** Address of your mainnet API wallet, derived by the caller: the key itself never reaches this class. */
  signer?: string;
  /** The mainnet account to read, given as an address (no key at all). */
  account?: string;
  /** Paper balance a fresh book starts with (HL_PAPER_USD). */
  startUsd?: number;
  maxNotionalUsd: number;
  leverage?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (m: string) => void;
}

interface Who {
  account?: string;
  line: string;
  todo?: string;
}

export class HyperliquidPaper implements Exchange {
  readonly venue = 'Hyperliquid paper, live mainnet book';
  readonly label = 'HL paper';
  readonly demo = false;
  readonly paper = true;
  private readonly signer: string | undefined;
  private readonly account: string | undefined;
  private readonly f: typeof fetch;
  private readonly now: () => number;
  private meta: { at: number; byCoin: Map<string, AssetInfo> } | null = null;
  private metaLoading: Promise<Map<string, AssetInfo>> | null = null;
  /** Last good mark and leverage limit per coin, so positions still show while the API is down. */
  private readonly known = new Map<string, { mark: number; maxLeverage: number }>();
  private who: Promise<Who> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private warnedUnreadable = false;

  constructor(private readonly o: HyperliquidPaperOptions) {
    this.signer = o.signer?.trim().toLowerCase();
    this.account = o.account?.trim().toLowerCase();
    if (this.signer !== undefined && !isAddress(this.signer)) throw new Error('the API wallet address must be a 0x address');
    if (this.account !== undefined && !isAddress(this.account)) throw new Error('HYPERLIQUID_MAINNET_ACCOUNT must be a 0x address');
    this.f = o.fetchImpl ?? fetch;
    this.now = o.now ?? Date.now;
  }

  private log(m: string): void {
    this.o.log?.(`hyperliquid paper: ${m}`);
  }

  private info<T>(body: Record<string, unknown>): Promise<T> {
    return fetchJson<T>(HL_MAINNET_INFO, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: this.o.timeoutMs ?? 8000,
      fetchImpl: this.f,
    });
  }

  /** One change at a time, in order; a failed one doesn't block the next. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /* ------------------------------ public mainnet data ------------------------------ */

  private assets(): Promise<Map<string, AssetInfo>> {
    if (this.meta && this.now() - this.meta.at < META_TTL_MS) return Promise.resolve(this.meta.byCoin);
    this.metaLoading ??= this.info<[{ universe: { name: string; szDecimals: number; maxLeverage: number; isDelisted?: boolean }[] }, { markPx?: string }[]]>({ type: 'metaAndAssetCtxs' })
      .then(([meta, ctxs]) => {
        const byCoin = new Map<string, AssetInfo>();
        meta.universe.forEach((u, i) => {
          if (u.isDelisted) return;
          const mark = Number(ctxs[i]?.markPx);
          byCoin.set(u.name, { coin: u.name, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage, mark, mult: venueSymbol(fromHlCoin(u.name), 'hyperliquid').mult });
          if (mark > 0) this.known.set(u.name, { mark, maxLeverage: u.maxLeverage });
        });
        this.meta = { at: this.now(), byCoin };
        return byCoin;
      })
      .finally(() => {
        this.metaLoading = null;
      });
    return this.metaLoading;
  }

  private async asset(symbol: string): Promise<AssetInfo> {
    const a = (await this.assets()).get(venueSymbol(symbol, 'hyperliquid').id);
    if (!a) throw new PaperBookError(`${symbol} is not listed on Hyperliquid`);
    if (!(a.mark > 0)) throw new PaperBookError(`no mark price for ${symbol}`);
    return a;
  }

  /** Both sides of the live book, best price first, in contracts. */
  private async book(coin: string): Promise<{ bids: Level[]; asks: Level[] }> {
    const r = await this.info<{ levels?: { px: string; sz: string }[][] }>({ type: 'l2Book', coin });
    const side = (l: { px: string; sz: string }[] | undefined) => (l ?? []).map((x) => [Number(x.px), Number(x.sz)] as const).filter(([px, sz]) => px > 0 && sz > 0);
    return { bids: side(r?.levels?.[0]).sort((x, y) => y[0] - x[0]), asks: side(r?.levels?.[1]).sort((x, y) => x[0] - y[0]) };
  }

  /* ------------------------------ the paper book ------------------------------ */

  private fresh(): PaperBookState {
    const start = this.o.startUsd ?? 1000;
    return { v: 1, startUsd: start, cash: start, createdAt: new Date(this.now()).toISOString(), positions: {}, fills: {}, seq: 0, realizedUsd: 0, feesUsd: 0 };
  }

  /** The book as it is on disk now: another process (the seed, a reset) may have changed it. */
  private load(): PaperBookState {
    const path = this.o.store.path(FILE);
    if (!existsSync(path)) return this.fresh();
    let s: unknown;
    try {
      s = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      s = undefined;
    }
    if (!isBook(s)) {
      if (!this.warnedUnreadable) this.log(`${path} is unreadable: fix or delete it (trades are refused until then)`);
      this.warnedUnreadable = true;
      throw new PaperBookError('paper book unreadable');
    }
    this.warnedUnreadable = false;
    return s;
  }

  private save(s: PaperBookState): void {
    const ids = Object.keys(s.fills);
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_FILLS))) delete s.fills[id];
    this.o.store.write(FILE, s);
  }

  /** A coin's mark: live, else the last one seen, else the entry. */
  private markOf(coin: string, p: PaperPosition, assets: Map<string, AssetInfo> | null): number {
    const live = assets?.get(coin)?.mark;
    return live !== undefined && live > 0 ? live : (this.known.get(coin)?.mark ?? p.entryPx);
  }

  private equity(s: PaperBookState, assets: Map<string, AssetInfo> | null): number {
    return s.cash + Object.entries(s.positions).reduce((sum, [coin, p]) => sum + (this.markOf(coin, p, assets) - p.entryPx) * p.szi, 0);
  }

  private marginUsed(s: PaperBookState, assets: Map<string, AssetInfo> | null): number {
    return Object.entries(s.positions).reduce((sum, [coin, p]) => sum + (Math.abs(p.szi) * this.markOf(coin, p, assets)) / p.leverage, 0);
  }

  /** Close `take` contracts of `p` at `avgPx`: realized PnL and the fee go to cash. Changes `s`. */
  private applyClose(s: PaperBookState, a: AssetInfo, p: PaperPosition, take: number, avgPx: number, clientOrderId?: string): Fill {
    const dir = Math.sign(p.szi);
    const realized = take * (avgPx - p.entryPx) * dir;
    const fee = take * avgPx * HL_TAKER;
    s.cash += realized - fee;
    s.realizedUsd += realized;
    s.feesUsd += fee;
    const left = lots(p.szi - dir * take, a.szDecimals);
    if (isFlat(left, a.szDecimals)) delete s.positions[a.coin];
    else s.positions[a.coin] = { ...p, szi: left };
    s.seq++;
    const fill: Fill = { ok: true, symbol: fromHlCoin(a.coin), side: dir > 0 ? 'SELL' : 'BUY', qty: take * a.mult, avgPrice: avgPx / a.mult, orderId: `HLP-${s.seq}`, clientOrderId, venue: this.venue, notionalUsd: take * avgPx };
    if (clientOrderId) s.fills[clientOrderId] = fill;
    return fill;
  }

  private static crossed(p: PaperPosition, mark: number | undefined): boolean {
    if (!p.stop || mark === undefined || !(mark > 0)) return false;
    return p.szi > 0 ? mark <= p.stop.triggerPx : mark >= p.stop.triggerPx;
  }

  /**
   * Stops whose trigger the mark has crossed (Hyperliquid triggers TP/SL on the
   * mark) close now, against the book within 10% of the trigger. Runs inside
   * queued operations only: selfCheck, which the doctor calls, never changes the book.
   */
  private async settleStops(): Promise<void> {
    const assets = await this.assets().catch(() => null);
    if (!assets) return;
    const hit = Object.entries(this.load().positions).filter(([coin, p]) => HyperliquidPaper.crossed(p, assets.get(coin)?.mark));
    for (const [coin] of hit) {
      const a = assets.get(coin);
      if (!a) continue;
      const book = await this.book(coin).catch(() => null);
      const s = this.load();
      const p = s.positions[coin];
      if (!p?.stop || !HyperliquidPaper.crossed(p, a.mark)) continue;
      const at = `stop ${fromHlCoin(coin)} @ ${p.stop.triggerPx / a.mult}`;
      if (!book) {
        this.log(`${at}: no order book, tried again on the next read`);
        continue;
      }
      const isBuy = p.szi < 0;
      const limit = Number(hlPrice(p.stop.triggerPx * (isBuy ? 1 + STOP_BAND : 1 - STOP_BAND), a.szDecimals));
      const w = walkBook(isBuy ? book.asks : book.bids, Math.min(p.stop.sz, Math.abs(p.szi)), limit, isBuy);
      const take = lots(w.filled, a.szDecimals);
      if (!(take > 0)) {
        this.log(`${at}: no liquidity within ${STOP_BAND * 100}% of the trigger, kept`);
        continue;
      }
      const id = p.stop.id;
      const fill = this.applyClose(s, a, p, take, w.avgPx, `stop:${id}`);
      const rest = s.positions[coin];
      if (rest) delete rest.stop; // the trigger order is spent, whatever is left
      this.save(s);
      this.log(`stop hit: ${fill.side === 'SELL' ? 'sold' : 'bought'} ${fill.qty} ${fill.symbol} @ ${fill.avgPrice} (${fill.orderId})`);
    }
  }

  /** Start over: a fresh paper book at HL_PAPER_USD (positions and fills dropped). */
  reset(): Promise<PaperBookState> {
    return this.serial(async () => {
      const s = this.fresh();
      this.save(s);
      return s;
    });
  }

  /* ------------------------------ the real account (read-only) ------------------------------ */

  private whoami(): Promise<Who> {
    this.who ??= this.lookup().catch((e: unknown) => {
      this.who = null;
      throw e;
    });
    return this.who;
  }

  private async lookup(): Promise<Who> {
    const never = 'EYELINE never signs for mainnet';
    const signer = this.signer;
    if (!signer) return this.account ? { account: this.account, line: `read-only: account ${short(this.account)} (address only) - ${never}` } : { line: `read-only: no mainnet account set - ${never}` };
    const r = await this.info<{ role?: string; data?: { user?: string } } | null>({ type: 'userRole', user: signer });
    if (r?.role === 'agent' && r.data?.user) {
      // an agent's own address holds nothing: every balance query goes to its owner
      const owner = r.data.user.toLowerCase();
      const agents = await this.info<{ name?: string; address?: string; validUntil?: number }[]>({ type: 'extraAgents', user: owner }).catch(() => []);
      const me = Array.isArray(agents) ? agents.find((x) => x.address?.toLowerCase() === signer) : undefined;
      const valid = me?.validUntil ? `, valid until ${new Date(me.validUntil).toISOString().slice(0, 10)}` : '';
      const other = this.account && this.account !== owner ? ` (reading ${short(this.account)}, as configured)` : '';
      return { account: this.account ?? owner, line: `read-only: API wallet${me?.name ? ` "${me.name}"` : ''} of ${short(owner)}${valid}${other} - ${never}` };
    }
    if (r?.role === 'user') {
      return {
        account: this.account ?? signer,
        line: `WARNING: this is the account's own key (${short(signer)}), which can withdraw. EYELINE never signs with it, but replace it with an API wallet key (${HL_MAINNET_APP}/API) or HYPERLIQUID_MAINNET_ACCOUNT`,
        todo: 'replace the account key with an API wallet key, or set HYPERLIQUID_MAINNET_ACCOUNT and remove the key',
      };
    }
    if (r?.role === 'missing') {
      return { account: this.account, line: `${short(signer)} is not an API wallet on mainnet (expired or never authorized) - paper fills still work${this.account ? '' : '; the real account is unknown'}` };
    }
    return { account: this.account, line: `${short(signer)} is a ${r?.role ?? 'unknown'} address on mainnet, not an API wallet - paper fills still work` };
  }

  async selfCheck(): Promise<SelfCheck> {
    let assets: Map<string, AssetInfo>;
    try {
      assets = await this.assets();
    } catch (e) {
      return { ok: false, lines: [`error: Hyperliquid mainnet info API unreachable (${shortError(e)})`] };
    }
    const lines: string[] = [];
    let todo: string | undefined;
    try {
      const who = await this.whoami();
      lines.push(who.line);
      todo = who.todo;
      if (who.account) {
        const [st, spot] = await Promise.all([
          this.info<{ marginSummary?: { accountValue?: string }; assetPositions?: { position?: { szi?: string } }[] } | null>({ type: 'clearinghouseState', user: who.account }),
          this.info<{ balances?: { coin: string; total: string }[] } | null>({ type: 'spotClearinghouseState', user: who.account }),
        ]);
        const perps = Number(st?.marginSummary?.accountValue ?? 0);
        const spotUsdc = Number(spot?.balances?.find((b) => b.coin === 'USDC')?.total ?? 0);
        const n = (st?.assetPositions ?? []).filter((x) => Number(x.position?.szi ?? 0) !== 0).length;
        lines.push(`real account: USDC ${usd(spotUsdc)} spot, ${usd(perps)} perps, ${n} position${n === 1 ? '' : 's'}`);
      }
    } catch (e) {
      lines.push(`real account: not read (${shortError(e)})`);
    }
    // read only: no stop is triggered and nothing is written (the doctor is read-only)
    try {
      const s = this.load();
      const n = Object.keys(s.positions).length;
      lines.push(`paper: USDC ${usd(this.equity(s, assets))}, ${n} position${n === 1 ? '' : 's'} | fills walk the live mainnet book, taker ${(HL_TAKER * 100).toFixed(3)}% | funding not simulated`);
    } catch (e) {
      lines.push(`paper: ${shortError(e)} (${this.o.store.path(FILE)})`);
      todo ??= `fix or delete ${this.o.store.path(FILE)}`;
    }
    return { ok: true, lines, ...(todo ? { todo } : {}) };
  }

  /* ------------------------------ positions ------------------------------ */

  private toPositions(s: PaperBookState, assets: Map<string, AssetInfo> | null): Position[] {
    const equity = this.equity(s, assets);
    const rows = Object.entries(s.positions).map(([coin, p]) => {
      const mark = this.markOf(coin, p, assets);
      const maxLev = assets?.get(coin)?.maxLeverage ?? this.known.get(coin)?.maxLeverage;
      // maintenance margin is half the initial margin at the coin's max leverage
      const mmr = maxLev ? 1 / (2 * maxLev) : undefined;
      return { coin, p, mark, mmr, mm: mmr ? Math.abs(p.szi) * mark * mmr : 0 };
    });
    const mmTotal = rows.reduce((t, r) => t + r.mm, 0);
    return rows.map(({ coin, p, mark, mmr, mm }): Position => {
      const mult = venueSymbol(fromHlCoin(coin), 'hyperliquid').mult;
      const upnl = (mark - p.entryPx) * p.szi;
      const margin = (Math.abs(p.szi) * p.entryPx) / p.leverage;
      const liq = mmr ? crossLiqPx(p.szi, mark, mmr, equity, mmTotal - mm) : undefined;
      return {
        symbol: fromHlCoin(coin),
        side: p.szi > 0 ? 'long' : 'short',
        size: Math.abs(p.szi) * mult,
        entry: p.entryPx / mult,
        mark: mark / mult,
        leverage: p.leverage,
        liqPrice: liq !== undefined ? liq / mult : undefined,
        unrealizedPnl: upnl,
        // ROE, as Hyperliquid reports it: unrealized PnL over the position's margin at entry
        pnlPct: margin > 0 ? (upnl / margin) * 100 : undefined,
      };
    });
  }

  async getPositions(): Promise<Position[]> {
    return this.serial(async () => {
      await this.settleStops().catch((e: unknown) => this.log(`stops: ${shortError(e)}`));
      const assets = await this.assets().catch(() => null);
      return this.toPositions(this.load(), assets);
    });
  }

  async getPosition(symbol: string): Promise<Position | null> {
    const coin = venueSymbol(symbol, 'hyperliquid').id;
    return (await this.getPositions()).find((p) => venueSymbol(p.symbol, 'hyperliquid').id === coin) ?? null;
  }

  /* ------------------------------ actions (paper) ------------------------------ */

  async reduce(symbol: string, fraction: number, o: OrderOptions = {}): Promise<Fill> {
    return this.serial(async () => {
      let side: 'BUY' | 'SELL' = 'SELL';
      const fail = (error: string): Fill => ({ ok: false, symbol, side, qty: 0, venue: this.venue, error });
      try {
        await this.settleStops();
        const a = await this.asset(symbol);
        const before = this.load();
        if (o.clientOrderId && before.fills[o.clientOrderId]) return fail('duplicate order id');
        const p0 = before.positions[a.coin];
        if (!p0 || isFlat(p0.szi, a.szDecimals)) return fail('no open position');
        const isBuy = p0.szi < 0; // closing a short buys
        side = isBuy ? 'BUY' : 'SELL';
        const whole = fraction >= 0.999;
        const abs = Math.abs(p0.szi);
        const size = whole ? abs : roundDown(abs * Math.min(1, Math.max(0, fraction)), a.szDecimals);
        if (!(size > 0)) return fail('size below the minimum lot');
        if (!whole && size * a.mark < MIN_ORDER_USD) return fail(`below the $${MIN_ORDER_USD} venue minimum`);
        const limit = Number(hlPrice(a.mark * (isBuy ? 1 + IOC_BAND : 1 - IOC_BAND), a.szDecimals));
        const book = await this.book(a.coin);
        const w = walkBook(isBuy ? book.asks : book.bids, size, limit, isBuy);
        // the book fetch awaited: read the file again, then change and write it with no await in between
        const s = this.load();
        if (o.clientOrderId && s.fills[o.clientOrderId]) return fail('duplicate order id');
        const p = s.positions[a.coin];
        if (!p || isFlat(p.szi, a.szDecimals) || Math.sign(p.szi) !== Math.sign(p0.szi)) return fail('position already closed');
        const take = lots(Math.min(w.filled, Math.abs(p.szi)), a.szDecimals);
        if (!(take > 0)) return fail(`no liquidity within ${IOC_BAND * 100}% of the mark`);
        const fill = this.applyClose(s, a, p, take, w.avgPx, o.clientOrderId);
        this.save(s);
        return { ...fill, symbol };
      } catch (e) {
        return fail(shortError(e));
      }
    });
  }

  async open(symbol: string, side: Side, notionalUsd: number, stop?: number, o: OrderOptions = {}): Promise<Fill> {
    const isBuy = side === 'long';
    const fillSide = isBuy ? 'BUY' : 'SELL';
    const fail = (error: string): Fill => ({ ok: false, symbol, side: fillSide, qty: 0, venue: this.venue, error });
    return this.serial(async () => {
      try {
        await this.settleStops();
        const a = await this.asset(symbol);
        if (o.clientOrderId && this.load().fills[o.clientOrderId]) return fail('duplicate order id');
        const notional = Math.min(notionalUsd, this.o.maxNotionalUsd);
        const leverage = Math.max(1, Math.min(Math.round(this.o.leverage ?? 3), a.maxLeverage || 50));
        let size = roundDown(notional / a.mark, a.szDecimals);
        if (size * a.mark < MIN_ORDER_USD) size = roundUp((MIN_ORDER_USD * 1.02) / a.mark, a.szDecimals);
        if (size * a.mark > this.o.maxNotionalUsd * 1.01) return fail(`the venue minimum of $${MIN_ORDER_USD} exceeds the cap`);
        const limit = Number(hlPrice(a.mark * (isBuy ? 1 + IOC_BAND : 1 - IOC_BAND), a.szDecimals));
        const book = await this.book(a.coin);
        const w = walkBook(isBuy ? book.asks : book.bids, size, limit, isBuy);
        const filled = lots(w.filled, a.szDecimals);
        if (!(filled > 0)) return fail(`no liquidity within ${IOC_BAND * 100}% of the mark`);

        // the book fetch awaited: read the file again, then change and write it with no await in between
        const s = this.load();
        if (o.clientOrderId && s.fills[o.clientOrderId]) return fail('duplicate order id');
        const assets = this.meta?.byCoin ?? null;
        const p = s.positions[a.coin];
        const cur = p?.szi ?? 0;
        const delta = isBuy ? filled : -filled;
        const next = lots(cur + delta, a.szDecimals);
        const flatAfter = isFlat(next, a.szDecimals);
        const sameSide = cur === 0 || Math.sign(cur) === Math.sign(delta);
        const flipped = !sameSide && !flatAfter && Math.sign(next) !== Math.sign(cur);
        const fee = filled * w.avgPx * HL_TAKER;
        let realized = 0;
        let entry = w.avgPx;
        if (sameSide) entry = (Math.abs(cur) * (p?.entryPx ?? 0) + filled * w.avgPx) / Math.abs(next);
        else {
          realized = Math.min(Math.abs(cur), filled) * (w.avgPx - (p?.entryPx ?? w.avgPx)) * Math.sign(cur);
          if (!flipped) entry = p?.entryPx ?? w.avgPx;
        }
        // margin is charged on what grows (an add, or what is left after a flip); netting is never refused
        const grows = sameSide || flipped;
        const after: PaperPosition | undefined = flatAfter
          ? undefined
          : { szi: next, entryPx: entry, leverage: grows ? leverage : (p?.leverage ?? leverage), ...(p?.stop && !flipped ? { stop: p.stop } : {}) };
        const positions = { ...s.positions };
        if (after) positions[a.coin] = after;
        else delete positions[a.coin];
        const trial: PaperBookState = { ...s, cash: s.cash + realized - fee, positions };
        if (grows && this.equity(trial, assets) < this.marginUsed(trial, assets)) return fail('not enough paper USDC');

        let stopResult: StopResult | undefined;
        let trigger: number | undefined;
        if (stop !== undefined && Number.isFinite(stop)) {
          trigger = Number(hlPrice(stop * a.mult, a.szDecimals));
          if (!after || Math.sign(after.szi) !== Math.sign(delta)) {
            stopResult = { requested: trigger / a.mult, placed: false, error: 'no position on that side to protect' };
            trigger = undefined;
          } else if ((isBuy && trigger >= w.avgPx) || (!isBuy && trigger <= w.avgPx)) {
            stopResult = { requested: stop, placed: false, error: `stop is on the wrong side of ${w.avgPx / a.mult}` };
            trigger = undefined;
          }
        }

        s.cash = trial.cash;
        s.realizedUsd += realized;
        s.feesUsd += fee;
        s.positions = positions;
        s.seq++;
        if (after && trigger !== undefined) {
          // one stop per coin, covering the whole position
          after.stop = { triggerPx: trigger, sz: Math.abs(after.szi), id: `HLS-${s.seq}` };
          stopResult = { requested: trigger / a.mult, placed: true, id: after.stop.id };
        }
        const fill: Fill = {
          ok: true,
          symbol,
          side: fillSide,
          qty: filled * a.mult,
          avgPrice: w.avgPx / a.mult,
          orderId: `HLP-${s.seq}`,
          clientOrderId: o.clientOrderId,
          venue: this.venue,
          notionalUsd: filled * w.avgPx,
          leverage: after?.leverage ?? leverage,
          ...(stopResult ? { stop: stopResult } : {}),
        };
        if (o.clientOrderId) s.fills[o.clientOrderId] = fill;
        this.save(s);
        return fill;
      } catch (e) {
        return fail(shortError(e));
      }
    });
  }
}
