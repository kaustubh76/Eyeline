import { describe, expect, it } from 'vitest';
import { publicRpc } from '../src/integrations/base-sepolia.js';

const A = 'https://a.example/';
const B = 'https://b.example/';
type Step = '429' | 'ok' | 'wrong';

/** Two public nodes answering from a script: rate-limited, fine, or on another chain. */
function nodes(plan: Record<string, Step[]>) {
  const hits: string[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    hits.push(`${new URL(String(url)).host} ${method}`);
    const step = plan[String(url)]?.shift() ?? 'ok';
    if (step === '429') return new Response('rate limited', { status: 429 });
    const result = method === 'eth_chainId' ? (step === 'wrong' ? '0x1' : '0x14a34') : '0x25';
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
  }) as typeof fetch;
  const waits: number[] = [];
  const rpc = publicRpc({ urls: [A, B], fetchImpl, sleep: async (ms) => void waits.push(ms) });
  return { rpc, hits, waits };
}

describe('Base Sepolia over public RPC', () => {
  it('a busy node is retried after a pause, with the other node tried in between', async () => {
    const n = nodes({ [A]: ['429', 'ok', 'ok'], [B]: ['429'] });
    expect(await n.rpc.call<string>('eth_getTransactionCount', ['0x1', 'latest'])).toBe('0x25');
    expect(n.hits).toEqual(['a.example eth_chainId', 'b.example eth_chainId', 'a.example eth_chainId', 'a.example eth_getTransactionCount']);
    expect(n.waits).toEqual([500]);
  });

  it('a node on another chain is refused at once, never retried (mainnet included)', async () => {
    const n = nodes({ [A]: ['wrong'] });
    await expect(n.rpc.call('eth_getTransactionCount', ['0x1', 'latest'])).rejects.toThrow(/a\.example is chain 1, not Base Sepolia \(84532\): refused/);
    expect(n.hits).toHaveLength(1);
    expect(n.waits).toEqual([]);
  });

  it('three rounds over every node, then the last error', async () => {
    const busy = (): Step[] => Array(9).fill('429') as Step[];
    const n = nodes({ [A]: busy(), [B]: busy() });
    await expect(n.rpc.call('eth_blockNumber', [])).rejects.toThrow(/b\.example\/: 429/);
    expect(n.hits).toHaveLength(6);
    expect(n.waits).toEqual([500, 1500]);
  });
});

/** A node taking JSON-RPC batches, with sepolia.base.org's 25-a-second limit refusing some calls once. */
function batchNode(o: { refuseOnce?: number[]; noBatches?: boolean } = {}) {
  const refuse = new Set(o.refuseOnce ?? []);
  const sizes: number[] = [];
  const singles: string[] = [];
  const answer = (c: { id: number; method: string; params: unknown[] }) => {
    if (c.method === 'eth_chainId') return { jsonrpc: '2.0', id: c.id, result: '0x14a34' };
    const p = c.params[0] as number;
    if (refuse.delete(p)) return { jsonrpc: '2.0', id: c.id, error: { code: -32007, message: '25/second request limit reached' } };
    return { jsonrpc: '2.0', id: c.id, result: `${c.method}:${p}` };
  };
  const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as unknown;
    if (Array.isArray(body)) {
      if (o.noBatches) return new Response('batch requests are not supported', { status: 400 });
      sizes.push(body.length);
      // Answers in any order, as nodes may.
      return new Response(JSON.stringify(body.map(answer).reverse()), { status: 200 });
    }
    const c = body as { id: number; method: string; params: unknown[] };
    if (c.method !== 'eth_chainId') singles.push(`${c.method}:${c.params[0]}`);
    return new Response(JSON.stringify(answer(c)), { status: 200 });
  }) as typeof fetch;
  let t = 0;
  const waits: number[] = [];
  const rpc = publicRpc({
    urls: [A],
    fetchImpl,
    now: () => t,
    sleep: async (ms) => {
      waits.push(ms);
      t += ms;
    },
  });
  return { rpc, sizes, singles, waits };
}

describe('JSON-RPC batches (what journal:proof reads anchors with)', () => {
  const calls = (n: number) => [...Array(n).keys()].map((i) => ({ method: 'eth_getTransactionByHash', params: [i] }));

  it('20 calls a batch, a second apart; calls refused for the rate limit are asked again; answers in order', async () => {
    const n = batchNode({ refuseOnce: [3, 17] });
    const out = await n.rpc.batch!<string>(calls(45));
    expect(out).toEqual([...Array(45).keys()].map((i) => `eth_getTransactionByHash:${i}`));
    expect(n.sizes).toEqual([20, 2, 20, 5]);
    expect(n.waits).toEqual([1000, 1000, 1000]);
  });

  it('a node that takes no batches is asked one call at a time', async () => {
    const n = batchNode({ noBatches: true });
    expect(await n.rpc.batch!<string>(calls(3))).toEqual(['eth_getTransactionByHash:0', 'eth_getTransactionByHash:1', 'eth_getTransactionByHash:2']);
    expect(n.singles).toEqual(['eth_getTransactionByHash:0', 'eth_getTransactionByHash:1', 'eth_getTransactionByHash:2']);
  });

  it('calls refused round after round fail the batch, with the reason', async () => {
    let batches = 0;
    const refusing = publicRpc({
      urls: [A],
      fetchImpl: (async (_u: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { id: number }[] | { id: number };
        if (!Array.isArray(body)) return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x14a34' }), { status: 200 }); // eth_chainId
        batches++;
        return new Response(JSON.stringify(body.map((c) => ({ jsonrpc: '2.0', id: c.id, error: { code: -32007, message: '25/second request limit reached' } }))), { status: 200 });
      }) as typeof fetch,
      now: () => 0,
      sleep: async () => undefined,
    });
    await expect(refusing.batch!(calls(2))).rejects.toThrow(/^eth_getTransactionByHash: 25\/second request limit reached$/);
    expect(batches).toBe(6);
  });
});
