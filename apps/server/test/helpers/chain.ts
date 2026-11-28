import { createHash } from 'node:crypto';
import type { AnchorSink } from '../../src/anchor.js';
import { hexUtf8, utf8Hex, type Hex, type Rpc, type RpcBlock, type RpcReceipt, type RpcTx } from '../../src/integrations/base-sepolia.js';
import type { CdpLike } from '../../src/integrations/coinbase-wallet.js';

export const WALLET = '0x1111111111111111111111111111111111111111';
export const T0 = Date.parse('2026-11-27T10:00:00Z');

const timeout = () => Object.assign(new Error('sendTransaction timed out after 30 s'), { name: 'TimeoutError' });

/**
 * Base Sepolia in memory: a send "mines" at the chain's clock; the RPC answers
 * like a node. Like Coinbase: the same request (idempotency key) is the same
 * transaction, and a nonce, when given, must be the wallet's next one.
 * `fail.next` makes the next send time out before it reaches the chain, or
 * after it was mined (the dangerous one).
 */
export function fakeChain(address = WALLET) {
  const clock = { t: T0 };
  const txs = new Map<string, { tx: RpcTx; receipt: RpcReceipt | null; block: RpcBlock }>();
  const nonces = new Map<string, number>();
  const requests = new Map<string, string>();
  const fail: { next?: 'before' | 'after' } = {};
  let height = 1000;
  const mine = (from: string, to: string, input: string, o: { status?: string; value?: string } = {}) => {
    const nonce = nonces.get(from.toLowerCase()) ?? 0;
    nonces.set(from.toLowerCase(), nonce + 1);
    const hash = `0x${createHash('sha256').update(`${from}:${nonce}:${height}:${input}`).digest('hex')}`;
    const n = `0x${(height++).toString(16)}`;
    const block = { number: n, timestamp: `0x${Math.floor(clock.t / 1000).toString(16)}` };
    const tx: RpcTx = { hash, from, to, value: o.value ?? '0x0', input, nonce: `0x${nonce.toString(16)}`, blockNumber: n, chainId: '0x14a34' };
    txs.set(hash, { tx, receipt: { status: o.status ?? '0x1', blockNumber: n, gasUsed: '0x5a3c', effectiveGasPrice: '0xf4240' }, block });
    return hash;
  };
  /** What Coinbase does with a send: idempotent by key, nonce-checked when one is given. */
  const send = (from: string, text: string, o: { nonce?: number; key?: string } = {}): string => {
    const key = o.key ?? `${from.toLowerCase()}:${o.nonce ?? '-'}:${text}`;
    const known = requests.get(key);
    if (known) return known;
    if (fail.next === 'before') {
      fail.next = undefined;
      throw timeout();
    }
    const next = nonces.get(from.toLowerCase()) ?? 0;
    if (o.nonce !== undefined && o.nonce !== next) throw new Error(`nonce too ${o.nonce < next ? 'low' : 'high'}: the next one is ${next}`);
    const hash = mine(from, from, utf8Hex(text));
    requests.set(key, hash);
    if (fail.next === 'after') {
      fail.next = undefined;
      throw timeout();
    }
    return hash;
  };
  const calls: { text: string; nonce?: number }[] = [];
  /** The wallet's balance (0.01 ETH unless a test sets it) and the faucet claims made. */
  const gas = { balance: 10_000_000_000_000_000n, claims: 0 };
  const sink: AnchorSink = {
    async anchor(text: string, o: { nonce?: number } = {}) {
      calls.push({ text, nonce: o.nonce });
      return { tx: send(address, text, { nonce: o.nonce }), from: address };
    },
  };
  const rpc: Rpc = {
    async call<T>(method: string, params: unknown[]): Promise<T> {
      const p0 = params[0] as string;
      if (method === 'eth_getTransactionByHash') return (txs.get(p0)?.tx ?? null) as T;
      if (method === 'eth_getTransactionReceipt') return (txs.get(p0)?.receipt ?? null) as T;
      if (method === 'eth_getBlockByNumber') return [...txs.values()].find((x) => x.block.number === p0)!.block as T;
      if (method === 'eth_getTransactionCount') return `0x${(nonces.get(p0.toLowerCase()) ?? 0).toString(16)}` as T;
      if (method === 'eth_getBalance') return `0x${gas.balance.toString(16)}` as T;
      throw new Error(`unexpected ${method}`);
    },
  };
  /** Coinbase's idempotency window passed: a resend is a new request. */
  const forget = () => requests.clear();
  return { clock, sink, calls, rpc, txs, mine, send, nonces, fail, forget, gas };
}

export type FakeChain = ReturnType<typeof fakeChain>;

/** A CDP project: accounts by name, sends going to the fake chain (with the wallet's own idempotency key). */
export function fakeCdp(chain: FakeChain, accounts: Record<string, string>, o: { gate?: () => Promise<void> } = {}): CdpLike {
  const account = async ({ name }: { name: string }) => {
    const address = accounts[name];
    if (!address) throw Object.assign(new Error(`no account named ${name}`), { statusCode: 404, errorType: 'not_found' });
    return { address: address as Hex, name, policies: ['policy-1'] };
  };
  return {
    evm: {
      getAccount: account,
      getOrCreateAccount: account,
      async updateAccount() {
        throw new Error('not used here');
      },
      async sendTransaction(s) {
        await o.gate?.();
        return { transactionHash: chain.send(s.address, hexUtf8(s.transaction.data), { nonce: s.transaction.nonce, key: s.idempotencyKey }) as Hex };
      },
      async requestFaucet() {
        chain.gas.claims++;
        chain.gas.balance += 100_000_000_000_000n; // 0.0001 ETH, like Coinbase's faucet
        return { transactionHash: '0xfa' };
      },
    },
    policies: {
      async createPolicy() {
        throw new Error('not used here');
      },
      async getPolicyById() {
        throw new Error('not used here');
      },
      async simulate() {
        throw new Error('not used here');
      },
    },
  };
}
