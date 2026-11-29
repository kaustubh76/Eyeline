import { describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { coinbaseSdkAtBoot } from '../src/services.js';

// Loading the Coinbase SDK blocks the event loop for seconds, so the server loads it before opening any
// connection, but only when the journal pin or the trading wallet will use it at boot.
const base = loadConfig();
const config = (o: { mock: boolean; trading?: boolean }): Config => ({ ...base, forceMock: o.mock, coinbaseTrading: { enabled: Boolean(o.trading), maxUsd: 5 } });
const KEYS = { CDP_API_KEY_ID: 'id', CDP_API_KEY_SECRET: 'secret', CDP_WALLET_SECRET: 'wallet' };

describe('the Coinbase SDK loads first only when the server will use it at boot', () => {
  it('the journal pin: journal mode outside mock mode, demo mode only in it', () => {
    expect(coinbaseSdkAtBoot(config({ mock: false }), { ...KEYS })).toBe(true);
    expect(coinbaseSdkAtBoot(config({ mock: true }), { ...KEYS })).toBe(false);
    expect(coinbaseSdkAtBoot(config({ mock: true }), { ...KEYS, JOURNAL_ANCHOR: 'demo' })).toBe(true);
    expect(coinbaseSdkAtBoot(config({ mock: false }), { ...KEYS, JOURNAL_ANCHOR: 'demo' })).toBe(false);
  });

  it('never without all three keys, or with JOURNAL_ANCHOR=off', () => {
    expect(coinbaseSdkAtBoot(config({ mock: false }), {})).toBe(false);
    expect(coinbaseSdkAtBoot(config({ mock: false }), { ...KEYS, CDP_WALLET_SECRET: '' })).toBe(false);
    expect(coinbaseSdkAtBoot(config({ mock: false }), { ...KEYS, JOURNAL_ANCHOR: 'off' })).toBe(false);
  });

  it('the trading wallet: COINBASE_TRADING=1 outside mock mode, even with the pin off', () => {
    expect(coinbaseSdkAtBoot(config({ mock: false, trading: true }), { ...KEYS, JOURNAL_ANCHOR: 'off' })).toBe(true);
    expect(coinbaseSdkAtBoot(config({ mock: true, trading: true }), { ...KEYS, JOURNAL_ANCHOR: 'off' })).toBe(false);
    expect(coinbaseSdkAtBoot(config({ mock: false, trading: true }), { JOURNAL_ANCHOR: 'off' })).toBe(false);
  });
});
