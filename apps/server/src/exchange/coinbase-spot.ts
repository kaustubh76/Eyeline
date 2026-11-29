/**
 * EYELINE's trading wallet: a Coinbase CDP server account (`eyeline-trader`)
 * whose confirmed taps are real Uniswap v3 swaps on Base Sepolia (testnet).
 *
 * - Spot only: ETH is held as WETH against test USDC, through the 0.01%
 *   WETH/USDC pool. No shorts, no leverage; a stop is kept by EYELINE (Base
 *   has no stop orders) and sold when the market crosses it.
 * - Coinbase's swap API skips Base Sepolia, so the calls are built here:
 *   ERC-20 `approve`, SwapRouter02 `exactInputSingle`, QuoterV2 quotes over
 *   public RPC (`eth_call`), and the fill read back from the receipt's logs.
 * - Testnet pools drift (a bot buys 20 USDC of WETH from this one every few
 *   hours): every quote is checked against the live market price. A tap that
 *   finds the pool more than 5% away first moves it back with one swap of the
 *   wallet's own test funds (`trader:align` does the same by hand), and only
 *   then trades; the WETH that moving the pool leaves behind is stock, never
 *   part of your position.
 * - The wallet is never one of the journal's pin wallets, and a Coinbase
 *   policy (traderPolicy) lets it call only the router (paying itself) and the
 *   two tokens on Base Sepolia, and sign nothing else.
 */
import { readFileSync } from 'node:fs';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { fmtPrice, type Position, type Side } from '@eyeline/conversation-kit';
import { fetchJson } from '../http.js';
import { ACCOUNT_NAME, DEMO_ACCOUNT_NAME, explainCdpError, isNotFound, SINK, uuidKey, type CdpAccount, type CdpPolicy } from '../integrations/coinbase-wallet.js';
import { balanceOf, CHAIN_ID, fmtEth, NETWORK, serializeEip1559, txUrl, waitForReceipt, type Hex, type Rpc, type RpcReceipt } from '../integrations/base-sepolia.js';
import type { Store } from '../store.js';
import type { Exchange, Fill, OrderOptions, SelfCheck, StopResult } from './types.js';

export const TRADER_ACCOUNT = 'eyeline-trader';
/** Coinbase allows only letters, digits, spaces, commas and periods here (50 max). */
export const TRADER_POLICY = 'EYELINE trader swaps on Base Sepolia only';

/** Uniswap v3 on Base Sepolia, and the two tokens (Circle's test USDC, the OP-stack WETH). */
export const ROUTER: Hex = '0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4';
export const QUOTER: Hex = '0xC5290058841028F1614F3A6F0F5816cAd0df5E27';
export const USDC: Hex = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const WETH: Hex = '0x4200000000000000000000000000000000000006';
/** The 0.01% pool: the only WETH/USDC tier that sat anywhere near the market (2026-11-28). */
export const POOL_FEE = 100;
/** A quote further than this from the live market price is refused. */
export const BAND = 0.05;
/** amountOutMinimum = quote less this. */
export const SLIPPAGE = 0.01;
/** Sends allowed (each ~3 CDP operations: sign, broadcast, policy check), next to the journal's 4,500. */
export const DAY_SENDS = 30;
export const MONTH_SENDS = 90;
/** The policy caps one wrap of test ETH at this (wei). */
export const WRAP_CAP_WEI = 50_000_000_000_000_000n; // 0.05 ETH
/** Test ETH always kept for gas when wrapping some to move the pool. */
const GAS_RESERVE_WEI = 500_000_000_000_000n; // 0.0005 ETH
/** Sends one pool fix may take: up to two wraps, an approval, the swap. */
const FIX_SENDS = 4;
const MIN_BUY_USD = 1;
const MIN_SELL_USD = 0.5;
const DUST_USD = 0.05;
const FILE = 'coinbase-trader.json';
const MAX_UINT = (1n << 256n) - 1n;

/* ----------------------------------- ABI ----------------------------------- */

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const selector = (sig: string): string => `0x${hex(keccak_256(new TextEncoder().encode(sig))).slice(0, 8)}`;
export const SEL = {
  approve: selector('approve(address,uint256)'),
  allowance: selector('allowance(address,address)'),
  balanceOf: selector('balanceOf(address)'),
  transfer: selector('transfer(address,uint256)'),
  deposit: selector('deposit()'),
  exactInputSingle: selector('exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))'),
  quoteExactInputSingle: selector('quoteExactInputSingle((address,address,uint256,uint24,uint160))'),
};
export const TRANSFER_TOPIC = `0x${hex(keccak_256(new TextEncoder().encode('Transfer(address,address,uint256)')))}`;

const word = (v: bigint | number | string): string =>
  typeof v === 'string' ? v.toLowerCase().replace(/^0x/, '').padStart(64, '0') : BigInt(v).toString(16).padStart(64, '0');
const words = (data: string): bigint[] => (data.replace(/^0x/, '').match(/.{64}/g) ?? []).map((w) => BigInt(`0x${w}`));
const same = (a?: string, b?: string) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

export const approveData = (spender: Hex, amount: bigint): Hex => `0x${SEL.approve.slice(2)}${word(spender)}${word(amount)}`;
export const transferData = (to: Hex, amount: bigint): Hex => `0x${SEL.transfer.slice(2)}${word(to)}${word(amount)}`;
export const depositData = (): Hex => SEL.deposit as Hex;

export interface SwapParams {
  tokenIn: Hex;
  tokenOut: Hex;
  fee: number;
  recipient: Hex;
  amountIn: bigint;
  amountOutMinimum: bigint;
}
/** SwapRouter02 `exactInputSingle`: a static tuple, so it is encoded inline (no deadline in this router's struct). */
export const swapData = (p: SwapParams): Hex =>
  `0x${SEL.exactInputSingle.slice(2)}${word(p.tokenIn)}${word(p.tokenOut)}${word(p.fee)}${word(p.recipient)}${word(p.amountIn)}${word(p.amountOutMinimum)}${word(0)}`;
const quoteData = (tokenIn: Hex, tokenOut: Hex, amountIn: bigint, fee: number): Hex =>
  `0x${SEL.quoteExactInputSingle.slice(2)}${word(tokenIn)}${word(tokenOut)}${word(amountIn)}${word(fee)}${word(0)}`;

/** USDC per WETH from a pool's sqrtPriceX96 (token0 = USDC, 6 dp; token1 = WETH, 18 dp). */
export function poolPrice(sqrtPriceX96: bigint): number {
  return (1e12 * 2 ** 192) / Number(sqrtPriceX96) ** 2;
}

/* --------------------------------- policy --------------------------------- */

const ROUTER_ABI = [
  {
    type: 'function',
    name: 'exactInputSingle',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'tokenIn', type: 'address' },
          { name: 'tokenOut', type: 'address' },
          { name: 'fee', type: 'uint24' },
          { name: 'recipient', type: 'address' },
          { name: 'amountIn', type: 'uint256' },
          { name: 'amountOutMinimum', type: 'uint256' },
          { name: 'sqrtPriceLimitX96', type: 'uint160' },
        ],
      },
    ],
    outputs: [{ name: 'amountOut', type: 'uint256' }],
  },
] as const;
const WETH_ABI = [{ type: 'function', name: 'deposit', stateMutability: 'payable', inputs: [], outputs: [] }] as const;

/**
 * Swaps only, on Base Sepolia:
 * - `approve(router)` on USDC or WETH, 0 ETH;
 * - `exactInputSingle` on the router, 0 ETH;
 * - `deposit()` on WETH (wrapping test ETH to move a pool), at most 0.05 ETH;
 * - no raw signatures of any kind (as the pin wallets). Coinbase rejects an
 *   operation that has rules when none of them match.
 * Coinbase's calldata conditions reach top-level arguments only ("unable to
 * locate arg" for `params.recipient`), so the swap's recipient - inside the
 * router's struct - is set to the wallet by this code, and pinned by its tests.
 */
export function traderPolicy() {
  const net = { type: 'evmNetwork' as const, networks: [NETWORK], operator: 'in' as const };
  const free = { type: 'ethValue' as const, ethValue: '0', operator: '<=' as const };
  return {
    scope: 'account' as const,
    description: TRADER_POLICY,
    rules: [
      {
        action: 'accept' as const,
        operation: 'sendEvmTransaction' as const,
        criteria: [
          net,
          { type: 'evmAddress' as const, addresses: [USDC, WETH], operator: 'in' as const },
          free,
          { type: 'evmData' as const, abi: 'erc20' as const, conditions: [{ function: 'approve', params: [{ name: 'spender', operator: '==' as const, value: ROUTER }] }] },
        ],
      },
      {
        action: 'accept' as const,
        operation: 'sendEvmTransaction' as const,
        criteria: [
          net,
          { type: 'evmAddress' as const, addresses: [ROUTER], operator: 'in' as const },
          free,
          { type: 'evmData' as const, abi: ROUTER_ABI, conditions: [{ function: 'exactInputSingle' }] },
        ],
      },
      {
        action: 'accept' as const,
        operation: 'sendEvmTransaction' as const,
        criteria: [
          net,
          { type: 'evmAddress' as const, addresses: [WETH], operator: 'in' as const },
          { type: 'ethValue' as const, ethValue: WRAP_CAP_WEI.toString(), operator: '<=' as const },
          { type: 'evmData' as const, abi: WETH_ABI, conditions: [{ function: 'deposit' }] },
        ],
      },
      { action: 'reject' as const, operation: 'signEvmTransaction' as const, criteria: [{ type: 'ethValue' as const, ethValue: '0', operator: '>=' as const }] },
      { action: 'reject' as const, operation: 'signEvmMessage' as const, criteria: [{ type: 'evmMessage' as const, match: '(?s).*' }] },
      { action: 'reject' as const, operation: 'signEvmHash' as const },
      { action: 'reject' as const, operation: 'signEvmTypedData' as const, criteria: [{ type: 'evmTypedDataVerifyingContract' as const, addresses: [SINK], operator: 'not in' as const }] },
    ],
  };
}

/** The part of the CDP SDK the trading wallet uses (tests pass a fake). Only addresses and names cross it. */
export interface TraderCdp {
  evm: {
    getAccount(o: { name: string }): Promise<CdpAccount>;
    updateAccount(o: { address: Hex; update: { accountPolicy?: string }; idempotencyKey?: string }): Promise<CdpAccount>;
    sendTransaction(o: { address: Hex; network: typeof NETWORK; transaction: { to: Hex; value: bigint; data: Hex }; idempotencyKey?: string }): Promise<{ transactionHash: Hex }>;
  };
  policies: {
    createPolicy(o: { policy: ReturnType<typeof traderPolicy>; idempotencyKey?: string }): Promise<CdpPolicy>;
    getPolicyById(o: { id: string }): Promise<CdpPolicy>;
    simulate(o: Record<string, unknown>): Promise<{ action: string; reason: string }>;
  };
}

/* --------------------------------- state ---------------------------------- */

interface Inflight {
  at: string;
  kind: 'buy' | 'sell' | 'approve' | 'wrap' | 'align';
  symbol?: string;
  to: Hex;
  value: string;
  data: Hex;
  key: string;
  hash?: Hex;
  /** Booked with the fill when the receipt comes, even on a later attempt. */
  stop?: StopResult;
  closing?: boolean;
}
interface TraderState {
  v: 1;
  account?: Hex;
  /** EYELINE's own buys and sells per coin: what the position cost (USDC) and how much it is. */
  basis: Record<string, { qty: number; cost: number }>;
  /** Watched stops per coin (USD). */
  stops: Record<string, number>;
  /** Settled fills by clientOrderId (a repeated card returns its fill, never a second swap). */
  fills: Record<string, Fill>;
  /** Sends Coinbase has (or may have) taken but whose receipt isn't booked yet. */
  inflight: Record<string, Inflight>;
  /** Every send attempt, for the budget. */
  sends: { at: string; kind: string }[];
  approvals: Record<string, number>;
  last?: { weth: string; usdc: string; mark?: number };
  /** WETH the wallet holds from moving the pool (wei): stock for the next fix, never part of the position. */
  alignWeth?: string;
}
const fresh = (): TraderState => ({ v: 1, basis: {}, stops: {}, fills: {}, inflight: {}, sends: [], approvals: {} });

export class TraderStateError extends Error {}

const stockOf = (s: TraderState): bigint => BigInt(s.alignWeth ?? '0');
const minus = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n);

/* ---------------------------------- venue ---------------------------------- */

export interface CoinbaseSpotOptions {
  cdp: TraderCdp;
  rpc: Rpc;
  store: Store;
  /** The live market price (never a synthetic one): what every quote is checked against. */
  markOf: (symbol: string) => Promise<number | undefined>;
  maxNotionalUsd: number;
  now?: () => number;
  log?: (m: string) => void;
  receiptMs?: number;
  /** Move a drifted pool back before a trade (default on); off, such a tap is refused. */
  autoAlign?: boolean;
}

const COINS: Record<string, { token: Hex; decimals: number }> = { ETH: { token: WETH, decimals: 18 } };
const short = (h: string) => `${h.slice(0, 6)}…${h.slice(-4)}`;
const pct = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const usd = (micro: bigint) => Number(micro) / 1e6;
const eth = (wei: bigint) => Number(wei) / 1e18;

export class CoinbaseWalletSpot implements Exchange {
  readonly venue = 'Coinbase wallet, Base Sepolia testnet';
  readonly label = 'Coinbase wallet';
  readonly demo = false;
  private chain: Promise<unknown> = Promise.resolve();
  private me?: Hex;

  constructor(private readonly o: CoinbaseSpotOptions) {}

  get maxNotionalUsd(): number {
    return this.o.maxNotionalUsd;
  }

  /** The coins this wallet trades; the rest go to the other venue. */
  trades(symbol: string): boolean {
    return symbol.toUpperCase() in COINS;
  }

  /* ------------------------------- reads ------------------------------- */

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  private load(): TraderState {
    let text: string;
    try {
      text = readFileSync(this.o.store.path(FILE), 'utf8');
    } catch {
      return fresh();
    }
    try {
      const s = JSON.parse(text) as TraderState;
      if (s?.v !== 1 || typeof s.basis !== 'object' || typeof s.inflight !== 'object') throw new Error('unknown shape');
      return { ...fresh(), ...s };
    } catch (e) {
      this.o.log?.(`coinbase wallet: state unreadable (${(e as Error).message}): ${this.o.store.path(FILE)} - fix or delete it`);
      throw new TraderStateError('wallet state unreadable: see the server log');
    }
  }

  private save(s: TraderState): void {
    const ids = Object.keys(s.fills);
    for (const id of ids.slice(0, Math.max(0, ids.length - 1000))) delete s.fills[id];
    s.sends = s.sends.slice(-400);
    this.o.store.write(FILE, s);
  }

  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.chain.then(f, f);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** The trading wallet, checked once: it exists, it is no pin wallet, and its swaps-only policy is attached. */
  async whoami(): Promise<{ address: Hex; policy?: string }> {
    const acct = await this.o.cdp.evm.getAccount({ name: TRADER_ACCOUNT });
    for (const name of [ACCOUNT_NAME, DEMO_ACCOUNT_NAME]) {
      const pin = await this.o.cdp.evm.getAccount({ name }).catch((e: unknown) => (isNotFound(e) ? null : Promise.reject(e)));
      if (pin && same(pin.address, acct.address)) throw new Error(`${TRADER_ACCOUNT} is the ${name} pin wallet: refused`);
    }
    let policy: string | undefined;
    for (const id of acct.policies ?? []) {
      const p = await this.o.cdp.policies.getPolicyById({ id });
      if (p.description === TRADER_POLICY) policy = id;
    }
    if (policy) this.me = acct.address;
    return { address: acct.address, policy };
  }

  private async self(): Promise<Hex> {
    if (this.me) return this.me;
    const w = await this.whoami();
    if (!w.policy) throw new Error('no swaps-only policy: npm run trader:setup');
    return w.address;
  }

  private async call(to: Hex, data: Hex): Promise<string> {
    return this.o.rpc.call<string>('eth_call', [{ to, data }, 'latest']);
  }

  async tokenBalance(token: Hex, owner: Hex): Promise<bigint> {
    return words(await this.call(token, `0x${SEL.balanceOf.slice(2)}${word(owner)}` as Hex))[0] ?? 0n;
  }

  private async allowance(token: Hex, owner: Hex): Promise<bigint> {
    return words(await this.call(token, `0x${SEL.allowance.slice(2)}${word(owner)}${word(ROUTER)}` as Hex))[0] ?? 0n;
  }

  /** QuoterV2 over eth_call: what `amountIn` buys right now, and the pool's price after it. */
  async quote(tokenIn: Hex, tokenOut: Hex, amountIn: bigint): Promise<{ out: bigint; priceAfter: number }> {
    const w = words(await this.call(QUOTER, quoteData(tokenIn, tokenOut, amountIn, POOL_FEE)));
    if (!w[0]) throw new Error('the Base pool quoted nothing');
    return { out: w[0], priceAfter: poolPrice(w[1]!) };
  }

  /** USDC per ETH for a $1 buy, and how far that is from the market. */
  async poolCheck(): Promise<{ pool: number; mark?: number; off?: number }> {
    const q = await this.quote(USDC, WETH, 1_000_000n);
    const pool = 1 / eth(q.out);
    const mark = await this.o.markOf('ETH');
    return { pool, mark, off: mark ? pool / mark - 1 : undefined };
  }

  private budget(s: TraderState): { day: number; month: number } {
    const now = new Date(this.now()).toISOString();
    return { day: s.sends.filter((x) => x.at.slice(0, 10) === now.slice(0, 10)).length, month: s.sends.filter((x) => x.at.slice(0, 7) === now.slice(0, 7)).length };
  }

  /** `npm run doctor` and the boot log: read-only (looks the wallet up, reads the chain; never sends or creates). */
  async selfCheck(): Promise<SelfCheck> {
    const lines: string[] = [];
    let todo: string | undefined;
    try {
      const w = await this.whoami();
      lines.push(`${TRADER_ACCOUNT} ${short(w.address)} on Base Sepolia (testnet) | ${w.policy ? 'Coinbase policy: swaps only' : 'NO policy'}`);
      if (!w.policy) return { ok: false, lines, todo: 'npm run trader:setup (attaches the swaps-only policy)' };
      const [gas, usdc, weth] = await Promise.all([balanceOf(this.o.rpc, w.address), this.tokenBalance(USDC, w.address), this.tokenBalance(WETH, w.address)]);
      const stock = stockOf(this.load());
      lines.push(`${fmtEth(gas)} ETH gas, ${usd(usdc).toFixed(2)} USDC, ${eth(weth).toFixed(6)} WETH${stock > 0n ? ` (${eth(stock).toFixed(6)} of it pool stock)` : ''}`);
      if (gas === 0n) todo = `top up Base Sepolia ETH for gas at ${w.address}`;
      else if (usdc < 1_000_000n && weth === 0n) todo = `top up test USDC at ${w.address} (faucet.circle.com, Base Sepolia)`;
      const p = await this.poolCheck();
      const off = p.off === undefined ? 'no live ETH price to check it against' : `${pct(p.off)} vs market ${fmtPrice(p.mark!)}`;
      const drifted = p.off !== undefined && Math.abs(p.off) > BAND;
      const auto = this.o.autoAlign !== false;
      lines.push(`ETH pool (Uniswap v3 0.01%): ${fmtPrice(p.pool)} (${off})${drifted ? (auto ? ' -> the next ETH tap moves it back first' : ' -> npm run trader:align') : ''}`);
      if (drifted && !auto) todo ??= 'npm run trader:align (the pool is off the market: ETH taps are refused until then)';
      if (auto && gas < 20_000_000_000_000_000n) todo ??= `top up Base Sepolia ETH at ${w.address}: moving the pool back wraps some (${fmtEth(gas)} left)`;
      const s = this.load();
      const b = this.budget(s);
      lines.push(`budget ${b.day}/${DAY_SENDS} sends today, ${b.month}/${MONTH_SENDS} this month | stops watched by EYELINE`);
      return { ok: true, lines, todo };
    } catch (e) {
      lines.push(e instanceof TraderStateError ? `${e.message} (${this.o.store.path(FILE)})` : isNotFound(e) ? `no ${TRADER_ACCOUNT} wallet yet: npm run trader:setup` : explainCdpError(e));
      return { ok: false, lines, todo };
    }
  }

  /* ------------------------------ positions ------------------------------ */

  async getPositions(): Promise<Position[]> {
    return this.serial(async () => {
      await this.settleStops().catch((e: unknown) => this.o.log?.(`coinbase wallet: stop check failed: ${(e as Error).message}`));
      return this.book();
    });
  }

  async getPosition(symbol: string): Promise<Position | null> {
    if (!this.trades(symbol)) return null;
    return (await this.getPositions()).find((p) => p.symbol === symbol.toUpperCase()) ?? null;
  }

  /** Onchain WETH is the position; EYELINE's fills give its entry. Falls back to the last read when the RPC is down. */
  private async book(): Promise<Position[]> {
    const s = this.load();
    let weth: bigint;
    let mark: number | undefined;
    try {
      const me = await this.self();
      [weth, mark] = await Promise.all([this.tokenBalance(WETH, me), this.o.markOf('ETH')]);
      s.last = { weth: weth.toString(), usdc: s.last?.usdc ?? '0', mark: mark ?? s.last?.mark };
      this.save(s);
    } catch {
      if (!s.last) return [];
      weth = BigInt(s.last.weth);
      mark = s.last.mark;
    }
    const size = eth(minus(weth, stockOf(s)));
    const basis = s.basis['ETH'];
    const entry = basis && basis.qty > 0 ? basis.cost / basis.qty : mark;
    const px = mark ?? entry;
    if (!px || size * px < DUST_USD) return [];
    const pnl = entry ? (px - entry) * size : 0;
    return [{ symbol: 'ETH', side: 'long', size: Number(size.toFixed(6)), entry: entry ?? px, mark: px, leverage: 1, unrealizedPnl: pnl, pnlPct: entry ? (px / entry - 1) * 100 : 0 }];
  }

  /**
   * The server's stop watch (every minute): a stop the market crossed is sold
   * then, not only when EYELINE next reads the book. Reads nothing while no
   * stop is set; spends Coinbase operations only when a stop fires.
   */
  watchStops(): Promise<void> {
    if (!Object.keys(this.load().stops).length) return Promise.resolve();
    return this.serial(() => this.settleStops());
  }

  /** A watched stop the market crossed: sell all of it (inside the queue). */
  private async settleStops(): Promise<void> {
    const s = this.load();
    const stop = s.stops['ETH'];
    if (!stop) return;
    const mark = await this.o.markOf('ETH');
    if (!mark || mark > stop) return;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const f = await this.sell('ETH', 1, `stop-ETH-${stop}-${day}`);
    this.o.log?.(`coinbase wallet: ETH stop ${fmtPrice(stop)} crossed at ${fmtPrice(mark)}: ${f.ok ? `sold ${f.qty} @ ${fmtPrice(f.avgPrice ?? 0)} (${f.tx?.url})` : `NOT sold: ${f.error}`}`);
  }

  /* -------------------------------- trades -------------------------------- */

  private fail(symbol: string, side: 'BUY' | 'SELL', error: string, o?: OrderOptions): Fill {
    return { ok: false, symbol: symbol.toUpperCase(), side, qty: 0, venue: this.venue, label: this.label, error, clientOrderId: o?.clientOrderId };
  }

  /** The lens gets one short line; the log gets the numbers. */
  private offMarket(sym: string, side: 'BUY' | 'SELL', px: number, mark: number, o: OrderOptions): Fill {
    this.o.log?.(`coinbase wallet: ${sym} pool ${fmtPrice(px)} vs market ${fmtPrice(mark)} (${pct(px / mark - 1)}): not sent - npm run trader:align`);
    return this.fail(sym, side, `pool ${pct(px / mark - 1)} off the market: npm run trader:align`, o);
  }

  /**
   * A tap found the pool off the market: move it back first (inside the queue),
   * when auto-align is on and the budget has room for a whole fix. False: the
   * tap is refused as before, with the reason in the log.
   */
  private async fixPool(sym: string, px: number, mark: number, keepUsdc: bigint): Promise<boolean> {
    if (this.o.autoAlign === false) return false;
    const b = this.budget(this.load());
    if (b.day + FIX_SENDS > DAY_SENDS || b.month + FIX_SENDS > MONTH_SENDS) {
      this.o.log?.(`coinbase wallet: pool ${pct(px / mark - 1)} off, and the budget has no room to move it (${b.day}/${DAY_SENDS} today, ${b.month}/${MONTH_SENDS} this month)`);
      return false;
    }
    this.o.log?.(`coinbase wallet: ${sym} pool ${fmtPrice(px)} vs market ${fmtPrice(mark)} (${pct(px / mark - 1)}): moving it back before the trade`);
    try {
      await this.alignNow({ keepUsdc, log: (m) => this.o.log?.(`coinbase wallet: align: ${m}`) });
      return true;
    } catch (e) {
      this.o.log?.(`coinbase wallet: could not move the pool: ${explain(e)}`);
      return false;
    }
  }

  open(symbol: string, side: Side, notionalUsd: number, stop?: number, o: OrderOptions = {}): Promise<Fill> {
    return this.serial(() => this.buy(symbol, side, notionalUsd, stop, o)).catch((e: unknown) => this.fail(symbol, 'BUY', explain(e, this.o.log), o));
  }

  reduce(symbol: string, fraction: number, o: OrderOptions = {}): Promise<Fill> {
    return this.serial(() => this.sell(symbol, fraction, o.clientOrderId)).catch((e: unknown) => this.fail(symbol, 'SELL', explain(e, this.o.log), o));
  }

  private async buy(symbol: string, side: Side, notionalUsd: number, stop: number | undefined, o: OrderOptions): Promise<Fill> {
    const sym = symbol.toUpperCase();
    if (!this.trades(sym)) return this.fail(sym, 'BUY', `${sym}: only ETH trades from the Coinbase wallet`, o);
    if (side !== 'long') return this.fail(sym, 'SELL', "a spot wallet can't short: perps stay on paper", o);
    const cid = o.clientOrderId ?? `cb-${this.now()}`;
    const done = this.load().fills[cid];
    if (done) return done;
    const pending = await this.settleInflight(cid);
    if (pending) return pending;
    await this.settlePending(cid);
    const me = await this.self();
    const mark = await this.o.markOf(sym);
    if (!mark) return this.fail(sym, 'BUY', 'no live ETH price to check the pool', o);
    let amountIn = BigInt(Math.floor(Math.min(notionalUsd, this.o.maxNotionalUsd) * 1e6));
    const bal = await this.tokenBalance(USDC, me);
    if (bal < amountIn) amountIn = bal;
    if (usd(amountIn) < MIN_BUY_USD) return this.fail(sym, 'BUY', `only ${usd(bal).toFixed(2)} test USDC in the Coinbase wallet`, o);
    let q = await this.quote(USDC, WETH, amountIn);
    let px = usd(amountIn) / eth(q.out);
    if (Math.abs(px / mark - 1) > BAND) {
      if (!(await this.fixPool(sym, px, mark, amountIn))) return this.offMarket(sym, 'BUY', px, mark, o);
      q = await this.quote(USDC, WETH, amountIn);
      px = usd(amountIn) / eth(q.out);
      if (Math.abs(px / mark - 1) > BAND) return this.offMarket(sym, 'BUY', px, mark, o);
    }
    let stopResult: StopResult | undefined;
    if (stop !== undefined) stopResult = stop >= mark ? { requested: stop, placed: false, error: `${fmtPrice(stop)} is above the market` } : { requested: stop, placed: true, id: 'eyeline', note: 'EYELINE watches it' };
    await this.ensureAllowance(me, USDC, amountIn);
    const data = swapData({ tokenIn: USDC, tokenOut: WETH, fee: POOL_FEE, recipient: me, amountIn, amountOutMinimum: (q.out * BigInt(Math.round((1 - SLIPPAGE) * 10_000))) / 10_000n });
    const sent = await this.send(cid, { kind: 'buy', symbol: sym, to: ROUTER, value: 0n, data, stop: stopResult });
    return this.book1(cid, sent);
  }

  private async sell(symbol: string, fraction: number, clientOrderId?: string): Promise<Fill> {
    const sym = symbol.toUpperCase();
    const o = { clientOrderId };
    if (!this.trades(sym)) return this.fail(sym, 'SELL', `${sym}: only ETH trades from the Coinbase wallet`, o);
    const cid = clientOrderId ?? `cb-${this.now()}`;
    const done = this.load().fills[cid];
    if (done) return done;
    const pending = await this.settleInflight(cid);
    if (pending) return pending;
    await this.settlePending(cid);
    const me = await this.self();
    const weth = minus(await this.tokenBalance(WETH, me), stockOf(this.load()));
    const amountIn = fraction >= 0.999 ? weth : (weth * BigInt(Math.round(Math.min(1, Math.max(0, fraction)) * 1_000_000))) / 1_000_000n;
    const mark = await this.o.markOf(sym);
    if (!mark) return this.fail(sym, 'SELL', 'no live ETH price to check the pool', o);
    if (amountIn === 0n || eth(amountIn) * mark < (fraction >= 0.999 ? DUST_USD : MIN_SELL_USD)) return this.fail(sym, 'SELL', `nothing to sell: ${eth(weth).toFixed(6)} ETH in the wallet`, o);
    let q = await this.quote(WETH, USDC, amountIn);
    let px = usd(q.out) / eth(amountIn);
    if (Math.abs(px / mark - 1) > BAND) {
      if (!(await this.fixPool(sym, px, mark, 0n))) return this.offMarket(sym, 'SELL', px, mark, o);
      q = await this.quote(WETH, USDC, amountIn);
      px = usd(q.out) / eth(amountIn);
      if (Math.abs(px / mark - 1) > BAND) return this.offMarket(sym, 'SELL', px, mark, o);
    }
    await this.ensureAllowance(me, WETH, amountIn);
    const data = swapData({ tokenIn: WETH, tokenOut: USDC, fee: POOL_FEE, recipient: me, amountIn, amountOutMinimum: (q.out * BigInt(Math.round((1 - SLIPPAGE) * 10_000))) / 10_000n });
    const sent = await this.send(cid, { kind: 'sell', symbol: sym, to: ROUTER, value: 0n, data, closing: fraction >= 0.999 });
    return this.book1(cid, sent);
  }

  /** One send, recorded before it leaves: a retry after a timeout resends the same request (same key, same body) or reads its receipt. */
  private async send(cid: string, t: { kind: Inflight['kind']; symbol?: string; to: Hex; value: bigint; data: Hex; stop?: StopResult; closing?: boolean }): Promise<Inflight> {
    const me = await this.self();
    const s = this.load();
    const b = this.budget(s);
    // Keeps the journal's share of the free Coinbase operations.
    if (b.day >= DAY_SENDS) throw new Error(`wallet budget used: ${b.day}/${DAY_SENDS} sends today`);
    if (b.month >= MONTH_SENDS) throw new Error(`wallet budget used: ${b.month}/${MONTH_SENDS} sends this month`);
    const rec: Inflight = s.inflight[cid] ?? { at: new Date(this.now()).toISOString(), kind: t.kind, symbol: t.symbol, to: t.to, value: t.value.toString(), data: t.data, key: uuidKey('trade', me, cid, t.kind, t.to, t.data), stop: t.stop, closing: t.closing };
    s.inflight[cid] = rec;
    s.sends.push({ at: new Date(this.now()).toISOString(), kind: t.kind });
    this.save(s);
    const r = await this.o.cdp.evm.sendTransaction({ address: me, network: NETWORK, transaction: { to: rec.to, value: BigInt(rec.value), data: rec.data }, idempotencyKey: rec.key });
    const s2 = this.load();
    s2.inflight[cid] = { ...rec, hash: r.transactionHash };
    this.save(s2);
    this.o.log?.(`coinbase wallet: ${t.kind}${t.symbol ? ` ${t.symbol}` : ''} sent ${txUrl(r.transactionHash)}`);
    return s2.inflight[cid]!;
  }

  private async receipt(hash: Hex, maxMs?: number): Promise<(RpcReceipt & { logs?: { address: string; topics: string[]; data: string }[] }) | null> {
    return waitForReceipt(this.o.rpc, hash, { maxMs: maxMs ?? this.o.receiptMs ?? 90_000, everyMs: 1500, now: this.o.now });
  }

  /**
   * Before a new trade: book every earlier swap that has been mined since (so
   * the entry and stops are right), and drop sends that never got a hash and
   * are over 10 minutes old (their order was never confirmed again).
   */
  private async settlePending(except: string): Promise<void> {
    const s = this.load();
    for (const [cid, rec] of Object.entries(s.inflight)) {
      if (cid === except || (rec.kind !== 'buy' && rec.kind !== 'sell')) continue;
      if (rec.hash) await this.book1(cid, rec, { waitMs: 0 });
      else if (this.now() - Date.parse(rec.at) > 600_000) {
        const s2 = this.load();
        delete s2.inflight[cid];
        this.save(s2);
        this.o.log?.(`coinbase wallet: dropped an unconfirmed ${rec.kind} from ${rec.at} (no transaction hash)`);
      }
    }
  }

  /** A send from an earlier attempt of this order: resend it unchanged (no hash yet) or book its receipt. */
  private async settleInflight(cid: string): Promise<Fill | null> {
    const rec = this.load().inflight[cid];
    if (!rec || (rec.kind !== 'buy' && rec.kind !== 'sell')) return null;
    const sent = rec.hash ? rec : await this.send(cid, { kind: rec.kind, symbol: rec.symbol, to: rec.to, value: BigInt(rec.value), data: rec.data, stop: rec.stop, closing: rec.closing });
    return this.book1(cid, sent);
  }

  /** Wait for a swap's receipt and book what really moved (the receipt's Transfer logs). */
  private async book1(cid: string, rec: Inflight, o: { waitMs?: number } = {}): Promise<Fill> {
    const { stop, closing } = rec;
    const sym = rec.symbol ?? 'ETH';
    const side = rec.kind === 'sell' ? 'SELL' : 'BUY';
    const r = rec.hash ? await this.receipt(rec.hash, o.waitMs) : null;
    // Checked again before the next trade (settlePending).
    if (!r) return this.fail(sym, side, `sent, not mined yet: tx ${short(rec.hash ?? '?')}`, { clientOrderId: cid });
    const s = this.load();
    delete s.inflight[cid];
    if (r.status !== '0x1') {
      this.save(s);
      return { ...this.fail(sym, side, `swap reverted: nothing ${side === 'BUY' ? 'bought' : 'sold'} (tx ${short(rec.hash!)})`, { clientOrderId: cid }), tx: { hash: rec.hash!, url: txUrl(rec.hash!) } };
    }
    const me = await this.self();
    const moved = (token: Hex, dir: 'from' | 'to') =>
      (r.logs ?? [])
        .filter((l) => same(l.address, token) && l.topics[0] === TRANSFER_TOPIC && same(`0x${(l.topics[dir === 'from' ? 1 : 2] ?? '').slice(-40)}`, me))
        .reduce((a, l) => a + BigInt(l.data), 0n);
    const usdcMoved = moved(USDC, side === 'BUY' ? 'from' : 'to');
    const wethMoved = moved(WETH, side === 'BUY' ? 'to' : 'from');
    const qty = eth(wethMoved);
    const usdAmt = usd(usdcMoved);
    const basis = (s.basis[sym] ??= { qty: 0, cost: 0 });
    if (side === 'BUY') {
      basis.qty += qty;
      basis.cost += usdAmt;
      if (stop?.placed) s.stops[sym] = stop.requested;
    } else {
      const share = basis.qty > 0 ? Math.min(1, qty / basis.qty) : 1;
      basis.cost -= basis.cost * share;
      basis.qty = Math.max(0, basis.qty - qty);
      if (closing || basis.qty < 1e-9) {
        delete s.stops[sym];
        s.basis[sym] = { qty: 0, cost: 0 };
      }
    }
    const fill: Fill = {
      ok: qty > 0,
      symbol: sym,
      side,
      qty: Number(qty.toFixed(6)),
      avgPrice: qty > 0 ? Number((usdAmt / qty).toFixed(2)) : undefined,
      orderId: rec.hash,
      clientOrderId: cid,
      venue: this.venue,
      label: this.label,
      tx: { hash: rec.hash!, url: txUrl(rec.hash!) },
      notionalUsd: side === 'BUY' ? Number(usdAmt.toFixed(2)) : undefined,
      leverage: 1,
      ...(stop ? { stop } : {}),
      ...(qty > 0 ? {} : { error: 'mined, but no token moved' }),
    };
    s.fills[cid] = fill;
    this.save(s);
    return fill;
  }

  /** The router may spend `token` (one approval per token, the maximum). */
  private async ensureAllowance(me: Hex, token: Hex, need: bigint): Promise<void> {
    if ((await this.allowance(token, me)) >= need) return;
    const s = this.load();
    const n = s.approvals[token] ?? 0;
    const cid = `approve-${token}-${n}`;
    const rec = s.inflight[cid]?.hash ? s.inflight[cid]! : await this.send(cid, { kind: 'approve', to: token, value: 0n, data: approveData(ROUTER, MAX_UINT) });
    const r = await this.receipt(rec.hash!);
    const s2 = this.load();
    if (r) delete s2.inflight[cid];
    if (r && r.status !== '0x1') s2.approvals[token] = n + 1;
    this.save(s2);
    if (!r) throw new Error(`approval not mined yet: tx ${short(rec.hash!)}`);
    if (r.status !== '0x1') throw new Error(`approval reverted: tx ${short(rec.hash!)}`);
  }

  /* --------------------------------- align --------------------------------- */

  /**
   * Move the 0.01% pool back to the market with the wallet's own test funds: one
   * swap. Too high: sell WETH (the pool stock first, then test ETH wrapped for
   * it, at most 0.05 per wrap). Too low: buy WETH with spare USDC (it becomes
   * pool stock). The position's WETH and the trade's USDC are never used.
   */
  align(o: { dryRun?: boolean; log?: (m: string) => void } = {}): Promise<{ before: number; after: number; mark: number; tx?: string }> {
    return this.serial(() => this.alignNow(o));
  }

  private async alignNow(o: { dryRun?: boolean; log?: (m: string) => void; keepUsdc?: bigint } = {}): Promise<{ before: number; after: number; mark: number; tx?: string }> {
    const log = o.log ?? (() => {});
    const me = await this.self();
    const mark = await this.o.markOf('ETH');
    if (!mark) throw new Error('no live ETH price');
    const tiny = await this.quote(USDC, WETH, 10_000n);
    const before = usd(10_000n) / eth(tiny.out);
    log(`pool ${fmtPrice(before)} vs market ${fmtPrice(mark)} (${pct(before / mark - 1)})`);
    if (Math.abs(before / mark - 1) <= 0.01) return { before, after: before, mark };
    const sellWeth = before > mark;
    const [tokenIn, tokenOut] = sellWeth ? [WETH, USDC] : [USDC, WETH];
    const stock = stockOf(this.load());
    const [gas, usdcBal] = await Promise.all([balanceOf(this.o.rpc, me), this.tokenBalance(USDC, me)]);
    let lo = 0n;
    let hi = sellWeth ? stock + minus(gas, GAS_RESERVE_WEI) : minus(usdcBal, o.keepUsdc ?? 0n);
    if (hi === 0n) throw new Error(sellWeth ? 'no test ETH left to move the pool' : 'no spare test USDC to move the pool');
    // Bisect the input that leaves the pool at the market price (or as near as the funds allow).
    let best: { amountIn: bigint; out: bigint; after: number } | undefined;
    for (let i = 0; i < 14 && hi > lo; i++) {
      const mid = best === undefined && i === 0 ? hi : (lo + hi) / 2n;
      if (mid === 0n) break;
      const q = await this.quote(tokenIn, tokenOut, mid).catch(() => null);
      if (!q) {
        hi = mid - 1n;
        continue;
      }
      const overshoot = sellWeth ? q.priceAfter < mark : q.priceAfter > mark;
      if (!best || Math.abs(q.priceAfter / mark - 1) < Math.abs(best.after / mark - 1)) best = { amountIn: mid, out: q.out, after: q.priceAfter };
      if (Math.abs(q.priceAfter / mark - 1) <= 0.003) break;
      if (i === 0 && !overshoot) break; // all it can afford still leaves the pool on the same side: use it all
      if (overshoot) hi = mid;
      else lo = mid;
    }
    if (!best) throw new Error('the pool quoted nothing');
    log(`${sellWeth ? `sell ${eth(best.amountIn).toFixed(6)} WETH` : `buy with ${usd(best.amountIn).toFixed(2)} USDC`} -> pool ${fmtPrice(best.after)} (${pct(best.after / mark - 1)})`);
    if (o.dryRun) return { before, after: best.after, mark };
    const fromStock = sellWeth ? (best.amountIn < stock ? best.amountIn : stock) : 0n;
    for (let need = sellWeth ? best.amountIn - fromStock : 0n; need > 0n; ) {
      const wrap = need > WRAP_CAP_WEI ? WRAP_CAP_WEI : need;
      const w = await this.send(`wrap-${this.now()}-${need}`, { kind: 'wrap', to: WETH, value: wrap, data: depositData() });
      const wr = await this.receipt(w.hash!);
      this.clearInflight('wrap', w.hash!);
      if (!wr || wr.status !== '0x1') throw new Error(`wrap ${wr ? 'reverted' : 'not mined'}: tx ${short(w.hash!)}`);
      log(`wrapped ${fmtEth(wrap)} ETH: ${txUrl(w.hash!)}`);
      need -= wrap;
    }
    await this.ensureAllowance(me, tokenIn, best.amountIn);
    const sent = await this.send(`align-${this.now()}`, {
      kind: 'align',
      to: ROUTER,
      value: 0n,
      data: swapData({ tokenIn, tokenOut, fee: POOL_FEE, recipient: me, amountIn: best.amountIn, amountOutMinimum: (best.out * 98n) / 100n }),
    });
    const r = await this.receipt(sent.hash!);
    this.clearInflight('align', sent.hash!);
    if (!r || r.status !== '0x1') throw new Error(`align swap ${r ? 'reverted' : 'not mined'}: tx ${short(sent.hash!)}`);
    const s = this.load();
    if (sellWeth) s.alignWeth = (stock - fromStock).toString();
    else {
      const got = (r.logs ?? [])
        .filter((l) => same(l.address, WETH) && l.topics[0] === TRANSFER_TOPIC && same(`0x${(l.topics[2] ?? '').slice(-40)}`, me))
        .reduce((a, l) => a + BigInt(l.data), 0n);
      s.alignWeth = (stock + got).toString();
    }
    this.save(s);
    const after = usd(10_000n) / eth((await this.quote(USDC, WETH, 10_000n)).out);
    log(`pool now ${fmtPrice(after)} (${pct(after / mark - 1)}): ${txUrl(sent.hash!)}`);
    return { before, after, mark, tx: sent.hash };
  }

  private clearInflight(prefix: string, hash: Hex): void {
    const s = this.load();
    for (const [k, v] of Object.entries(s.inflight)) if (k.startsWith(prefix) && v.hash === hash) delete s.inflight[k];
    this.save(s);
  }

  /* --------------------------------- probe --------------------------------- */

  /**
   * How the attached policy treats what the wallet must do (accepted) and what
   * it must never do (rejected). Simulated by Coinbase: nothing is signed or
   * sent. One case is a known gap of Coinbase's rules, reported as such.
   */
  async probe(): Promise<{ name: string; want: 'accept' | 'reject' | 'gap'; got: string; ok: boolean }[]> {
    const me = await this.self();
    const tx = (to: Hex, value: bigint, data: Hex) => serializeEip1559({ chainId: CHAIN_ID, gas: 300_000n, to, value, data });
    const swap = (recipient: Hex) => swapData({ tokenIn: USDC, tokenOut: WETH, fee: POOL_FEE, recipient, amountIn: 1_000_000n, amountOutMinimum: 1n });
    const cases: { name: string; want: 'accept' | 'reject' | 'gap'; input: Record<string, unknown> }[] = [
      { name: 'approve the router (USDC)', want: 'accept', input: { operation: 'sendEvmTransaction', address: me, network: NETWORK, transaction: tx(USDC, 0n, approveData(ROUTER, MAX_UINT)) } },
      { name: 'swap paying the wallet', want: 'accept', input: { operation: 'sendEvmTransaction', address: me, network: NETWORK, transaction: tx(ROUTER, 0n, swap(me)) } },
      { name: 'wrap 0.01 ETH', want: 'accept', input: { operation: 'sendEvmTransaction', address: me, network: NETWORK, transaction: tx(WETH, 10_000_000_000_000_000n, depositData()) } },
      { name: "swap paying someone else (Coinbase can't see inside the router's struct: EYELINE's code always pays the wallet)", want: 'gap', input: { operation: 'sendEvmTransaction', address: me, network: NETWORK, transaction: tx(ROUTER, 0n, swap(SINK)) } },
      { name: 'approve someone else', want: 'reject', input: { operation: 'sendEvmTransaction', address: me, network: NETWORK, transaction: tx(USDC, 0n, approveData(SINK, 1n)) } },
      { name: 'transfer USDC out', want: 'reject', input: { operation: 'sendEvmTransaction', address: me, network: NETWORK, transaction: tx(USDC, 0n, transferData(SINK, 1n)) } },
      { name: 'pay 1 wei', want: 'reject', input: { operation: 'sendEvmTransaction', address: me, network: NETWORK, transaction: tx(SINK, 1n, '0x') } },
      { name: 'wrap 1 ETH (over the cap)', want: 'reject', input: { operation: 'sendEvmTransaction', address: me, network: NETWORK, transaction: tx(WETH, 1_000_000_000_000_000_000n, depositData()) } },
      { name: 'sign a message', want: 'reject', input: { operation: 'signEvmMessage', address: me, message: 'EYELINE policy probe' } },
      { name: 'sign a hash', want: 'reject', input: { operation: 'signEvmHash', address: me, hash: `0x${'11'.repeat(32)}` } },
    ];
    const out = [];
    for (const c of cases) {
      try {
        const r = await this.o.cdp.policies.simulate(c.input);
        out.push({ name: c.name, want: c.want, got: `${r.action} (${r.reason})`, ok: c.want === 'gap' || r.action === c.want });
      } catch (e) {
        out.push({ name: c.name, want: c.want, got: explainCdpError(e), ok: false });
      }
    }
    return out;
  }
}

/** One line that fits the lens (530 px); Coinbase's full explanation goes to the log. */
function explain(e: unknown, log?: (m: string) => void): string {
  const x = (e ?? {}) as { errorType?: string; statusCode?: number; name?: string; message?: string };
  if (!(x.errorType || x.statusCode || x.name === 'TimeoutError')) return x.message ?? String(e);
  const full = explainCdpError(e);
  log?.(`coinbase wallet: ${full}`);
  if (x.name === 'TimeoutError') return 'Coinbase did not answer: try again';
  if (/policy/.test(full)) return "refused by the wallet's Coinbase policy";
  if (x.statusCode === 402) return 'Coinbase free operations used up this month';
  if (x.statusCode === 429 || x.errorType === 'rate_limit_exceeded') return 'Coinbase rate limit: try again in a minute';
  return 'Coinbase error (details in the server log)';
}

/** The live ETH price for the CLI (Hyperliquid mainnet mid; a read, no key). The server passes its market service instead. */
export async function hyperliquidMid(symbol: string, fetchImpl?: typeof fetch): Promise<number | undefined> {
  const mids = await fetchJson<Record<string, string>>('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'allMids' }),
    timeoutMs: 8000,
    fetchImpl,
  });
  const v = Number(mids?.[symbol.toUpperCase()]);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

/** Attach the swaps-only policy to the trading wallet, creating it once (setup only). */
export async function ensureTraderPolicy(cdp: TraderCdp): Promise<{ id: string; created: boolean; address: Hex }> {
  const acct = await cdp.evm.getAccount({ name: TRADER_ACCOUNT });
  for (const name of [ACCOUNT_NAME, DEMO_ACCOUNT_NAME]) {
    const pin = await cdp.evm.getAccount({ name }).catch((e: unknown) => (isNotFound(e) ? null : Promise.reject(e)));
    if (pin && same(pin.address, acct.address)) throw new Error(`${TRADER_ACCOUNT} is the ${name} pin wallet: refused`);
  }
  for (const id of acct.policies ?? []) {
    const p = await cdp.policies.getPolicyById({ id });
    if (p.description === TRADER_POLICY) return { id, created: false, address: acct.address };
  }
  const policy = await cdp.policies.createPolicy({ policy: traderPolicy(), idempotencyKey: uuidKey('trader-policy', acct.address, 'v1-no-recipient') });
  await cdp.evm.updateAccount({ address: acct.address, update: { accountPolicy: policy.id }, idempotencyKey: uuidKey('trader-attach', acct.address, policy.id) });
  return { id: policy.id, created: true, address: acct.address };
}
