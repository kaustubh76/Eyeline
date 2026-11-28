import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { DemoExchange } from '../src/exchange/demo.js';
import { HyperliquidPaper } from '../src/exchange/hyperliquid-paper.js';
import { buildServices } from '../src/services.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const KEY = '0x' + '22'.repeat(32);

function config(o: { forceMock: boolean; apiWalletKey?: string; coinbaseTrading?: boolean }): Config {
  const base = loadConfig();
  return {
    ...base,
    dataDir: mkdtempSync(join(tmpdir(), 'eyeline-hl-wiring-')),
    forceMock: o.forceMock,
    market: { ...base.market, offline: true },
    stt: { ...base.stt, deepgramKey: undefined, openaiKey: undefined, whisper: false },
    voice: { ...base.voice, enabled: false },
    telegram: { ...base.telegram, botToken: undefined, session: undefined, apiId: 0 },
    google: { clientId: undefined, clientSecret: undefined, refreshToken: undefined },
    notion: { token: undefined, recapDatabaseId: undefined, notesDatabaseId: undefined },
    binance: { ...base.binance, key: undefined, secret: undefined },
    bybit: { ...base.bybit, key: undefined, secret: undefined },
    deribit: { clientId: undefined, clientSecret: undefined },
    hyperliquid: { agentKey: undefined, account: undefined, apiWalletKey: o.apiWalletKey, mainnetAccount: undefined, paperUsd: 1000 },
    coinbaseTrading: { enabled: Boolean(o.coinbaseTrading), maxUsd: 5 },
  };
}

/** Hyperliquid's mainnet info API, read-only; any other request fails the test. */
function hlApi() {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    if (u !== 'https://api.hyperliquid.xyz/info') throw new Error(`unexpected request in a test: ${u}`);
    const type = (JSON.parse(String(init?.body ?? '{}')) as { type?: string }).type;
    const reply =
      type === 'metaAndAssetCtxs'
        ? [{ universe: [{ name: 'SOL', szDecimals: 2, maxLeverage: 20 }] }, [{ markPx: '100' }]]
        : type === 'userRole'
          ? { role: 'agent', data: { user: '0x00000000000000000000000000000000000000bb' } }
          : type === 'extraAgents'
            ? []
            : type === 'clearinghouseState'
              ? { marginSummary: { accountValue: '0' }, assetPositions: [] }
              : type === 'spotClearinghouseState'
                ? { balances: [] }
                : null;
    return new Response(JSON.stringify(reply));
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('the server with a Hyperliquid mainnet key', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses HL paper (read-only) ahead of the demo book, and leaves the desk on its own paper twin', async () => {
    const api = hlApi();
    vi.stubGlobal('fetch', api.fetchImpl);
    const s = await buildServices(config({ forceMock: false, apiWalletKey: KEY }), root, () => {});
    await s.ready;
    s.nudges.stop();
    expect(s.exchange).toBeInstanceOf(HyperliquidPaper);
    expect(s.exchange).toMatchObject({ demo: false, paper: true, label: 'HL paper' });
    expect(s.desk?.realLegs() ?? []).toEqual([]);
    expect(api.calls.length).toBeGreaterThan(0);
    expect(api.calls.every((u) => u === 'https://api.hyperliquid.xyz/info')).toBe(true);
  }, 30_000); // builds the whole server: give a loaded machine room

  it('never builds the Coinbase trading wallet in mock mode, even with COINBASE_TRADING=1 and the CDP keys', async () => {
    const api = hlApi();
    vi.stubGlobal('fetch', api.fetchImpl);
    const keys = { COINBASE_API_KEY_ID: '00000000-0000-4000-8000-000000000000', COINBASE_API_SECRET: 'x', CDP_WALLET_SECRET: 'y' };
    for (const [k, v] of Object.entries(keys)) vi.stubEnv(k, v);
    const s = await buildServices(config({ forceMock: true, apiWalletKey: KEY, coinbaseTrading: true }), root, () => {});
    await s.ready;
    s.nudges.stop();
    expect(s.exchange).toBeInstanceOf(DemoExchange);
    expect(s.exchange.termsFor).toBeUndefined();
    expect(api.calls).toEqual([]);
    vi.unstubAllEnvs();
  }, 30_000);

  it('makes no Hyperliquid call at all in mock mode (every test and e2e server), key or not', async () => {
    const api = hlApi();
    vi.stubGlobal('fetch', api.fetchImpl);
    const s = await buildServices(config({ forceMock: true, apiWalletKey: KEY }), root, () => {});
    await s.ready;
    s.nudges.stop();
    expect(s.exchange).toBeInstanceOf(DemoExchange);
    expect(api.calls).toEqual([]);
  }, 30_000);
});
