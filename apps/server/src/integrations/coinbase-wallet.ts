/**
 * EYELINE's Coinbase wallet: a CDP server wallet with one job, pinning the
 * decision journal's heads on Base Sepolia (see ../anchor.ts).
 *
 * Testnet only: the network is fixed here, every RPC must say chain 84532, and
 * a Coinbase policy lets the wallet send nothing but 0 ETH to itself on Base
 * Sepolia and sign nothing else. The policy limits this server and the API key,
 * not the owner of the Coinbase account, who can detach it in the portal. The
 * journal proof therefore relies on the chain (every transaction the wallet
 * ever sent must be a listed anchor), not on the policy.
 */
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import { anchorsThisMonth, MONTHLY_BUDGET, pendingHeads, readAnchors, snapshotDays } from '../anchor.js';
import { balanceOf, CHAIN_ID, fmtEth, NETWORK, publicRpc, serializeEip1559, utf8Hex, type Hex, type Rpc } from './base-sepolia.js';

export const ACCOUNT_NAME = 'eyeline-journal';
/** The simulator's and the e2e runs' wallet: pins their throwaway journals, never the real one. */
export const DEMO_ACCOUNT_NAME = 'eyeline-demo';
/** Coinbase allows only letters, digits, spaces, commas and periods here (50 max). */
export const POLICY_DESCRIPTION = 'EYELINE journal anchors only';
export const DEMO_POLICY_DESCRIPTION = 'EYELINE demo anchors only';
/** A burn address: what the policy probe tries to pay, and the only contract typed data may name. */
export const SINK: Hex = '0x000000000000000000000000000000000000dEaD';
const CALL_TIMEOUT_MS = 30_000;

export interface WalletEnv {
  keyId?: string;
  keySecret?: string;
  walletSecret?: string;
  /** Informational (the SDK doesn't need it): shown so a key from another project stands out. */
  projectId?: string;
  anchorEveryMin: number;
  /**
   * JOURNAL_ANCHOR: `journal` (default) pins this server's journal with
   * eyeline-journal; `demo` pins a throwaway journal with eyeline-demo (demo
   * servers only, EYELINE_MOCK=1); `off`.
   */
  anchor: 'journal' | 'demo' | 'off';
  /** The CDP account `anchor` uses. */
  account: string;
  /** CDP_IPV4=1: IPv4 first for Coinbase (a key whose IP allowlist holds only IPv4). The CLI always does it. */
  ipv4: boolean;
}

/**
 * Coinbase's own CDP_* names first, then EYELINE's COINBASE_* names: the key id
 * (a UUID, `COINBASE_API_KEY_ID`) or an older key's full name (`COINBASE_API_KEY`,
 * `organizations/…/apiKeys/…`). In demo mode, DEMO_CDP_* (a key of a project of
 * its own) wins when set, so a demo server need not hold the real wallet's key.
 */
export function walletEnv(env: NodeJS.ProcessEnv = process.env): WalletEnv {
  const v = (k: string) => env[k]?.trim() || undefined;
  const every = Number(v('JOURNAL_ANCHOR_MIN') ?? 15);
  const mode = v('JOURNAL_ANCHOR')?.toLowerCase();
  const anchor = mode === 'demo' ? 'demo' : mode === 'off' || mode === '0' || mode === 'false' ? 'off' : 'journal';
  const own = anchor === 'demo' && Boolean(v('DEMO_CDP_API_KEY_ID'));
  return {
    keyId: own ? v('DEMO_CDP_API_KEY_ID') : (v('CDP_API_KEY_ID') ?? v('COINBASE_API_KEY_ID') ?? v('COINBASE_API_KEY')),
    keySecret: own ? v('DEMO_CDP_API_KEY_SECRET') : (v('CDP_API_KEY_SECRET') ?? v('COINBASE_API_SECRET')),
    walletSecret: own ? v('DEMO_CDP_WALLET_SECRET') : v('CDP_WALLET_SECRET'),
    projectId: own ? v('DEMO_CDP_PROJECT_ID') : (v('CDP_PROJECT_ID') ?? v('COINBASE_PROJECT_ID')),
    anchorEveryMin: Number.isFinite(every) && every >= 1 ? every : 15,
    anchor,
    account: anchor === 'demo' ? DEMO_ACCOUNT_NAME : ACCOUNT_NAME,
    ipv4: /^(1|true|yes)$/i.test(v('CDP_IPV4') ?? ''),
  };
}

/* ------------------------------ the SDK, narrowed ------------------------------ */

export interface CdpAccount {
  address: Hex;
  name?: string;
  policies?: string[];
}
export interface CdpPolicy {
  id: string;
  description?: string;
  scope: string;
  rules: unknown[];
}
/** The part of `CdpClient` EYELINE uses; tests pass a fake. */
export interface CdpLike {
  evm: {
    getAccount(o: { name: string }): Promise<CdpAccount>;
    getOrCreateAccount(o: { name: string }): Promise<CdpAccount>;
    updateAccount(o: { address: Hex; update: { accountPolicy?: string }; idempotencyKey?: string }): Promise<CdpAccount>;
    /** `nonce` is serialized into the transaction when given; Coinbase fills in what's missing. */
    sendTransaction(o: { address: Hex; network: typeof NETWORK; transaction: { to: Hex; value: bigint; data: Hex; nonce?: number }; idempotencyKey?: string }): Promise<{ transactionHash: Hex }>;
    requestFaucet(o: { address: string; network: typeof NETWORK; token: 'eth'; idempotencyKey?: string }): Promise<{ transactionHash: string }>;
  };
  policies: {
    createPolicy(o: { policy: ReturnType<typeof anchorPolicy>; idempotencyKey?: string }): Promise<CdpPolicy>;
    getPolicyById(o: { id: string }): Promise<CdpPolicy>;
    /** How the attached policies would treat an operation; signs and sends nothing. */
    simulate(o: SimulationInput): Promise<{ action: string; reason: string }>;
  };
}

export type SimulationInput =
  | { operation: 'sendEvmTransaction'; address: Hex; network: typeof NETWORK; transaction: Hex }
  | { operation: 'signEvmMessage'; address: Hex; message: string }
  | { operation: 'signEvmHash'; address: Hex; hash: Hex }
  | {
      operation: 'signEvmTypedData';
      address: Hex;
      domain: Record<string, unknown>;
      types: Record<string, { name: string; type: string }[]>;
      primaryType: string;
      message: Record<string, unknown>;
    };

/**
 * The real client. Loaded lazily, so the proof and the tests never need the SDK.
 * Process-wide side effects:
 * - With `ipv4` (the CLI always; the server only with CDP_IPV4=1): IPv4 first,
 *   and no racing to IPv6 after 250 ms. A key whose IP allowlist holds only this
 *   machine's IPv4 address (EYELINE's first key did) is answered 401 from IPv6,
 *   which api.cdp.coinbase.com also resolves to. The server leaves DNS alone by
 *   default: it would change every other connection too (speech, market data).
 * - The SDK's usage and error analytics (which send the key id to Coinbase) off.
 */
export async function realCdp(env: WalletEnv = walletEnv(), o: { ipv4?: boolean } = {}): Promise<CdpLike> {
  if (!env.keyId || !env.keySecret) throw new Error('no Coinbase API key: set COINBASE_API_KEY_ID and COINBASE_API_SECRET (or CDP_API_KEY_ID/SECRET)');
  if (o.ipv4 ?? env.ipv4) {
    dns.setDefaultResultOrder('ipv4first');
    net.setDefaultAutoSelectFamily(false);
  }
  process.env.DISABLE_CDP_USAGE_TRACKING = 'true';
  process.env.DISABLE_CDP_ERROR_REPORTING = 'true';
  const { CdpClient } = await import('@coinbase/cdp-sdk');
  const cdp = new CdpClient({ apiKeyId: env.keyId, apiKeySecret: env.keySecret, walletSecret: env.walletSecret });
  return { evm: withTimeouts(cdp.evm as unknown as CdpLike['evm']), policies: withTimeouts(cdp.policies as unknown as CdpLike['policies']) };
}

/** The SDK's HTTP client has no timeout; every write also carries an idempotency key, so a retry is safe. */
function withTimeouts<T extends object>(target: T, ms = CALL_TIMEOUT_MS): T {
  return new Proxy(target, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r) as unknown;
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Object.assign(new Error(`${String(p)} timed out after ${ms / 1000} s`), { name: 'TimeoutError' })), ms);
          Promise.resolve((v as (...a: unknown[]) => unknown).apply(t, args)).then(
            (x) => (clearTimeout(timer), resolve(x)),
            (e) => (clearTimeout(timer), reject(e)),
          );
        });
    },
  });
}

/* --------------------------------- policy --------------------------------- */

/**
 * Anchors only: send 0 ETH to itself on Base Sepolia, nothing else, and no raw
 * signatures of any kind (those could be broadcast somewhere else). Coinbase
 * rejects an operation that has rules when none of them match.
 */
export function anchorPolicy(self: Hex, description = POLICY_DESCRIPTION) {
  return {
    scope: 'account' as const,
    description,
    rules: [
      {
        action: 'accept' as const,
        operation: 'sendEvmTransaction' as const,
        criteria: [
          { type: 'evmNetwork' as const, networks: [NETWORK], operator: 'in' as const },
          { type: 'evmAddress' as const, addresses: [self], operator: 'in' as const },
          { type: 'ethValue' as const, ethValue: '0', operator: '<=' as const },
        ],
      },
      { action: 'reject' as const, operation: 'signEvmTransaction' as const, criteria: [{ type: 'ethValue' as const, ethValue: '0', operator: '>=' as const }] },
      { action: 'reject' as const, operation: 'signEvmMessage' as const, criteria: [{ type: 'evmMessage' as const, match: '(?s).*' }] },
      { action: 'reject' as const, operation: 'signEvmHash' as const },
      {
        action: 'reject' as const,
        operation: 'signEvmTypedData' as const,
        criteria: [{ type: 'evmTypedDataVerifyingContract' as const, addresses: [SINK], operator: 'not in' as const }],
      },
    ],
  };
}

/** A UUIDv4-shaped key derived from its parts (Coinbase wants UUIDs): the same anchor is the same request. */
export function uuidKey(...parts: (string | number)[]): string {
  const h = createHash('sha256').update(parts.join('\n')).digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), `4${h.slice(13, 16)}`, ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16) + h.slice(17, 20), h.slice(20, 32)].join('-');
}

/* --------------------------------- errors --------------------------------- */

interface CdpErrorish {
  name?: string;
  message?: string;
  statusCode?: number;
  errorType?: string;
  errorMessage?: string;
}

export function isNotFound(e: unknown): boolean {
  const x = e as CdpErrorish;
  return x?.errorType === 'not_found' || x?.statusCode === 404;
}

/** One line a person can act on. `APIError` isn't exported by the SDK, so this matches its fields. */
export function explainCdpError(e: unknown): string {
  const x = (e ?? {}) as CdpErrorish;
  const type = x.errorType ?? '';
  const status = x.statusCode ?? 0;
  const msg = (x.errorMessage ?? x.message ?? String(e)).replace(/\s+/g, ' ').trim();
  // Seen live: "Missing required scope: policies#manage, configure your API Key to have this scope via the CDP Portal."
  const scope = /missing required scope:?\s*([\w#:./-]+)/i.exec(msg);
  if (scope) return `the API key lacks the ${scope[1]!.replace(/[,.]$/, '')} permission: in the CDP portal give the key API restrictions > Non-custodial > Manage (or use a key that has it), then run this again`;
  if (type === 'policy_violation' || /rejected by .*polic|polic(y|ies) (violation|rejected)/i.test(msg)) return `refused by the wallet's Coinbase policy (${msg.slice(0, 120)})`;
  if (/wallet secret|wallet auth|x-wallet-auth/i.test(msg)) {
    return 'Coinbase rejected the wallet secret: generate a new one (portal.cdp.coinbase.com > Wallets > Non-custodial > Security, same project as the key) and set CDP_WALLET_SECRET';
  }
  if (type === 'unauthorized' || status === 401) return "Coinbase rejected the API key (401): check COINBASE_API_KEY_ID and COINBASE_API_SECRET, and that the key's IP allowlist (if it has one) holds this machine's IPv4 address";
  if (type === 'forbidden' || status === 403) return `the API key lacks a permission (403): ${msg.slice(0, 120)}`;
  if (type === 'payment_method_required' || type === 'payment_required' || status === 402) return "this month's 5,000 free wallet operations are used up (402)";
  if (type === 'faucet_limit_exceeded') return 'faucet limit reached (0.1 ETH per 24 h): try again later';
  if (type === 'rate_limit_exceeded' || status === 429) return 'rate limited by Coinbase (429): try again in a minute';
  if (type === 'idempotency_error') return `Coinbase saw this request before with different content: ${msg.slice(0, 120)}`;
  if (isNotFound(e)) return `not found at Coinbase: ${msg.slice(0, 120)}`;
  if (x.name === 'TimeoutError' || /timed out/i.test(msg)) return `Coinbase did not answer in time (${msg.slice(0, 80)})`;
  return `Coinbase: ${msg.slice(0, 160)}`;
}

/* --------------------------------- wallet --------------------------------- */

export interface ProbeResult {
  /** The policy treats it as it must: the anchor accepted, everything else rejected. */
  ok: boolean;
  detail: string;
}
export type Probe = Record<'anchor' | 'payment' | 'message' | 'typedData' | 'hash', ProbeResult>;

export class CoinbaseWallet {
  private self?: Hex;

  constructor(
    readonly cdp: CdpLike,
    readonly name = ACCOUNT_NAME,
  ) {}

  /** Each wallet's own anchors-only policy, found again by this description. */
  get policyDescription(): string {
    return this.name === DEMO_ACCOUNT_NAME ? DEMO_POLICY_DESCRIPTION : POLICY_DESCRIPTION;
  }

  /** The wallet's address; `create` makes it on first use (setup only). */
  async address(o: { create?: boolean } = {}): Promise<Hex> {
    if (this.self) return this.self;
    const a = o.create ? await this.cdp.evm.getOrCreateAccount({ name: this.name }) : await this.cdp.evm.getAccount({ name: this.name });
    this.self = a.address;
    return a.address;
  }

  /** Attach the anchors-only policy, creating it once. */
  async ensurePolicy(): Promise<{ id: string; created: boolean }> {
    const acct = await this.cdp.evm.getAccount({ name: this.name });
    this.self = acct.address;
    for (const id of acct.policies ?? []) {
      const p = await this.cdp.policies.getPolicyById({ id });
      if (p.description === this.policyDescription) return { id, created: false };
    }
    const p = await this.cdp.policies.createPolicy({ policy: anchorPolicy(acct.address, this.policyDescription), idempotencyKey: uuidKey('policy', acct.address) });
    await this.cdp.evm.updateAccount({ address: acct.address, update: { accountPolicy: p.id }, idempotencyKey: uuidKey('attach', acct.address, p.id) });
    return { id: p.id, created: true };
  }

  /**
   * Ask Coinbase how the policy treats an anchor (must be accepted) and what it
   * must stop: paying 1 wei elsewhere, and signing a message, typed data or a
   * raw hash (must be rejected). Simulated: nothing is signed or sent, so it is
   * safe at any balance and never adds a transaction to the wallet's history.
   */
  async probe(): Promise<Probe> {
    const self = await this.address();
    const sim = async (want: 'accept' | 'reject', input: SimulationInput): Promise<ProbeResult> => {
      try {
        const r = await this.cdp.policies.simulate(input);
        return { ok: r.action === want, detail: `${r.action} (${r.reason})` };
      } catch (e) {
        return { ok: false, detail: explainCdpError(e) };
      }
    };
    const tx = (to: Hex, value: bigint, data: Hex) => serializeEip1559({ chainId: CHAIN_ID, gas: 60_000n, to, value, data });
    return {
      anchor: await sim('accept', { operation: 'sendEvmTransaction', address: self, network: NETWORK, transaction: tx(self, 0n, utf8Hex(`eyeline-journal/1 2026-01-01:1:${'0'.repeat(64)}`)) }),
      payment: await sim('reject', { operation: 'sendEvmTransaction', address: self, network: NETWORK, transaction: tx(SINK, 1n, '0x') }),
      message: await sim('reject', { operation: 'signEvmMessage', address: self, message: 'EYELINE policy probe' }),
      typedData: await sim('reject', {
        operation: 'signEvmTypedData',
        address: self,
        domain: { name: 'EYELINE probe', version: '1', chainId: CHAIN_ID, verifyingContract: '0x0000000000000000000000000000000000000001' },
        types: {
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' },
          ],
          Probe: [{ name: 'note', type: 'string' }],
        },
        primaryType: 'Probe',
        message: { note: 'policy probe' },
      }),
      hash: await sim('reject', { operation: 'signEvmHash', address: self, hash: `0x${'11'.repeat(32)}` }),
    };
  }

  /** Claim faucet ETH until the balance reaches `minWei` (at most `maxClaims`); polls the balance, not the faucet's hash. */
  async fund(rpc: Rpc, o: { minWei: bigint; maxClaims: number; log?: (m: string) => void; sleep?: (ms: number) => Promise<void>; pollMs?: number }): Promise<bigint> {
    const self = await this.address();
    const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let bal = await balanceOf(rpc, self);
    for (let i = 0; i < o.maxClaims && bal < o.minWei; i++) {
      await this.cdp.evm.requestFaucet({ address: self, network: NETWORK, token: 'eth' });
      const before = bal;
      for (let t = 0; t < 30 && bal <= before; t++) {
        await sleep(o.pollMs ?? 3000);
        bal = await balanceOf(rpc, self);
      }
      o.log?.(`faucet claim ${i + 1}: balance ${fmtEth(bal)} ETH`);
    }
    return bal;
  }

  /**
   * Pin `text` on Base Sepolia: a 0 ETH transaction to itself carrying the text.
   * With `nonce`, the transaction can only be the wallet's transaction number
   * `nonce`: a second send of anything else with it fails on chain. The nonce
   * is part of the idempotency key, so the same request always means the same
   * transaction.
   */
  async anchor(text: string, o: { nonce?: number } = {}): Promise<{ tx: Hex; from: Hex }> {
    const self = await this.address();
    const r = await this.cdp.evm.sendTransaction({
      address: self,
      network: NETWORK,
      transaction: { to: self, value: 0n, data: utf8Hex(text), ...(o.nonce !== undefined ? { nonce: o.nonce } : {}) },
      idempotencyKey: uuidKey('anchor', self, o.nonce ?? '-', text),
    });
    return { tx: r.transactionHash, from: self };
  }
}

/* --------------------------------- doctor --------------------------------- */

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function ago(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}

/** `npm run doctor`: read-only (looks the wallet up, never creates it; reads the chain and the anchor log). */
export async function coinbaseDoctor(journalDir: string, o: { env?: WalletEnv; cdp?: CdpLike; rpc?: Rpc; now?: () => number } = {}): Promise<{ ok: boolean; detail: string }> {
  const env = o.env ?? walletEnv();
  if (!env.keyId || !env.keySecret) return { ok: false, detail: 'optional: pins the journal on Base Sepolia (testnet) - set COINBASE_API_KEY_ID/SECRET and CDP_WALLET_SECRET, then npm run wallet:setup' };
  const now = o.now?.() ?? Date.now();
  try {
    const cdp = o.cdp ?? (await realCdp(env));
    const acct = await cdp.evm.getAccount({ name: env.account }).catch((e: unknown) => {
      if (isNotFound(e)) return null;
      throw e;
    });
    if (!acct) return { ok: false, detail: `key OK, no wallet yet -> ${env.walletSecret ? '' : 'set CDP_WALLET_SECRET (portal > Wallets > Non-custodial > Security), then '}npm run wallet:setup` };
    const bal = await balanceOf(o.rpc ?? publicRpc(), acct.address).catch(() => undefined);
    const records = readAnchors(journalDir);
    const last = records.at(-1);
    const used = anchorsThisMonth(records, now);
    const { pending, alarms } = pendingHeads(snapshotDays(journalDir), records);
    const lastAt = last ? Date.parse(last.at) : undefined;
    const stale = pending.length > 0 && (lastAt === undefined || now - lastAt > 2 * env.anchorEveryMin * 60_000);
    const parts = [
      `${short(acct.address)} on Base Sepolia (testnet)${env.projectId ? `, project ${env.projectId.slice(0, 8)}` : ''}`,
      bal === undefined ? 'balance unknown (RPC down)' : `${fmtEth(bal)} ETH`,
      last ? `last anchor ${ago(now - lastAt!)} (${last.heads.map((h) => `${h.day} #${h.seq}`).join(', ')})` : 'no anchor yet -> npm run journal:anchor',
      acct.policies?.length ? 'policy: anchors only' : 'NO policy: give the API key Non-custodial > Manage in the CDP portal, then npm run wallet:setup',
      `${used}/${MONTHLY_BUDGET} this month`,
    ];
    if (!env.walletSecret) parts.push('CDP_WALLET_SECRET missing: cannot anchor');
    if (stale) parts.push(`${pending.length} day(s) waiting -> is npm run journal:anchor -- --watch running?`);
    if (used >= MONTHLY_BUDGET) parts.push('paused until next month (free tier budget)');
    for (const a of alarms) parts.push(`ALARM ${a.day}: ${a.reason}`);
    const ok = Boolean(env.walletSecret && acct.policies?.length && last && !stale && !alarms.length && bal !== 0n);
    return { ok, detail: parts.join(' | ') };
  } catch (e) {
    return { ok: false, detail: explainCdpError(e) };
  }
}

/**
 * The demo wallet's doctor line, or null when there is none (read-only). It
 * pins the simulator's and the e2e runs' throwaway journals, never the real one.
 */
export async function coinbaseDemoDoctor(o: { env?: WalletEnv; cdp?: CdpLike; rpc?: Rpc; usedThisMonth?: number; capMonth?: number } = {}): Promise<{ ok: boolean; detail: string } | null> {
  const env = o.env ?? walletEnv({ ...process.env, JOURNAL_ANCHOR: 'demo' });
  if (!env.keyId || !env.keySecret) return null;
  try {
    const cdp = o.cdp ?? (await realCdp(env));
    const acct = await cdp.evm.getAccount({ name: DEMO_ACCOUNT_NAME }).catch((e: unknown) => {
      if (isNotFound(e)) return null;
      throw e;
    });
    if (!acct) return null;
    const bal = await balanceOf(o.rpc ?? publicRpc(), acct.address).catch(() => undefined);
    const parts = [
      `${short(acct.address)} on Base Sepolia (testnet): pins the simulator's and e2e runs' throwaway journals`,
      bal === undefined ? 'balance unknown (RPC down)' : `${fmtEth(bal)} ETH`,
      acct.policies?.length ? 'policy: anchors only' : 'NO policy: npm run wallet:setup -- --demo',
      ...(o.usedThisMonth !== undefined ? [`${o.usedThisMonth}/${o.capMonth ?? 50} demo pins this month`] : []),
    ];
    return { ok: Boolean(acct.policies?.length && bal !== 0n), detail: parts.join(' | ') };
  } catch (e) {
    return { ok: false, detail: explainCdpError(e) };
  }
}
