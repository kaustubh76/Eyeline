import { decode } from '@msgpack/msgpack';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { describe, expect, it } from 'vitest';
import { actionHash, addressOf, agentDigest, assertHyperliquidTestnet, HL_TESTNET_APP, hlCloid, hlPrice, HyperliquidTestnet, signL1Action, toWire } from '../src/exchange/hyperliquid.js';

// Test vectors from Hyperliquid's official Python SDK, tests/signing_test.py.
const SDK_KEY = '0x0123456789012345678901234567890123456789012345678901234567890123';
const big = (h: string) => BigInt(h);
const order = (extra: Record<string, unknown> = {}, t: Record<string, unknown> = { limit: { tif: 'Gtc' } }) => ({
  type: 'order',
  orders: [{ a: 1, b: true, p: toWire(100), s: toWire(100), r: false, t, ...extra }],
  grouping: 'na',
});
const expectSig = (sig: { r: string; s: string; v: number }, r: string, s: string, v: number) => {
  expect(big(sig.r)).toBe(big(r));
  expect(big(sig.s)).toBe(big(s));
  expect(sig.v).toBe(v);
};

describe('Hyperliquid signing matches the official SDK', () => {
  it('hashes an order action like production (test_phantom_agent_creation_matches_production)', () => {
    const action = { type: 'order', orders: [{ a: 4, b: true, p: toWire(1670.1), s: toWire(0.0147), r: false, t: { limit: { tif: 'Ioc' } } }], grouping: 'na' };
    expect(Buffer.from(actionHash(action, 1677777606040)).toString('hex')).toBe('0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908');
  });

  it('signs an L1 action for mainnet and testnet (test_l1_action_signing_matches)', () => {
    const action = { type: 'dummy', num: 100000000000 }; // float_to_int_for_hashing(1000): a uint64 in msgpack
    expectSig(signL1Action(SDK_KEY, action, 0, 'a'), '0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298', '0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8', 27);
    expectSig(signL1Action(SDK_KEY, action, 0, 'b'), '0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510', '0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613', 28);
  });

  it('signs an order (test_l1_action_signing_order_matches)', () => {
    expectSig(signL1Action(SDK_KEY, order(), 0, 'a'), '0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e', '0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e', 28);
    expectSig(signL1Action(SDK_KEY, order(), 0, 'b'), '0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54', '0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5', 27);
  });

  it('signs an order with a client order id (test_l1_action_signing_order_with_cloid_matches)', () => {
    const withCloid = order({ c: '0x00000000000000000000000000000001' });
    expectSig(signL1Action(SDK_KEY, withCloid, 0, 'a'), '0x41ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3', '0x3c61f667e747404fe7eea8f90ab0e76cc12ce60270438b2058324681a00116da', 27);
    expectSig(signL1Action(SDK_KEY, withCloid, 0, 'b'), '0xeba0664bed2676fc4e5a743bf89e5c7501aa6d870bdb9446e122c9466c5cd16d', '0x7f3e74825c9114bc59086f1eebea2928c190fdfbfde144827cb02b85bbe90988', 28);
  });

  it('signs a stop-loss trigger order (test_l1_action_signing_tpsl_order_matches)', () => {
    const sl = order({}, { trigger: { isMarket: true, triggerPx: toWire(103), tpsl: 'sl' } });
    expectSig(signL1Action(SDK_KEY, sl, 0, 'a'), '0x98343f2b5ae8e26bb2587daad3863bc70d8792b09af1841b6fdd530a2065a3f9', '0x6b5bb6bb0633b710aa22b721dd9dee6d083646a5f8e581a20b545be6c1feb405', 27);
    expectSig(signL1Action(SDK_KEY, sl, 0, 'b'), '0x971c554d917c44e0e1b6cc45d8f9404f32172a9d3b3566262347d0302896a2e4', '0x206257b104788f80450f8e786c329daa589aa0b32ba96948201ae556d5637eac', 28);
  });

  it('produces signatures that recover to the signing address', () => {
    const sig = signL1Action(SDK_KEY, order(), 42);
    const digest = agentDigest(actionHash(order(), 42), 'b');
    const compact = Buffer.from(sig.r.slice(2).padStart(64, '0') + sig.s.slice(2).padStart(64, '0'), 'hex');
    const recovered = secp256k1.Signature.fromBytes(compact, 'compact').addRecoveryBit(sig.v - 27).recoverPublicKey(digest).toBytes(false);
    const fromPub = secp256k1.getPublicKey(Buffer.from(SDK_KEY.slice(2), 'hex'), false);
    expect(Buffer.from(recovered).equals(Buffer.from(fromPub))).toBe(true);
    expect(addressOf(SDK_KEY)).toMatch(/^0x[0-9a-f]{40}$/);
  });
});

describe('Hyperliquid wire formats', () => {
  it('formats numbers like float_to_wire', () => {
    expect(toWire(100)).toBe('100');
    expect(toWire(0.0147)).toBe('0.0147');
    expect(toWire(1670.1)).toBe('1670.1');
    expect(toWire(-0)).toBe('0');
    // like the SDK, refuse what 8 decimals would silently change
    expect(() => toWire(-0.000000001)).toThrow(/8 decimals/);
    expect(() => toWire(0.123456789)).toThrow(/8 decimals/);
  });

  it('rounds prices to 5 significant figures and 6 - szDecimals decimals', () => {
    expect(hlPrice(1657.4 * 1.05, 4)).toBe('1740.3'); // ETH: szDecimals 4 -> 2 decimals, 5 sig figs
    expect(hlPrice(68.145 * 0.95, 2)).toBe('64.738'); // SOL: szDecimals 2 -> 4 decimals, 5 sig figs
    expect(hlPrice(59115.3, 5)).toBe('59115'); // BTC: 5 sig figs leaves an integer
    expect(hlPrice(0.0123456, 0)).toBe('0.012346');
  });

  it('derives a 16-byte client order id from the card, the same every time', () => {
    expect(hlCloid('eyl-abc')).toMatch(/^0x[0-9a-f]{32}$/);
    expect(hlCloid('eyl-abc')).toBe(hlCloid('eyl-abc'));
    expect(hlCloid('eyl-abc')).not.toBe(hlCloid('eyl-abd'));
  });

  it('refuses anything but the testnet API', () => {
    expect(() => assertHyperliquidTestnet('https://api.hyperliquid.xyz')).toThrow(/only signs/);
    expect(() => assertHyperliquidTestnet('http://api.hyperliquid-testnet.xyz')).toThrow(/only signs/);
    expect(() => new HyperliquidTestnet({ privateKey: SDK_KEY, base: 'https://api.hyperliquid.xyz', maxNotionalUsd: 500 })).toThrow(/only signs/);
    expect(() => assertHyperliquidTestnet('https://api.hyperliquid-testnet.xyz')).not.toThrow();
  });
});

/* ------------------------------ venue flow against a fake API ------------------------------ */

const OWNER = '0x00000000000000000000000000000000000000aa';
const AGENT_KEY = '0x' + '11'.repeat(32);

type Handler = (body: Record<string, unknown>) => unknown;
function fakeVenue(over: { info?: Record<string, Handler>; exchange?: Record<string, Handler> } = {}) {
  const sent: Record<string, unknown>[] = [];
  const positions: { coin: string; szi: string; entryPx: string }[] = [{ coin: 'SOL', szi: '12', entryPx: '61.0' }];
  const open: { coin: string; oid: number; isTrigger: boolean; reduceOnly: boolean; triggerPx: string }[] = [];
  const info: Record<string, Handler> = {
    userRole: () => ({ role: 'agent', data: { user: OWNER } }),
    extraAgents: () => [{ name: 'eyeline', address: addressOf(AGENT_KEY), validUntil: Date.UTC(2027, 1, 23) }],
    metaAndAssetCtxs: () => [
      { universe: [{ name: 'SOL', szDecimals: 2, maxLeverage: 20 }, { name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'X', szDecimals: 0, maxLeverage: 3, isDelisted: true }, { name: 'ETH', szDecimals: 4, maxLeverage: 25 }] },
      [{ markPx: '68.0' }, { markPx: '59000' }, { markPx: '1' }, { markPx: '1650.0' }],
    ],
    clearinghouseState: () => ({
      marginSummary: { accountValue: '1000.0' },
      assetPositions: positions.map((p) => ({ position: { ...p, unrealizedPnl: '84', returnOnEquity: '0.344', liquidationPx: '45.1', leverage: { type: 'cross', value: 3 } } })),
    }),
    frontendOpenOrders: () => open,
    ...over.info,
  };
  const exchange: Record<string, Handler> = {
    updateLeverage: () => ({ type: 'default' }),
    cancel: (a) => {
      for (const c of (a['cancels'] as { o: number }[]) ?? []) open.splice(open.findIndex((x) => x.oid === c.o), 1);
      return { type: 'cancel', data: { statuses: ['success'] } };
    },
    order: (a) => {
      const o = (a['orders'] as Record<string, unknown>[])[0]!;
      const t = o['t'] as { trigger?: { triggerPx: string } };
      if (t.trigger) {
        open.push({ coin: o['a'] === 3 ? 'ETH' : 'SOL', oid: 900, isTrigger: true, reduceOnly: true, triggerPx: t.trigger.triggerPx });
        return { type: 'order', data: { statuses: ['waitingForTrigger'] } };
      }
      const sz = Number(o['s']);
      const coin = o['a'] === 3 ? 'ETH' : 'SOL';
      const p = positions.find((x) => x.coin === coin);
      const signed = o['b'] ? sz : -sz;
      if (p) p.szi = String(Number(p.szi) + signed);
      else positions.push({ coin, szi: String(signed), entryPx: '1650.0' });
      return { type: 'order', data: { statuses: [{ filled: { totalSz: o['s'], avgPx: coin === 'ETH' ? '1650.5' : '68.0', oid: 777 } }] } };
    },
    ...over.exchange,
  };
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (String(url).endsWith('/info')) return new Response(JSON.stringify(info[String(body['type'])]?.(body) ?? null));
    sent.push(body);
    const action = body['action'] as Record<string, unknown>;
    const h = exchange[String(action['type'])];
    const r = h ? h(action) : null;
    return new Response(JSON.stringify(typeof r === 'string' ? { status: 'err', response: r } : { status: 'ok', response: r }));
  }) as typeof fetch;
  let t = 1_800_000_000_000;
  const ex = new HyperliquidTestnet({ privateKey: AGENT_KEY, maxNotionalUsd: 500, leverage: 3, fetchImpl, now: () => t++ });
  return { ex, sent, positions, open };
}

describe('HyperliquidTestnet', () => {
  it('finds the owner of the API wallet and reports it, its expiry, balance and positions', async () => {
    const { ex } = fakeVenue();
    const check = await ex.selfCheck();
    expect(check.ok).toBe(true);
    expect(check.lines.join(' | ')).toBe('API wallet "eyeline" of 0x0000...00aa, valid until 2027-02-23 | USDC 1000.00 | 1 open position');
    expect(check.todo).toBeUndefined();
    const [p] = await ex.getPositions();
    expect(p).toMatchObject({ symbol: 'SOL', side: 'long', size: 12, entry: 61, mark: 68, leverage: 3, liqPrice: 45.1 });
    expect(p!.pnlPct).toBeCloseTo(34.4);
  });

  it('refuses a key that is not an API wallet of the configured account, and says what to claim when empty', async () => {
    const stranger = fakeVenue({ info: { userRole: () => ({ role: 'agent', data: { user: '0x00000000000000000000000000000000000000bb' } }) } });
    const ex2 = new HyperliquidTestnet({ privateKey: AGENT_KEY, account: OWNER, maxNotionalUsd: 500, fetchImpl: (stranger.ex as unknown as { f: typeof fetch }).f });
    const bad = await ex2.selfCheck();
    expect(bad.ok).toBe(false);
    expect(bad.lines.join(' ')).toMatch(/is not an API wallet of 0x0000\.\.\.00aa/);
    const empty = await fakeVenue({ info: { clearinghouseState: () => ({ marginSummary: { accountValue: '0.0' }, assetPositions: [] }) } }).ex.selfCheck();
    expect(empty.ok).toBe(true);
    expect(empty.todo).toMatch(/drip/);
  });

  it('says where to authorize a key the testnet has never seen, and gives the lens a short reason', async () => {
    // A generated API wallet whose "Authorize" was never signed: userRole says "missing".
    const unknown = () => fakeVenue({ info: { userRole: () => ({ role: 'missing' }) } }).ex;
    const me = addressOf(AGENT_KEY);
    const check = await unknown().selfCheck();
    expect(check.ok).toBe(false);
    expect(check.lines).toEqual([`error: ${me.slice(0, 6)}...${me.slice(-4)} is not an approved API wallet on the testnet yet - authorize it at ${HL_TESTNET_APP}/API`]);
    expect(await unknown().reduce('SOL', 0.5)).toMatchObject({ ok: false, error: 'key is not an approved API wallet' });
  });

  it('trims with a reduce-only IOC order inside 5% of the mark, with a client order id from the card', async () => {
    const { ex, sent, positions } = fakeVenue();
    const fill = await ex.reduce('SOL', 0.5, { clientOrderId: 'eyl-card-1' });
    expect(fill).toMatchObject({ ok: true, side: 'SELL', qty: 6, avgPrice: 68, orderId: 777 });
    const o = (sent[0]!['action'] as { orders: Record<string, unknown>[] }).orders[0]!;
    expect(Object.keys(o)).toEqual(['a', 'b', 'p', 's', 'r', 't', 'c']); // the SDK's wire order, hashed as is
    expect(o).toMatchObject({ a: 0, b: false, p: '64.6', s: '6', r: true, t: { limit: { tif: 'Ioc' } }, c: hlCloid('eyl-card-1') });
    expect(sent[0]!['vaultAddress']).toBeNull();
    expect(positions[0]!.szi).toBe('6');
  });

  it('opens a capped long with leverage set once and a stop it only calls set when the venue lists it', async () => {
    const { ex, sent } = fakeVenue();
    const fill = await ex.open('ETH', 'long', 100, 1600, { clientOrderId: 'eyl-card-2' });
    expect(fill.ok).toBe(true);
    expect(fill.stop).toEqual({ requested: 1600, placed: true, id: 900 });
    expect(fill.leverage).toBe(3);
    const types = sent.map((b) => (b['action'] as { type: string }).type);
    expect(types).toEqual(['updateLeverage', 'order', 'order']);
    expect(sent[0]!['action']).toEqual({ type: 'updateLeverage', asset: 3, isCross: true, leverage: 3 });
    const entry = (sent[1]!['action'] as { orders: Record<string, unknown>[] }).orders[0]!;
    expect(entry).toMatchObject({ a: 3, b: true, p: '1732.5', s: '0.0606', r: false });
    const stop = (sent[2]!['action'] as { orders: Record<string, unknown>[] }).orders[0]!;
    expect(stop).toMatchObject({ a: 3, b: false, s: '0.0606', r: true, t: { trigger: { isMarket: true, triggerPx: '1600', tpsl: 'sl' } } });
    expect(Object.keys((stop['t'] as { trigger: object }).trigger)).toEqual(['isMarket', 'triggerPx', 'tpsl']);
    // nonces only ever increase
    const nonces = sent.map((b) => b['nonce'] as number);
    expect([...nonces].sort((x, y) => x - y)).toEqual(nonces);
    await ex.open('ETH', 'long', 100);
    expect(sent.filter((b) => (b['action'] as { type: string }).type === 'updateLeverage')).toHaveLength(1);
  });

  it('never reports a stop the venue does not list, and refuses one on the wrong side', async () => {
    const lost = fakeVenue({ info: { frontendOpenOrders: () => [] } });
    expect((await lost.ex.open('ETH', 'long', 100, 1600)).stop).toMatchObject({ placed: false, error: 'the venue does not list the stop' });
    const wrong = fakeVenue();
    const f = await wrong.ex.open('ETH', 'long', 100, 1700);
    expect(f.ok).toBe(true);
    expect(f.stop).toMatchObject({ placed: false, error: expect.stringMatching(/wrong side/) });
  });

  it('cancels the stops left on a coin after closing it in full', async () => {
    const { ex, open, sent } = fakeVenue();
    open.push({ coin: 'SOL', oid: 55, isTrigger: true, reduceOnly: true, triggerPx: '55' });
    const fill = await ex.reduce('SOL', 1);
    expect(fill).toMatchObject({ ok: true, qty: 12 });
    expect(sent.at(-1)!['action']).toEqual({ type: 'cancel', cancels: [{ a: 0, o: 55 }] });
    expect(open).toHaveLength(0);
  });

  it('turns venue errors into short lens reasons', async () => {
    const poor = fakeVenue({ exchange: { order: () => ({ type: 'order', data: { statuses: [{ error: 'Insufficient margin to place order. asset=3' }] } }) } });
    expect(await poor.ex.open('ETH', 'long', 100)).toMatchObject({ ok: false, error: 'not enough testnet USDC' });
    const unknown = fakeVenue({ exchange: { order: () => 'User or API Wallet 0xabc does not exist.' } });
    expect(await unknown.ex.reduce('SOL', 0.5)).toMatchObject({ ok: false, error: 'key is not an approved API wallet' });
    expect(await fakeVenue().ex.reduce('ETH', 0.5)).toMatchObject({ ok: false, error: 'no open position' });
  });

  it('encodes actions as msgpack maps in insertion order', () => {
    const action = { type: 'cancel', cancels: [{ a: 1, o: 2 }] };
    // decode(encode(x)) keeps key order; the hash covers exactly these bytes
    expect(Object.keys(decode(Buffer.from([0x82, 0xa4, ...Buffer.from('type'), 0xa6, ...Buffer.from('cancel'), 0xa7, ...Buffer.from('cancels'), 0x91, 0x82, 0xa1, 0x61, 0x01, 0xa1, 0x6f, 0x02])) as object)).toEqual(Object.keys(action));
    expect(Buffer.from(actionHash(action, 1)).length).toBe(32);
  });
});
