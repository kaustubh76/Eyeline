import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BAND,
  CoinbaseWalletSpot,
  DAY_SENDS,
  ensureTraderPolicy,
  poolPrice,
  QUOTER,
  ROUTER,
  SEL,
  TRADER_ACCOUNT,
  TRADER_POLICY,
  traderPolicy,
  TRANSFER_TOPIC,
  USDC,
  WETH,
  type TraderCdp,
} from '../src/exchange/coinbase-spot.js';
import { RoutedExchange } from '../src/exchange/routed.js';
import type { Exchange, Fill } from '../src/exchange/types.js';
import type { Hex, Rpc, RpcReceipt } from '../src/integrations/base-sepolia.js';
import { ACCOUNT_NAME, DEMO_ACCOUNT_NAME } from '../src/integrations/coinbase-wallet.js';
import { Store } from '../src/store.js';

const ME = '0x00000000000000000000000000000000000000a1' as Hex;
const JOURNAL = '0x00000000000000000000000000000000000000c0' as Hex;
const DEMO = '0x00000000000000000000000000000000000000d0' as Hex;
const POOL = '0x0000000000000000000000000000000000000f00' as Hex;
const lc = (a: string) => a.toLowerCase();
const word = (v: bigint) => v.toString(16).padStart(64, '0');
const args = (data: string) => (data.slice(10).match(/.{64}/g) ?? []).map((w) => BigInt(`0x${w}`));
const addr = (w: bigint) => lc(`0x${w.toString(16).padStart(40, '0')}`);
const pad = (a: string) => `0x${lc(a).slice(2).padStart(64, '0')}`;

interface Send {
  address: Hex;
  network: string;
  to: Hex;
  value: bigint;
  data: Hex;
  key?: string;
}

/**
 * Base Sepolia and the trading wallet's Coinbase account, faked: two tokens, a
 * constant-product WETH/USDC pool (price = USDC / WETH reserves), receipts with
 * Transfer logs, and Coinbase's idempotency (same key, same body: same tx).
 */
function world(o: { usdc?: number; weth?: number; eth?: number; pool?: { weth: number; usdc: number }; mark?: number } = {}) {
  const bal = new Map<string, bigint>();
  const k = (t: string, a: string) => `${lc(t)}:${lc(a)}`;
  const get = (t: string, a: string) => bal.get(k(t, a)) ?? 0n;
  const put = (t: string, a: string, v: bigint) => bal.set(k(t, a), v);
  const allow = new Map<string, bigint>();
  put(USDC, ME, BigInt(Math.round((o.usdc ?? 20) * 1e6)));
  put(WETH, ME, BigInt(Math.round((o.weth ?? 0) * 1e18)));
  const st = {
    eth: BigInt(Math.round((o.eth ?? 0.1) * 1e18)),
    x: o.pool?.weth ?? 100,
    y: o.pool?.usdc ?? 165_000,
    mark: o.mark ?? 1650,
    now: Date.parse('2026-11-28T12:00:00Z'),
    /** Price move between the quote and the swap (multiplies the pool's USDC side). */
    shock: 1,
    timeoutAfterSend: false,
    mineLater: false,
  };
  const receipts = new Map<string, RpcReceipt & { logs: { address: string; topics: string[]; data: string }[] }>();
  const later: (() => void)[] = [];
  const sends: Send[] = [];
  const swaps: { tokenIn: string; recipient: string; amountIn: bigint; minOut: bigint }[] = [];
  const byKey = new Map<string, { hash: Hex; body: string }>();
  let n = 0;

  const quote = (tokenIn: string, amountIn: bigint) => {
    const kk = st.x * st.y;
    if (lc(tokenIn) === lc(USDC)) {
      const y2 = st.y + Number(amountIn) / 1e6;
      const x2 = kk / y2;
      return { out: BigInt(Math.floor((st.x - x2) * 0.9999 * 1e18)), x2, y2 };
    }
    const x2 = st.x + Number(amountIn) / 1e18;
    const y2 = kk / x2;
    return { out: BigInt(Math.floor((st.y - y2) * 0.9999 * 1e6)), x2, y2 };
  };
  const sqrtOf = (price: number) => BigInt(Math.round(2 ** 96 * Math.sqrt(1e12 / price)));

  const rpc: Rpc = {
    async call<T>(method: string, params: unknown[]): Promise<T> {
      if (method === 'eth_getBalance') return `0x${st.eth.toString(16)}` as T;
      if (method === 'eth_getTransactionReceipt') return (receipts.get(params[0] as string) ?? null) as T;
      if (method === 'eth_call') {
        const { to, data } = params[0] as { to: string; data: string };
        const sel = data.slice(0, 10);
        const a = args(data);
        if (sel === SEL.balanceOf) return `0x${word(get(to, addr(a[0]!)))}` as T;
        if (sel === SEL.allowance) return `0x${word(allow.get(`${lc(to)}:${addr(a[0]!)}:${addr(a[1]!)}`) ?? 0n)}` as T;
        if (lc(to) === lc(QUOTER) && sel === SEL.quoteExactInputSingle) {
          const q = quote(addr(a[0]!), a[2]!);
          return `0x${word(q.out)}${word(sqrtOf(q.y2 / q.x2))}${word(0n)}${word(90_000n)}` as T;
        }
        throw new Error(`unexpected eth_call ${to} ${sel}`);
      }
      throw new Error(`unexpected RPC ${method}`);
    },
  };

  const execute = (from: string, t: { to: Hex; value: bigint; data: Hex }) => {
    const ok = (logs: { address: string; topics: string[]; data: string }[] = []) => ({ status: '0x1', blockNumber: '0x10', gasUsed: '0x5208', logs });
    const bad = { status: '0x0', blockNumber: '0x10', gasUsed: '0x5208', logs: [] };
    const sel = t.data.slice(0, 10);
    const a = args(t.data);
    if ((lc(t.to) === lc(USDC) || lc(t.to) === lc(WETH)) && sel === SEL.approve) {
      allow.set(`${lc(t.to)}:${lc(from)}:${addr(a[0]!)}`, a[1]!);
      return ok();
    }
    if (lc(t.to) === lc(WETH) && sel === SEL.deposit) {
      st.eth -= t.value;
      put(WETH, from, get(WETH, from) + t.value);
      return ok();
    }
    if (lc(t.to) === lc(ROUTER) && sel === SEL.exactInputSingle) {
      const [tokenIn, tokenOut, , recipient, amountIn, minOut] = [addr(a[0]!), addr(a[1]!), a[2], addr(a[3]!), a[4]!, a[5]!];
      st.y *= st.shock;
      const q = quote(tokenIn, amountIn);
      if ((allow.get(`${tokenIn}:${lc(from)}:${lc(ROUTER)}`) ?? 0n) < amountIn || get(tokenIn, from) < amountIn || q.out < minOut) return bad;
      put(tokenIn, from, get(tokenIn, from) - amountIn);
      put(tokenOut, recipient, get(tokenOut, recipient) + q.out);
      st.x = q.x2;
      st.y = q.y2;
      swaps.push({ tokenIn, recipient, amountIn, minOut });
      return ok([
        { address: tokenIn, topics: [TRANSFER_TOPIC, pad(from), pad(POOL)], data: `0x${word(amountIn)}` },
        { address: tokenOut, topics: [TRANSFER_TOPIC, pad(POOL), pad(recipient)], data: `0x${word(q.out)}` },
      ]);
    }
    return bad;
  };

  const accounts: Record<string, { address: Hex; policies?: string[] }> = {
    [TRADER_ACCOUNT]: { address: ME, policies: ['pol-t'] },
    [ACCOUNT_NAME]: { address: JOURNAL, policies: ['pol-j'] },
    [DEMO_ACCOUNT_NAME]: { address: DEMO, policies: ['pol-d'] },
  };
  const policies: Record<string, { id: string; description: string; scope: string; rules: unknown[] }> = {
    'pol-t': { id: 'pol-t', description: TRADER_POLICY, scope: 'account', rules: [] },
    'pol-j': { id: 'pol-j', description: 'EYELINE journal anchors only', scope: 'account', rules: [] },
  };
  const created: unknown[] = [];
  const cdp: TraderCdp = {
    evm: {
      async getAccount({ name }) {
        const a = accounts[name];
        if (!a) throw Object.assign(new Error('account not found'), { errorType: 'not_found', statusCode: 404 });
        return { ...a, name };
      },
      async updateAccount({ address, update }) {
        const a = Object.values(accounts).find((x) => x.address === address)!;
        a.policies = [update.accountPolicy!];
        return a;
      },
      async sendTransaction({ address, network, transaction, idempotencyKey }) {
        sends.push({ address, network, ...transaction, key: idempotencyKey });
        const body = JSON.stringify({ address, network, to: transaction.to, value: String(transaction.value), data: transaction.data });
        const seen = idempotencyKey ? byKey.get(idempotencyKey) : undefined;
        if (seen) {
          if (seen.body !== body) throw Object.assign(new Error('different body'), { errorType: 'idempotency_error' });
          return { transactionHash: seen.hash };
        }
        const hash = `0x${(++n).toString(16).padStart(64, '0')}` as Hex;
        if (idempotencyKey) byKey.set(idempotencyKey, { hash, body });
        const mine = () => receipts.set(hash, execute(address, transaction) as never);
        if (st.mineLater) later.push(mine);
        else mine();
        if (st.timeoutAfterSend) {
          st.timeoutAfterSend = false;
          throw Object.assign(new Error('sendTransaction timed out after 30 s'), { name: 'TimeoutError' });
        }
        return { transactionHash: hash };
      },
    },
    policies: {
      async createPolicy({ policy }) {
        created.push(policy);
        const id = `pol-${created.length}-new`;
        policies[id] = { id, description: policy.description, scope: policy.scope, rules: policy.rules };
        return policies[id]!;
      },
      async getPolicyById({ id }) {
        return policies[id] ?? { id, description: '', scope: 'account', rules: [] };
      },
      async simulate() {
        return { action: 'accept', reason: 'fake' };
      },
    },
  };

  const store = new Store(mkdtempSync(join(tmpdir(), 'eyeline-cb-')));
  const logs: string[] = [];
  const venue = (max = 5, autoAlign = true) =>
    new CoinbaseWalletSpot({ cdp, rpc, store, markOf: async () => st.mark, maxNotionalUsd: max, receiptMs: 0, now: () => st.now, log: (m) => logs.push(m), autoAlign });
  return {
    st,
    rpc,
    cdp,
    store,
    venue,
    sends,
    swaps,
    created,
    accounts,
    logs,
    weth: () => Number(get(WETH, ME)) / 1e18,
    usdc: () => Number(get(USDC, ME)) / 1e6,
    poolPx: () => st.y / st.x,
    mineAll: () => later.splice(0).forEach((m) => m()),
  };
}

const swapSends = (w: ReturnType<typeof world>) => w.sends.filter((s) => lc(s.to) === lc(ROUTER));

describe('the Coinbase trading wallet (Base Sepolia swaps)', () => {
  it('sends only from eyeline-trader, on Base Sepolia, to the router or a token, 0 ETH; every swap pays the wallet', async () => {
    const w = world();
    const v = w.venue();
    expect((await v.open('ETH', 'long', 5, 1600, { clientOrderId: 'c1' })).ok).toBe(true);
    expect((await v.reduce('ETH', 0.5, { clientOrderId: 'c2' })).ok).toBe(true);
    expect((await v.reduce('ETH', 1, { clientOrderId: 'c3' })).ok).toBe(true);
    expect(w.sends.length).toBe(5); // approve USDC, buy, approve WETH, trim, close
    for (const s of w.sends) {
      expect(s.address).toBe(ME);
      expect(s.network).toBe('base-sepolia');
      expect([lc(ROUTER), lc(USDC), lc(WETH)]).toContain(lc(s.to));
      expect(s.value).toBe(0n);
      expect(s.key).toMatch(/^[0-9a-f-]{36}$/);
    }
    for (const s of w.sends.filter((x) => x.data.startsWith(SEL.approve))) expect(addr(args(s.data)[0]!)).toBe(lc(ROUTER));
    expect(w.swaps.map((s) => s.recipient)).toEqual([lc(ME), lc(ME), lc(ME)]);
    expect([JOURNAL, DEMO].some((a) => w.sends.some((s) => s.address === a))).toBe(false);
  });

  it('buys at the pool, books the fill from the receipt (not the quote), links the transaction', async () => {
    const w = world();
    const f = await w.venue().open('ETH', 'long', 5, 1600, { clientOrderId: 'buy-1' });
    expect(f).toMatchObject({ ok: true, symbol: 'ETH', side: 'BUY', label: 'Coinbase wallet', venue: 'Coinbase wallet, Base Sepolia testnet', notionalUsd: 5, leverage: 1 });
    expect(f.qty).toBeCloseTo(5 / 1650, 5);
    expect(f.avgPrice!).toBeGreaterThan(1650);
    expect(f.avgPrice!).toBeLessThan(1651);
    expect(f.tx?.url).toBe(`https://sepolia.basescan.org/tx/${f.tx?.hash}`);
    expect(f.orderId).toBe(f.tx?.hash);
    expect(f.stop).toMatchObject({ requested: 1600, placed: true, note: 'EYELINE watches it' });
    expect(w.usdc()).toBeCloseTo(15, 6);
    expect(w.weth()).toBeCloseTo(f.qty, 6);
    // the slippage floor: 99% of the quote
    const s = w.swaps[0]!;
    expect(Number(s.minOut) / 1e18).toBeCloseTo(f.qty * 0.99, 5);
    const [p] = await w.venue().getPositions();
    expect(p).toMatchObject({ symbol: 'ETH', side: 'long', leverage: 1 });
    expect(p!.entry).toBeCloseTo(f.avgPrice!, 0);
  });

  it(`with auto-fix off, refuses a pool more than ${BAND * 100}% off the live market, and sends nothing`, async () => {
    const w = world({ mark: 1500 }); // pool at 1,650: +10%
    const f = await w.venue(5, false).open('ETH', 'long', 5, undefined, { clientOrderId: 'off' });
    expect(f.ok).toBe(false);
    expect(f.error).toBe('pool +10.0% off the market: npm run trader:align');
    expect(w.logs).toContain('coinbase wallet: ETH pool 1,650 vs market 1,500 (+10.0%): not sent - npm run trader:align');
    expect(w.sends).toEqual([]);
  });

  it('refuses shorts and coins Base Sepolia has no pool for, and other venues trade them', async () => {
    const w = world();
    const v = w.venue();
    expect((await v.open('SOL', 'long', 5)).error).toBe('SOL: only ETH trades from the Coinbase wallet');
    expect((await v.open('ETH', 'short', 5)).error).toMatch(/can't short/);
    expect(w.sends).toEqual([]);
    expect(v.trades('eth')).toBe(true);
    expect(v.trades('SOL')).toBe(false);
  });

  it('caps a buy at COINBASE_MAX_USD and at the USDC in the wallet', async () => {
    const w = world({ usdc: 3.5 });
    expect((await w.venue(5).open('ETH', 'long', 100, undefined, { clientOrderId: 'a' })).notionalUsd).toBe(3.5);
    const w2 = world({ usdc: 50 });
    expect((await w2.venue(5).open('ETH', 'long', 100, undefined, { clientOrderId: 'b' })).notionalUsd).toBe(5);
    const w3 = world({ usdc: 0.4 });
    expect((await w3.venue().open('ETH', 'long', 5)).error).toMatch(/only 0\.40 test USDC/);
  });

  it('a trim sells that fraction; a close sells all and drops the stop', async () => {
    const w = world();
    const v = w.venue();
    const buy = await v.open('ETH', 'long', 5, 1600, { clientOrderId: 'o' });
    const trim = await v.reduce('ETH', 0.5, { clientOrderId: 't' });
    expect(trim).toMatchObject({ ok: true, side: 'SELL', label: 'Coinbase wallet' });
    expect(trim.qty).toBeCloseTo(buy.qty / 2, 5);
    expect(w.weth()).toBeCloseTo(buy.qty / 2, 5);
    const state = () => JSON.parse(readFileSync(w.store.path('coinbase-trader.json'), 'utf8'));
    expect(state().stops).toEqual({ ETH: 1600 });
    const close = await v.reduce('ETH', 1, { clientOrderId: 'c' });
    expect(close.ok).toBe(true);
    expect(w.weth()).toBe(0);
    expect(state().stops).toEqual({});
    expect(await v.getPositions()).toEqual([]);
    expect((await v.reduce('ETH', 1, { clientOrderId: 'again' })).error).toMatch(/nothing to sell/);
  });

  it('a stop the market crosses is sold when EYELINE next reads the book', async () => {
    const w = world();
    const v = w.venue();
    await v.open('ETH', 'long', 5, 1600, { clientOrderId: 'o' });
    w.st.mark = 1640;
    expect(await v.getPositions()).toHaveLength(1); // above the stop: kept
    expect(w.swaps).toHaveLength(1);
    w.st.mark = 1595;
    w.st.y *= 1595 / 1650; // the pool follows the market
    expect(await v.getPositions()).toEqual([]);
    expect(w.swaps).toHaveLength(2);
    expect(w.logs.some((l) => /ETH stop 1,600 crossed at 1,595: sold/.test(l))).toBe(true);
    expect(await v.selfCheck()).toMatchObject({ ok: true }); // a self-check never sells
  });

  it("the server's stop watch sells a crossed stop on its own, and reads nothing while no stop is set", async () => {
    const w = world();
    const v = w.venue();
    let reads = 0;
    const call = w.rpc.call.bind(w.rpc);
    w.rpc.call = (async (m: string, p: unknown[]) => (reads++, call(m, p))) as typeof w.rpc.call;
    await v.watchStops();
    expect(reads).toBe(0); // no stop: no RPC, no Coinbase
    await v.open('ETH', 'long', 5, 1600, { clientOrderId: 'o' });
    w.st.mark = 1620;
    await v.watchStops();
    expect(w.swaps).toHaveLength(1); // above the stop: kept
    w.st.mark = 1590;
    w.st.y *= 1590 / 1650;
    await v.watchStops();
    expect(w.swaps).toHaveLength(2);
    expect(w.weth()).toBe(0);
    reads = 0;
    await v.watchStops();
    expect(reads).toBe(0); // the stop is gone with the position
  });

  it('a stop above the market is refused, the buy still fills', async () => {
    const w = world();
    const f = await w.venue().open('ETH', 'long', 5, 1700, { clientOrderId: 'x' });
    expect(f.ok).toBe(true);
    expect(f.stop).toMatchObject({ placed: false, error: '1,700 is above the market' });
  });

  it('the same card twice is one swap', async () => {
    const w = world();
    const v = w.venue();
    const a = await v.open('ETH', 'long', 5, undefined, { clientOrderId: 'card-1' });
    const b = await w.venue().open('ETH', 'long', 5, undefined, { clientOrderId: 'card-1' }); // even after a restart
    expect(b).toEqual(a);
    expect(w.swaps).toHaveLength(1);
  });

  it('a timeout after Coinbase sent: the retry gets the same transaction, never a second swap', async () => {
    const w = world();
    const v = w.venue();
    w.st.timeoutAfterSend = true;
    w.sends.length = 0;
    // the approve goes through; the swap's send "times out" after Coinbase took it
    const approveFirst = await v.open('ETH', 'long', 5, undefined, { clientOrderId: 'slow' });
    expect(approveFirst.ok).toBe(false);
    expect(approveFirst.error).toBe('Coinbase did not answer: try again');
    expect(w.logs.some((l) => /Coinbase did not answer in time/.test(l))).toBe(true);
    w.st.timeoutAfterSend = true;
    const first = await v.open('ETH', 'long', 5, undefined, { clientOrderId: 'slow' });
    const retry = first.ok ? first : await v.open('ETH', 'long', 5, undefined, { clientOrderId: 'slow' });
    expect(retry.ok).toBe(true);
    expect(w.swaps).toHaveLength(1);
    const keys = swapSends(w).map((s) => s.key);
    expect(new Set(keys).size).toBe(1); // the resend carried the same key and body
  });

  it('a reverted swap changes nothing and says so', async () => {
    const w = world();
    const v = w.venue();
    w.st.shock = 1.1; // WETH 10% dearer between the quote and the swap: less out than amountOutMinimum
    const f = await v.open('ETH', 'long', 5, 1600, { clientOrderId: 'r' });
    expect(f.ok).toBe(false);
    expect(f.error).toMatch(/^swap reverted: nothing bought \(tx 0x/);
    expect(f.tx?.url).toContain('sepolia.basescan.org/tx/');
    expect(w.weth()).toBe(0);
    expect(await v.getPositions()).toEqual([]);
  });

  it('a swap not mined in time is booked before the next trade', async () => {
    const w = world();
    const v = w.venue();
    await v.open('ETH', 'long', 2, undefined, { clientOrderId: 'warm' }); // approval done
    w.st.mineLater = true;
    const slow = await v.open('ETH', 'long', 2, 1600, { clientOrderId: 'slow' });
    expect(slow.error).toMatch(/sent, not mined yet/);
    w.st.mineLater = false;
    w.mineAll();
    await v.open('ETH', 'long', 1, undefined, { clientOrderId: 'next' });
    const s = JSON.parse(readFileSync(w.store.path('coinbase-trader.json'), 'utf8'));
    expect(Object.keys(s.inflight)).toEqual([]);
    expect(s.fills['slow'].ok).toBe(true);
    expect(s.stops).toEqual({ ETH: 1600 }); // the slow order's stop survived
    expect(s.basis.ETH.cost).toBeCloseTo(5, 6);
  });

  it(`stops at ${DAY_SENDS} sends a day (the journal keeps its free Coinbase operations)`, async () => {
    const w = world();
    const at = new Date(w.st.now).toISOString();
    writeFileSync(w.store.path('coinbase-trader.json'), JSON.stringify({ v: 1, basis: {}, stops: {}, fills: {}, inflight: {}, approvals: {}, sends: Array.from({ length: DAY_SENDS }, () => ({ at, kind: 'buy' })) }));
    const f = await w.venue().open('ETH', 'long', 5);
    expect(f.error).toBe('wallet budget used: 30/30 sends today');
    expect(w.sends).toEqual([]);
    w.st.now += 86_400_000; // the next day
    expect((await w.venue().open('ETH', 'long', 5)).ok).toBe(true);
  });

  it('never trades from a pin wallet, and never without the swaps-only policy', async () => {
    const w = world();
    w.accounts[TRADER_ACCOUNT] = { address: JOURNAL, policies: ['pol-t'] };
    expect((await w.venue().open('ETH', 'long', 5)).error).toMatch(/eyeline-journal pin wallet: refused/);
    const w2 = world();
    w2.accounts[TRADER_ACCOUNT] = { address: ME, policies: [] };
    expect((await w2.venue().open('ETH', 'long', 5)).error).toBe('no swaps-only policy: npm run trader:setup');
    const check = await w2.venue().selfCheck();
    expect(check).toMatchObject({ ok: false, todo: expect.stringMatching(/trader:setup/) });
    expect([...w.sends, ...w2.sends]).toEqual([]);
  });

  it('the self-check reads only: balances, the pool against the market, the budget', async () => {
    const w = world({ mark: 1500 });
    const auto = await w.venue().selfCheck();
    expect(auto.lines[2]).toMatch(/\(\+10\.0% vs market 1,500\) -> the next ETH tap moves it back first$/);
    expect(auto.todo).toBeUndefined();
    const c = await w.venue(5, false).selfCheck();
    expect(c.ok).toBe(true);
    expect(c.lines[0]).toMatch(/^eyeline-trader 0x0000…00a1 on Base Sepolia \(testnet\) \| Coinbase policy: swaps only$/);
    expect(c.lines[1]).toBe('0.1 ETH gas, 20.00 USDC, 0.000000 WETH');
    expect(c.lines[2]).toMatch(/ETH pool \(Uniswap v3 0\.01%\): 1,650.* \(\+10\.0% vs market 1,500\) -> npm run trader:align/);
    expect(c.todo).toMatch(/trader:align/);
    expect(w.sends).toEqual([]);
  });

  it('align moves a high pool back to the market with one sell of wrapped test ETH', async () => {
    const w = world({ pool: { weth: 0.255, usdc: 545 }, mark: 1647, eth: 0.1, usdc: 20 }); // 2,137 vs 1,647
    const r = await w.venue().align();
    expect(r.before).toBeGreaterThan(2100);
    expect(Math.abs(w.poolPx() / 1647 - 1)).toBeLessThan(0.01);
    const kinds = w.sends.map((s) => (s.data.startsWith(SEL.deposit) ? 'wrap' : s.data.startsWith(SEL.approve) ? 'approve' : 'swap'));
    expect(kinds).toEqual(['wrap', 'approve', 'swap']);
    const wrap = w.sends[0]!;
    expect(lc(wrap.to)).toBe(lc(WETH));
    expect(wrap.value).toBeLessThanOrEqual(50_000_000_000_000_000n); // the policy's cap
    expect(w.usdc()).toBeGreaterThan(20);
    // and then a buy fills near the market
    const f = await w.venue().open('ETH', 'long', 2, undefined, { clientOrderId: 'after' });
    expect(Math.abs(f.avgPrice! / 1647 - 1)).toBeLessThan(BAND);
  });

  it('a tap on a drifted pool (+48%, as on Nov 29) moves it back with wrapped test ETH, then buys near the market', async () => {
    const w = world({ pool: { weth: 0.255, usdc: 618 }, mark: 1642, eth: 0.075, usdc: 65 }); // 2,424 vs 1,642
    const f = await w.venue().open('ETH', 'long', 5, undefined, { clientOrderId: 'tap' });
    expect(f.ok).toBe(true);
    expect(Math.abs(f.avgPrice! / 1642 - 1)).toBeLessThan(BAND);
    const kinds = w.sends.map((s) => (s.data.startsWith(SEL.deposit) ? 'wrap' : s.data.startsWith(SEL.approve) ? `approve ${lc(s.to) === lc(USDC) ? 'USDC' : 'WETH'}` : 'swap'));
    // 0.0548 WETH needed here: over the policy's 0.05 per wrap, so it takes two wraps
    expect(kinds.filter((k) => k !== 'wrap')).toEqual(['approve WETH', 'swap', 'approve USDC', 'swap']);
    const wraps = w.sends.filter((s) => s.data.startsWith(SEL.deposit));
    expect(wraps.length).toBe(2);
    expect(wraps.every((s) => s.value <= 50_000_000_000_000_000n)).toBe(true);
    expect(kinds.slice(0, 2)).toEqual(['wrap', 'wrap']);
    expect(w.swaps.map((s) => s.recipient)).toEqual([lc(ME), lc(ME)]);
    const [p] = await w.venue().getPositions();
    expect(p!.size).toBeCloseTo(f.qty, 6); // the fix left no WETH behind in the position
    expect(w.logs.some((l) => /ETH pool 2,4\d\d vs market 1,642 \(\+4\d\.\d%\): moving it back before the trade/.test(l))).toBe(true);
  });

  it("moving the pool never sells your position: a trim after a drift sells half of what you hold", async () => {
    const w = world({ pool: { weth: 0.5, usdc: 825 }, mark: 1650 });
    const v = w.venue();
    const buy = await v.open('ETH', 'long', 5, undefined, { clientOrderId: 'b' });
    w.st.y *= 1.3; // a bot pushes the pool up 30%
    const trim = await v.reduce('ETH', 0.5, { clientOrderId: 't' });
    expect(trim.ok).toBe(true);
    expect(trim.qty).toBeCloseTo(buy.qty / 2, 5);
    const [p] = await v.getPositions();
    expect(p!.size).toBeCloseTo(buy.qty / 2, 5);
    expect(w.sends.some((s) => s.data.startsWith(SEL.deposit))).toBe(true); // it wrapped test ETH for the fix
  });

  it('a pool below the market is moved up with spare USDC; that WETH is pool stock, not your position', async () => {
    const w = world({ pool: { weth: 0.5, usdc: 825 }, mark: 1650, usdc: 200 });
    const v = w.venue();
    const a = await v.open('ETH', 'long', 5, undefined, { clientOrderId: 'a' });
    w.st.y *= 0.8; // the pool falls 20% under the market
    const b = await v.open('ETH', 'long', 5, undefined, { clientOrderId: 'b' });
    expect(b.ok).toBe(true);
    const state = JSON.parse(readFileSync(w.store.path('coinbase-trader.json'), 'utf8'));
    expect(BigInt(state.alignWeth)).toBeGreaterThan(0n);
    const [p] = await v.getPositions();
    expect(p!.size).toBeCloseTo(a.qty + b.qty, 5);
    expect((await v.selfCheck()).lines[1]).toMatch(/of it pool stock\)$/);
    // the next fix down sells that stock before wrapping any test ETH
    w.st.y *= 1.4;
    await v.reduce('ETH', 1, { clientOrderId: 'c' });
    const after = JSON.parse(readFileSync(w.store.path('coinbase-trader.json'), 'utf8'));
    expect(BigInt(after.alignWeth)).toBeLessThan(BigInt(state.alignWeth));
    expect(await v.getPositions()).toEqual([]);
  });

  it('no fix is started without budget room for all of it: the tap is refused, nothing sent', async () => {
    const w = world({ pool: { weth: 0.255, usdc: 618 }, mark: 1642 });
    const at = new Date(w.st.now).toISOString();
    writeFileSync(w.store.path('coinbase-trader.json'), JSON.stringify({ v: 1, basis: {}, stops: {}, fills: {}, inflight: {}, approvals: {}, sends: Array.from({ length: DAY_SENDS - 3 }, () => ({ at, kind: 'buy' })) }));
    const f = await w.venue().open('ETH', 'long', 5, undefined, { clientOrderId: 'x' });
    expect(f.error).toMatch(/^pool \+4\d\.\d% off the market: npm run trader:align$/);
    expect(w.sends).toEqual([]);
    expect(w.logs.some((l) => /budget has no room to move it/.test(l))).toBe(true);
  });

  it('poolPrice reads USDC per WETH from sqrtPriceX96 (token0 USDC, token1 WETH)', () => {
    // block 64,717,260: the 0.01% pool
    expect(poolPrice(1713621226351429335767312310083978n)).toBeCloseTo(2137.62, 1);
  });
});

it('every error the wallet puts on the lens fits one 530 px line', async () => {
  const { getTextWidth } = await import('@evenrealities/pretext');
  const w = world({ mark: 1500, usdc: 0.4 });
  const v = w.venue(5, false);
  const errors = [
    (await v.open('SOL', 'long', 5)).error,
    (await v.open('ETH', 'short', 5)).error,
    (await v.open('ETH', 'long', 5)).error,
    (await v.reduce('ETH', 1)).error,
  ];
  w.st.mark = 1650;
  errors.push((await v.open('ETH', 'long', 5)).error);
  for (const e of errors) {
    expect(e).toBeTruthy();
    expect(getTextWidth(e!), e).toBeLessThanOrEqual(530);
  }
});

describe('the trading wallet policy', () => {
  it('lets it swap on Base Sepolia only: the router, approvals of the router, a capped wrap; no signatures', () => {
    const p = traderPolicy();
    expect(p).toMatchObject({ scope: 'account', description: TRADER_POLICY });
    expect(TRADER_POLICY).toMatch(/^[A-Za-z0-9 ,.]{1,50}$/);
    const accepts = p.rules.filter((r) => r.action === 'accept');
    expect(accepts.every((r) => r.operation === 'sendEvmTransaction')).toBe(true);
    for (const r of accepts) {
      const c = (r as { criteria: { type: string; networks?: string[]; addresses?: string[] }[] }).criteria;
      expect(c.find((x) => x.type === 'evmNetwork')?.networks).toEqual(['base-sepolia']);
      expect(c.find((x) => x.type === 'evmAddress')!.addresses!.every((a) => [ROUTER, USDC, WETH].includes(a as Hex))).toBe(true);
      expect(c.some((x) => x.type === 'evmData')).toBe(true);
    }
    expect(JSON.stringify(accepts)).toContain(`"value":"${ROUTER}"`); // approve: spender == router
    expect(p.rules.filter((r) => r.action === 'reject').map((r) => r.operation)).toEqual(['signEvmTransaction', 'signEvmMessage', 'signEvmHash', 'signEvmTypedData']);
  });

  it('setup attaches it once', async () => {
    const w = world();
    w.accounts[TRADER_ACCOUNT] = { address: ME, policies: [] };
    const a = await ensureTraderPolicy(w.cdp);
    expect(a).toMatchObject({ created: true, address: ME });
    expect(w.created).toHaveLength(1);
    expect(w.accounts[TRADER_ACCOUNT]!.policies).toEqual([a.id]);
    expect(await ensureTraderPolicy(w.cdp)).toMatchObject({ created: false, id: a.id });
    expect(w.created).toHaveLength(1);
  });
});

describe('routing: ETH from the Coinbase wallet, the rest on the paper venue', () => {
  function paper(): Exchange & { calls: string[] } {
    const calls: string[] = [];
    const fill = (symbol: string, side: 'BUY' | 'SELL'): Fill => ({ ok: true, symbol, side, qty: 1, avgPrice: 73, venue: 'Hyperliquid paper, live mainnet book', orderId: 'HLP-1' });
    return {
      calls,
      venue: 'Hyperliquid paper, live mainnet book',
      label: 'HL paper',
      demo: false,
      paper: true,
      selfCheck: async () => ({ ok: true, lines: ['paper ok'] }),
      getPositions: async () => [
        { symbol: 'SOL', side: 'long', size: 2, entry: 73, mark: 73 },
        { symbol: 'ETH', side: 'long', size: 0.05, entry: 1700, mark: 1650 },
      ],
      getPosition: async (s) => (s === 'SOL' ? { symbol: 'SOL', side: 'long', size: 2, entry: 73, mark: 73 } : null),
      open: async (s) => (calls.push(`open ${s}`), fill(s, 'BUY')),
      reduce: async (s) => (calls.push(`reduce ${s}`), fill(s, 'SELL')),
    };
  }

  it('sends each coin to its venue and labels each fill', async () => {
    const w = world();
    const rest = paper();
    const ex = new RoutedExchange(w.venue(), rest);
    const sol = await ex.reduce('SOL', 0.5, { clientOrderId: 'a' });
    const eth = await ex.open('ETH', 'long', 100, 1600, { clientOrderId: 'b' });
    expect(rest.calls).toEqual(['reduce SOL']);
    expect(sol).toMatchObject({ ok: true, label: 'HL paper' });
    expect(eth).toMatchObject({ ok: true, label: 'Coinbase wallet', notionalUsd: 5 });
    expect(w.swaps).toHaveLength(1);
    expect(ex.termsFor('ETH')).toEqual({ label: 'Coinbase wallet', venue: 'Coinbase wallet, Base Sepolia testnet', maxNotionalUsd: 5, how: 'swap' });
    expect(ex.termsFor('SOL')).toEqual({ label: 'HL paper', venue: 'Hyperliquid paper, live mainnet book' });
    expect(ex.label).toBe('Coinbase wallet + HL paper');
  });

  it("merges the book: the wallet's ETH, the paper venue's other coins", async () => {
    const w = world();
    const ex = new RoutedExchange(w.venue(), paper());
    await ex.open('ETH', 'long', 5, undefined, { clientOrderId: 'e' });
    const book = await ex.getPositions();
    expect(book.map((p) => p.symbol)).toEqual(['ETH', 'SOL']);
    expect(book[0]!.size).toBeCloseTo(5 / 1650, 5); // the onchain one, not the paper 0.05
    expect((await ex.getPosition('SOL'))?.size).toBe(2);
  });
});
