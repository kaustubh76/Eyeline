/**
 * Base Sepolia (a testnet) over public JSON-RPC: what the journal proof reads,
 * with no keys and no Coinbase account. An RPC is trusted only after it says it
 * is chain 84532; anything else (mainnet included) is refused, as with every
 * EYELINE venue.
 */
import { fetchJson } from '../http.js';

export const NETWORK = 'base-sepolia' as const;
export const CHAIN_ID = 84532;
/** Tried in order; `--rpc` (or a verifier's own node) replaces them. */
export const PUBLIC_RPCS = ['https://sepolia.base.org', 'https://base-sepolia-rpc.publicnode.com'];
const EXPLORER = 'https://sepolia.basescan.org';

export const txUrl = (hash: string) => `${EXPLORER}/tx/${hash}`;
export const addressUrl = (address: string) => `${EXPLORER}/address/${address}`;
export type Hex = `0x${string}`;

export interface RpcTx {
  hash: string;
  from: string;
  to: string | null;
  value: string;
  input: string;
  nonce: string;
  blockNumber: string | null;
  chainId?: string;
}
export interface RpcReceipt {
  status: string;
  blockNumber: string;
  gasUsed: string;
  effectiveGasPrice?: string;
  /** OP-stack chains also charge for posting the transaction to L1. */
  l1Fee?: string;
}
export interface RpcBlock {
  number: string;
  timestamp: string;
}

export interface Rpc {
  call<T>(method: string, params: unknown[]): Promise<T>;
}

export interface RpcOptions {
  urls?: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function publicRpc(o: RpcOptions = {}): Rpc {
  const urls = o.urls?.length ? o.urls : PUBLIC_RPCS;
  const checked = new Set<string>();
  let id = 0;
  const raw = async <T>(url: string, method: string, params: unknown[]): Promise<T> => {
    const body = await fetchJson<{ result?: T; error?: { message?: string } }>(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      timeoutMs: o.timeoutMs ?? 10_000,
      fetchImpl: o.fetchImpl,
    });
    if (body?.error) throw new Error(`${method}: ${body.error.message ?? 'RPC error'}`);
    return body?.result as T;
  };
  return {
    async call<T>(method: string, params: unknown[]): Promise<T> {
      let last: unknown;
      for (const url of urls) {
        try {
          if (!checked.has(url)) {
            const chain = Number(await raw<string>(url, 'eth_chainId', []));
            if (chain !== CHAIN_ID) throw new WrongChainError(`${new URL(url).host} is chain ${chain}, not Base Sepolia (${CHAIN_ID}): refused`);
            checked.add(url);
          }
          return await raw<T>(url, method, params);
        } catch (e) {
          if (e instanceof WrongChainError) throw e;
          last = e;
        }
      }
      throw last instanceof Error ? last : new Error(String(last));
    },
  };
}

class WrongChainError extends Error {}

/** Poll for a receipt; null when it has not been mined within `maxMs`. */
export async function waitForReceipt(
  rpc: Rpc,
  hash: string,
  o: { everyMs?: number; maxMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<RpcReceipt | null> {
  const now = o.now ?? Date.now;
  const every = o.everyMs ?? 2000;
  const until = now() + (o.maxMs ?? 90_000);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (;;) {
    const r = await rpc.call<RpcReceipt | null>('eth_getTransactionReceipt', [hash]).catch(() => null);
    if (r) return r;
    if (now() + every > until) return null;
    await sleep(every);
  }
}

export async function balanceOf(rpc: Rpc, address: string): Promise<bigint> {
  return BigInt(await rpc.call<string>('eth_getBalance', [address, 'latest']));
}

/** Transactions the address has sent that are mined (its next nonce). */
export async function sentCount(rpc: Rpc, address: string): Promise<number> {
  return Number(await rpc.call<string>('eth_getTransactionCount', [address, 'latest']));
}

/** What a mined transaction cost: L2 execution plus the L1 data fee. */
export function feeWei(r: RpcReceipt): bigint {
  return BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice ?? '0x0') + BigInt(r.l1Fee ?? '0x0');
}

/* ------------------------- EIP-1559 serialization ------------------------- */
// Only for Coinbase's policy simulation, which takes a serialized transaction. Nothing here is signed.

const bytes = (hex: string) => Buffer.from(hex.replace(/^0x/, '').replace(/^(.(..)*)$/, '0$1'), 'hex');
const uint = (n: bigint | number) => (BigInt(n) === 0n ? Buffer.alloc(0) : bytes(BigInt(n).toString(16)));
function rlpLength(len: number, short: number, long: number): Buffer {
  if (len < 56) return Buffer.from([short + len]);
  const l = uint(len);
  return Buffer.concat([Buffer.from([long + l.length]), l]);
}
type RlpItem = Buffer | RlpItem[];
function rlp(x: RlpItem): Buffer {
  if (Array.isArray(x)) {
    const payload = Buffer.concat(x.map(rlp));
    return Buffer.concat([rlpLength(payload.length, 0xc0, 0xf7), payload]);
  }
  if (x.length === 1 && x[0]! < 0x80) return x;
  return Buffer.concat([rlpLength(x.length, 0x80, 0xb7), x]);
}

export interface Eip1559Fields {
  chainId: number;
  nonce?: number;
  maxPriorityFeePerGas?: bigint;
  maxFeePerGas?: bigint;
  gas?: bigint;
  to: string;
  value: bigint;
  data: string;
}

/** `0x02 || rlp([chainId, nonce, maxPriorityFee, maxFee, gas, to, value, data, accessList])`, unsigned. */
export function serializeEip1559(t: Eip1559Fields): Hex {
  const fields = [uint(t.chainId), uint(t.nonce ?? 0), uint(t.maxPriorityFeePerGas ?? 0n), uint(t.maxFeePerGas ?? 0n), uint(t.gas ?? 0n), bytes(t.to), uint(t.value), bytes(t.data)];
  const body = rlp([...fields, []]);
  return `0x02${body.toString('hex')}`;
}

export const utf8Hex = (text: string): Hex => `0x${Buffer.from(text, 'utf8').toString('hex')}`;
export const hexUtf8 = (hex: string): string => Buffer.from(hex.replace(/^0x/, ''), 'hex').toString('utf8');

export function fmtEth(wei: bigint, digits = 6): string {
  const s = (Number(wei) / 1e18).toFixed(digits);
  return s.replace(/\.?0+$/, '') || '0';
}
