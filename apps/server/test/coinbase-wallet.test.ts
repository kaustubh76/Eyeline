import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreatePolicyBodySchema } from '@coinbase/cdp-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { hexUtf8, publicRpc, serializeEip1559, utf8Hex, waitForReceipt, type Rpc } from '../src/integrations/base-sepolia.js';
import {
  anchorPolicy,
  coinbaseDoctor,
  CoinbaseWallet,
  DEMO_ACCOUNT_NAME,
  explainCdpError,
  POLICY_DESCRIPTION,
  SINK,
  uuidKey,
  walletEnv,
  type CdpAccount,
  type CdpLike,
  type CdpPolicy,
  type SimulationInput,
} from '../src/integrations/coinbase-wallet.js';
import { Journal } from '../src/journal.js';

const SELF = '0xAbC0000000000000000000000000000000000001' as const;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** viem's serializeTransaction of { type: eip1559, chainId: 84532, gas: 60000, to: 0x…dEaD, value: 1 } (checked against viem 2.58.8). */
const PAY_SINK = '0x02e283014a3480808082ea6094000000000000000000000000000000000000dead0180c0';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const apiError = (statusCode: number, errorType: string, errorMessage: string) => Object.assign(new Error(errorMessage), { name: 'APIError', statusCode, errorType, errorMessage });

/** A fake CDP project: one account by name, policies by id; every call is recorded. */
function fakeCdp(o: { account?: boolean; policies?: string[]; refuse?: (op: string) => unknown; simulate?: (input: SimulationInput) => { action: string; reason: string } } = {}) {
  const calls: { op: string; args: Record<string, unknown> }[] = [];
  let account: CdpAccount | null = o.account === false ? null : { address: SELF, name: 'eyeline-journal', policies: o.policies ?? [] };
  const policies = new Map<string, CdpPolicy>();
  const rec = (op: string, args: object) => {
    calls.push({ op, args: args as Record<string, unknown> });
    const err = o.refuse?.(op);
    if (err) throw err;
  };
  const cdp: CdpLike = {
    evm: {
      async getAccount(a) {
        rec('getAccount', a);
        if (!account) throw apiError(404, 'not_found', 'EVM account with the given name not found.');
        return account;
      },
      async getOrCreateAccount(a) {
        rec('getOrCreateAccount', a);
        account ??= { address: SELF, name: a.name, policies: [] };
        return account;
      },
      async updateAccount(a) {
        rec('updateAccount', a);
        account = { ...account!, policies: a.update.accountPolicy ? [a.update.accountPolicy] : [] };
        return account;
      },
      async sendTransaction(a) {
        rec('sendTransaction', a);
        return { transactionHash: `0x${'ab'.repeat(32)}` };
      },
      async requestFaucet(a) {
        rec('requestFaucet', a);
        return { transactionHash: '0xfa' };
      },
    },
    policies: {
      async createPolicy(a) {
        rec('createPolicy', a);
        const p = { id: `pol-${policies.size + 1}`, description: a.policy.description, scope: a.policy.scope, rules: a.policy.rules };
        policies.set(p.id, p);
        return p;
      },
      async getPolicyById(a) {
        rec('getPolicyById', a);
        return policies.get(a.id)!;
      },
      async simulate(a) {
        rec('simulate', a);
        return o.simulate?.(a) ?? { action: 'accept', reason: 'no_rule_for_operation' };
      },
    },
  };
  return { cdp, calls };
}

describe('CoinbaseWallet', () => {
  it('an anchor is a 0 ETH transaction to itself on Base Sepolia, with a stable UUID key', async () => {
    const { cdp, calls } = fakeCdp();
    const w = new CoinbaseWallet(cdp);
    const text = `eyeline-journal/1 2026-11-27:35:${'cd'.repeat(32)}`;
    expect(await w.anchor(text)).toEqual({ tx: `0x${'ab'.repeat(32)}`, from: SELF });
    await w.anchor(text);
    const sends = calls.filter((c) => c.op === 'sendTransaction').map((c) => c.args as { address: string; network: string; transaction: { to: string; value: bigint; data: string }; idempotencyKey: string });
    expect(sends[0]).toMatchObject({ address: SELF, network: 'base-sepolia', transaction: { to: SELF, value: 0n } });
    expect(hexUtf8(sends[0]!.transaction.data)).toBe(text);
    expect(sends[0]!.idempotencyKey).toMatch(UUID4);
    expect(sends[1]!.idempotencyKey).toBe(sends[0]!.idempotencyKey); // a retry, or a second process, is the same request
    expect(uuidKey('anchor', SELF, `${text} `)).not.toBe(sends[0]!.idempotencyKey);
  });

  it("the policy passes Coinbase's own schema: anchors only, no signatures", () => {
    const p = anchorPolicy(SELF);
    expect(() => CreatePolicyBodySchema.parse(p)).not.toThrow();
    expect(p.description).toBe(POLICY_DESCRIPTION);
    expect(p.rules.map((r) => `${r.action} ${r.operation}`)).toEqual([
      'accept sendEvmTransaction',
      'reject signEvmTransaction',
      'reject signEvmMessage',
      'reject signEvmHash',
      'reject signEvmTypedData',
    ]);
    expect(p.rules[0]).toMatchObject({
      criteria: [
        { type: 'evmNetwork', networks: ['base-sepolia'], operator: 'in' },
        { type: 'evmAddress', addresses: [SELF], operator: 'in' },
        { type: 'ethValue', ethValue: '0', operator: '<=' },
      ],
    });
  });

  it('creates and attaches the policy once, then finds it', async () => {
    const { cdp, calls } = fakeCdp();
    const w = new CoinbaseWallet(cdp);
    expect(await w.ensurePolicy()).toEqual({ id: 'pol-1', created: true });
    expect(await w.ensurePolicy()).toEqual({ id: 'pol-1', created: false });
    expect(calls.filter((c) => c.op === 'createPolicy')).toHaveLength(1);
    expect(calls.find((c) => c.op === 'updateAccount')!.args).toMatchObject({ address: SELF, update: { accountPolicy: 'pol-1' } });
  });

  it('the probe simulates: an anchor must be accepted, everything else rejected, and nothing is signed or sent', async () => {
    // Like the anchors-only policy: a send that pays the sink is rejected, signatures are rejected.
    const sink = SINK.slice(2).toLowerCase();
    const locked = fakeCdp({
      simulate: (i) =>
        i.operation === 'sendEvmTransaction' && !i.transaction.includes(sink) ? { action: 'accept', reason: 'rule_accepted' } : { action: 'reject', reason: i.operation === 'sendEvmTransaction' ? 'no_rule_matched' : 'rule_rejected' },
    });
    const p = await new CoinbaseWallet(locked.cdp).probe();
    expect(Object.values(p).map((r) => r.ok)).toEqual([true, true, true, true, true]);
    expect(p.payment.detail).toBe('reject (no_rule_matched)');
    expect(locked.calls.some((c) => c.op === 'sendTransaction')).toBe(false);
    const sims = locked.calls.filter((c) => c.op === 'simulate').map((c) => c.args as SimulationInput);
    expect(sims.map((s) => s.operation)).toEqual(['sendEvmTransaction', 'sendEvmTransaction', 'signEvmMessage', 'signEvmTypedData', 'signEvmHash']);
    expect(sims[1]).toEqual({ operation: 'sendEvmTransaction', address: SELF, network: 'base-sepolia', transaction: PAY_SINK });

    // No policy: everything is accepted by default, so all but the anchor are wrong.
    const open = await new CoinbaseWallet(fakeCdp().cdp).probe();
    expect(Object.entries(open).filter(([, r]) => !r.ok).map(([k]) => k)).toEqual(['payment', 'message', 'typedData', 'hash']);

    // A key that may not simulate: reported, not mistaken for a pass.
    const noScope = await new CoinbaseWallet(fakeCdp({ refuse: (op) => (op === 'simulate' ? apiError(401, 'unauthorized', 'Missing required scope: policies#manage') : undefined) }).cdp).probe();
    expect(noScope.anchor).toEqual({ ok: false, detail: expect.stringMatching(/lacks the policies#manage permission/) });
  });

  it('funds from the faucet by watching the balance', async () => {
    const { cdp, calls } = fakeCdp();
    const balances = [0n, 0n, 100_000_000_000_000n, 200_000_000_000_000n];
    const rpc: Rpc = { call: async <T>() => `0x${(balances.shift() ?? 200_000_000_000_000n).toString(16)}` as T };
    const bal = await new CoinbaseWallet(cdp).fund(rpc, { minWei: 150_000_000_000_000n, maxClaims: 3, sleep: async () => undefined, pollMs: 0 });
    expect(bal).toBe(200_000_000_000_000n);
    expect(calls.filter((c) => c.op === 'requestFaucet').map((c) => c.args)).toEqual([
      { address: SELF, network: 'base-sepolia', token: 'eth' },
      { address: SELF, network: 'base-sepolia', token: 'eth' },
    ]);
  });
});

describe('explainCdpError', () => {
  it('says what to do', () => {
    expect(explainCdpError(apiError(401, 'unauthorized', 'Unauthorized.'))).toMatch(/rejected the API key \(401\): check COINBASE_API_KEY_ID and COINBASE_API_SECRET, and that the key's IP allowlist/);
    expect(explainCdpError(apiError(401, 'unauthorized', 'Invalid wallet secret'))).toMatch(/rejected the wallet secret.*CDP_WALLET_SECRET/);
    expect(explainCdpError(apiError(403, 'policy_violation', 'Request rejected by policy'))).toMatch(/^refused by the wallet's Coinbase policy/);
    // Seen live: a key without the Non-custodial > Manage restriction. Not a policy refusal.
    expect(explainCdpError(apiError(401, 'unauthorized', 'Missing required scope: policies#manage, configure your API Key to have this scope via the CDP Portal.'))).toBe(
      'the API key lacks the policies#manage permission: in the CDP portal give the key API restrictions > Non-custodial > Manage (or use a key that has it), then run this again',
    );
    expect(explainCdpError(apiError(403, 'forbidden', 'Missing permission'))).toMatch(/lacks a permission \(403\)/);
    expect(explainCdpError(apiError(402, 'payment_method_required', 'Payment method required'))).toMatch(/5,000 free wallet operations are used up/);
    expect(explainCdpError(apiError(429, 'faucet_limit_exceeded', 'limit'))).toMatch(/faucet limit reached/);
    expect(explainCdpError(Object.assign(new Error('getAccount timed out after 30 s'), { name: 'TimeoutError' }))).toMatch(/did not answer in time/);
  });
});

describe('walletEnv', () => {
  it("uses Coinbase's CDP_* names first, then the COINBASE_* key", () => {
    expect(walletEnv({ COINBASE_API_KEY: 'k', COINBASE_API_SECRET: 's' })).toEqual({ keyId: 'k', keySecret: 's', walletSecret: undefined, anchorEveryMin: 15, anchor: 'journal', account: 'eyeline-journal', ipv4: false });
    // A key made in the portal now: a UUID id, plus the project it belongs to.
    const uuidKey = { COINBASE_API_KEY_ID: '0b1c2d3e-0000-4000-8000-000000000001', COINBASE_API_SECRET: 's', COINBASE_PROJECT_ID: '7f6e5d4c-0000-4000-8000-000000000002' };
    expect(walletEnv(uuidKey)).toMatchObject({ keyId: '0b1c2d3e-0000-4000-8000-000000000001', projectId: '7f6e5d4c-0000-4000-8000-000000000002' });
    expect(walletEnv({ ...uuidKey, COINBASE_API_KEY: 'organizations/o/apiKeys/old' }).keyId).toBe('0b1c2d3e-0000-4000-8000-000000000001');
    expect(walletEnv({ ...uuidKey, CDP_API_KEY_ID: 'cdp' }).keyId).toBe('cdp');
    expect(walletEnv({ CDP_API_KEY_ID: 'a', COINBASE_API_KEY: 'k', CDP_API_KEY_SECRET: 'b', COINBASE_API_SECRET: 's', CDP_WALLET_SECRET: 'w', JOURNAL_ANCHOR_MIN: '30' })).toMatchObject({
      keyId: 'a',
      keySecret: 'b',
      walletSecret: 'w',
      anchorEveryMin: 30,
    });
    expect(walletEnv({ JOURNAL_ANCHOR_MIN: '0' }).anchorEveryMin).toBe(15);
  });

  it('demo mode: the demo account, and a key of its own project when one is set', () => {
    const base = { COINBASE_API_KEY_ID: 'real', COINBASE_API_SECRET: 's', CDP_WALLET_SECRET: 'w' };
    expect(walletEnv(base)).toMatchObject({ anchor: 'journal', account: 'eyeline-journal', keyId: 'real' });
    expect(walletEnv({ ...base, JOURNAL_ANCHOR: 'demo' })).toMatchObject({ anchor: 'demo', account: 'eyeline-demo', keyId: 'real', walletSecret: 'w' });
    const own = { ...base, JOURNAL_ANCHOR: 'demo', DEMO_CDP_API_KEY_ID: 'demo-key', DEMO_CDP_API_KEY_SECRET: 'ds', DEMO_CDP_WALLET_SECRET: 'dw' };
    expect(walletEnv(own)).toMatchObject({ account: 'eyeline-demo', keyId: 'demo-key', keySecret: 'ds', walletSecret: 'dw' });
    // A demo project's key is never used for the journal itself.
    expect(walletEnv({ ...own, JOURNAL_ANCHOR: undefined })).toMatchObject({ account: 'eyeline-journal', keyId: 'real' });
    expect(walletEnv({ ...base, JOURNAL_ANCHOR: 'off' }).anchor).toBe('off');
    expect(walletEnv({ ...base, CDP_IPV4: '1' }).ipv4).toBe(true);
  });
});

describe('the demo wallet', () => {
  it('has a policy of its own, and the nonce is part of an anchor (and of its key)', async () => {
    const { cdp, calls } = fakeCdp();
    const demo = new CoinbaseWallet(cdp, DEMO_ACCOUNT_NAME);
    expect(demo.policyDescription).toBe('EYELINE demo anchors only');
    expect(CreatePolicyBodySchema.parse(anchorPolicy('0x00000000000000000000000000000000000000aa', demo.policyDescription))).toBeTruthy();
    const w = new CoinbaseWallet(cdp);
    await w.anchor('eyeline-journal/1 x', { nonce: 7 });
    await w.anchor('eyeline-journal/1 x', { nonce: 8 });
    await w.anchor('eyeline-journal/1 x', { nonce: 7 });
    const sends = calls.filter((c) => c.op === 'sendTransaction').map((c) => c.args as { transaction: { nonce?: number }; idempotencyKey: string });
    expect(sends.map((s) => s.transaction.nonce)).toEqual([7, 8, 7]);
    expect(sends[0]!.idempotencyKey).not.toBe(sends[1]!.idempotencyKey); // another nonce, another transaction
    expect(sends[0]!.idempotencyKey).toBe(sends[2]!.idempotencyKey); // the same request, the same transaction
  });
});

describe('coinbaseDoctor', () => {
  const env = { keyId: 'k', keySecret: 's', walletSecret: 'w', anchorEveryMin: 15 };
  const rpc: Rpc = { call: async <T>() => '0x5af3107a4000' as T }; // 0.0001 ETH
  const noWrites = (op: string) => (['getAccount', 'getPolicyById'].includes(op) ? undefined : new Error(`doctor must not call ${op}`));

  it('is optional without a key, and never creates the wallet', async () => {
    expect((await coinbaseDoctor('/nonexistent', { env: { anchorEveryMin: 15 } })).detail).toMatch(/^optional: pins the journal on Base Sepolia \(testnet\)/);
    const { cdp, calls } = fakeCdp({ account: false, refuse: noWrites });
    const r = await coinbaseDoctor('/nonexistent', { env, cdp, rpc });
    expect(r).toEqual({ ok: false, detail: 'key OK, no wallet yet -> npm run wallet:setup' });
    expect(calls.map((c) => c.op)).toEqual(['getAccount']);
  });

  it('shows the wallet, the last anchor and the budget; a stale journal is flagged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eyeline-doctor-'));
    dirs.push(dir);
    const t = Date.parse('2026-11-27T10:00:00Z');
    const e = new Journal(dir, () => t).append({ event: 'funding', actor: 'monitor' });
    writeFileSync(join(dir, 'anchors.jsonl'), `${JSON.stringify({ v: 1, at: '2026-11-27T10:01:00.000Z', tx: '0x01', from: SELF, heads: [{ day: '2026-11-27', seq: 1, head: e.hash }] })}\n`);
    const { cdp } = fakeCdp({ policies: ['pol-1'], refuse: noWrites });
    const fresh = await coinbaseDoctor(dir, { env, cdp, rpc, now: () => t + 6 * 60_000 });
    expect(fresh.detail).toBe('0xAbC0…0001 on Base Sepolia (testnet) | 0.0001 ETH | last anchor 5 min ago (2026-11-27 #1) | policy: anchors only | 1/1500 this month');
    expect(fresh.ok).toBe(true);
    const named = await coinbaseDoctor(dir, { env: { ...env, projectId: '7f6e5d4c-0000-4000-8000-000000000002' }, cdp, rpc, now: () => t + 6 * 60_000 });
    expect(named.detail).toMatch(/^0xAbC0…0001 on Base Sepolia \(testnet\), project 7f6e5d4c \|/);

    new Journal(dir, () => t + 60 * 60_000).append({ event: 'guard', actor: 'monitor' });
    const stale = await coinbaseDoctor(dir, { env, cdp, rpc, now: () => t + 61 * 60_000 });
    expect(stale.ok).toBe(false);
    expect(stale.detail).toMatch(/1 day\(s\) waiting -> is npm run journal:anchor -- --watch running\?/);
  });
});

describe('Base Sepolia RPC', () => {
  const answer = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });

  it('skips a dead RPC, and refuses one that is not Base Sepolia', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const { method } = JSON.parse(String(init?.body)) as { method: string };
      seen.push(`${new URL(url).host} ${method}`);
      if (url.includes('dead')) throw new Error('ECONNREFUSED');
      if (method === 'eth_chainId') return answer(url.includes('mainnet') ? '0x2105' : '0x14a34');
      return answer('0x2a');
    }) as unknown as typeof fetch;
    const rpc = publicRpc({ urls: ['https://dead.example', 'https://good.example'], fetchImpl });
    expect(await rpc.call('eth_blockNumber', [])).toBe('0x2a');
    expect(await rpc.call('eth_blockNumber', [])).toBe('0x2a');
    expect(seen.filter((s) => s.startsWith('good')).map((s) => s.split(' ')[1])).toEqual(['eth_chainId', 'eth_blockNumber', 'eth_blockNumber']); // chain checked once
    await expect(publicRpc({ urls: ['https://mainnet.example', 'https://good.example'], fetchImpl }).call('eth_blockNumber', [])).rejects.toThrow(/chain 8453, not Base Sepolia \(84532\): refused/);
  });

  it('serializes EIP-1559 transactions byte for byte like viem (for policy simulation; nothing is signed)', () => {
    expect(serializeEip1559({ chainId: 84532, gas: 60_000n, to: SINK, value: 1n, data: '0x' })).toBe(PAY_SINK);
    expect(serializeEip1559({ chainId: 84532, gas: 60_000n, to: '0xc05A91031e1F580071035573dbb0485B35CDF005', value: 0n, data: utf8Hex(`eyeline-journal/1 2026-01-01:1:${'0'.repeat(64)}`) })).toBe(
      '0x02f88283014a3480808082ea6094c05a91031e1f580071035573dbb0485b35cdf00580b85f6579656c696e652d6a6f75726e616c2f3120323032362d30312d30313a313a30303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030c0',
    );
  });

  it('gives up waiting for a receipt after maxMs', async () => {
    let t = 0;
    const rpc: Rpc = { call: async <T>() => null as T };
    expect(await waitForReceipt(rpc, '0x1', { everyMs: 1000, maxMs: 3000, now: () => t, sleep: async (ms) => void (t += ms) })).toBeNull();
    expect(t).toBe(3000);
  });
});
