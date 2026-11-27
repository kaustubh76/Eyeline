import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { addressOf } from '../src/exchange/hyperliquid.js';
import { crossLiqPx, HL_MAINNET_INFO, HyperliquidPaper, type PaperBookState } from '../src/exchange/hyperliquid-paper.js';
import { Store } from '../src/store.js';

const here = dirname(fileURLToPath(import.meta.url));
const SIGNER = addressOf('0x' + '22'.repeat(32));
const OWNER = '0x00000000000000000000000000000000000000bb';
/** Every request type the paper venue may make: all reads of the public info API. */
const READS = new Set(['metaAndAssetCtxs', 'l2Book', 'userRole', 'extraAgents', 'clearinghouseState', 'spotClearinghouseState']);

type Lvl = [px: number, sz: number];
interface World {
  marks: Record<string, number>;
  books: Record<string, { bids: Lvl[]; asks: Lvl[] }>;
  role: unknown;
  metaDown: boolean;
  calls: { url: string; method?: string; body: Record<string, unknown> }[];
}

/** A fake mainnet info API. Anything that is not a read of it throws, so a signing path would fail the test. */
function world(over: Partial<World> = {}) {
  const w: World = { marks: { BTC: 60000, ETH: 3000, SOL: 100, kPEPE: 0.004 }, books: {}, role: { role: 'agent', data: { user: OWNER } }, metaDown: false, calls: [], ...over };
  const universe = [
    { name: 'BTC', szDecimals: 5, maxLeverage: 40 },
    { name: 'ETH', szDecimals: 4, maxLeverage: 25 },
    { name: 'SOL', szDecimals: 2, maxLeverage: 20 },
    { name: 'kPEPE', szDecimals: 0, maxLeverage: 10 },
    { name: 'GONE', szDecimals: 0, maxLeverage: 3, isDelisted: true },
  ];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    w.calls.push({ url: String(url), method: init?.method, body });
    if (String(url) !== HL_MAINNET_INFO || init?.method !== 'POST' || !READS.has(String(body['type']))) throw new Error(`forbidden request: ${init?.method} ${String(url)} ${String(body['type'])}`);
    const json = (x: unknown) => new Response(JSON.stringify(x));
    switch (body['type']) {
      case 'metaAndAssetCtxs':
        return w.metaDown ? new Response('down', { status: 500 }) : json([{ universe }, universe.map((u) => ({ markPx: String(w.marks[u.name] ?? 1) }))]);
      case 'l2Book': {
        const b = w.books[String(body['coin'])] ?? { bids: [], asks: [] };
        const lv = (l: Lvl[]) => l.map(([px, sz]) => ({ px: String(px), sz: String(sz), n: 1 }));
        return json({ coin: body['coin'], time: 1, levels: [lv(b.bids), lv(b.asks)] });
      }
      case 'userRole':
        return json(w.role);
      case 'extraAgents':
        return json([{ name: 'eyeline', address: SIGNER, validUntil: Date.UTC(2027, 1, 25) }]);
      case 'clearinghouseState':
        return json({ marginSummary: { accountValue: '0.0' }, withdrawable: '0.0', assetPositions: [] });
      case 'spotClearinghouseState':
        return json({ balances: [{ coin: 'USDC', total: '4.94', hold: '0.0' }] });
    }
    return json(null);
  }) as typeof fetch;
  return { w, fetchImpl };
}

function venue(o: { startUsd?: number; dir?: string; api?: ReturnType<typeof world>; signer?: string | null; account?: string } = {}) {
  const api = o.api ?? world();
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'eyeline-hlp-'));
  const logs: string[] = [];
  let t = 1_800_000_000_000;
  const ex = new HyperliquidPaper({
    store: new Store(dir),
    signer: o.signer === null ? undefined : (o.signer ?? SIGNER),
    account: o.account,
    startUsd: o.startUsd ?? 1000,
    maxNotionalUsd: 500,
    leverage: 3,
    fetchImpl: api.fetchImpl,
    // 10 s per tick: the 5 s market cache never hides a change a test makes
    now: () => (t += 10_000),
    log: (m) => logs.push(m),
  });
  return { ex, dir, file: join(dir, 'hyperliquid-paper.json'), logs, api, w: api.w };
}

function seed(file: string, positions: PaperBookState['positions'], cash = 1000): void {
  const s: PaperBookState = { v: 1, startUsd: 1000, cash, createdAt: '2026-11-27T00:00:00.000Z', positions, fills: {}, seq: 0, realizedUsd: 0, feesUsd: 0 };
  writeFileSync(file, JSON.stringify(s));
}
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as PaperBookState;

describe('HyperliquidPaper: mainnet is read, never signed', () => {
  it('only ever reads: every request of every flow is a POST to the mainnet info API', async () => {
    const v = venue();
    v.w.books['SOL'] = { bids: [[99.9, 50]], asks: [[100.1, 50]] };
    await v.ex.selfCheck();
    expect((await v.ex.open('SOL', 'long', 150, 95, { clientOrderId: 'eyl-a' })).ok).toBe(true);
    expect((await v.ex.reduce('SOL', 0.5, { clientOrderId: 'eyl-b' })).ok).toBe(true);
    expect(readFileSync(v.file, 'utf8')).not.toMatch(/[0-9a-f]{64}/i); // no key-like secret is ever stored
    v.w.marks['SOL'] = 94;
    v.w.books['SOL'] = { bids: [[94, 50]], asks: [[94.2, 50]] };
    expect(await v.ex.getPositions()).toEqual([]); // the stop closed the rest
    await v.ex.reset();
    expect(v.w.calls.length).toBeGreaterThan(8);
    for (const c of v.w.calls) {
      expect(c.url).toBe('https://api.hyperliquid.xyz/info');
      expect(c.method).toBe('POST');
      expect(READS.has(String(c.body['type']))).toBe(true);
      expect(Object.keys(c.body)).not.toContain('signature');
      expect(Object.keys(c.body)).not.toContain('action');
    }
    // and there is no signing code to reach: the module never names the exchange endpoint, the signer or a key
    const src = readFileSync(join(here, '..', 'src', 'exchange', 'hyperliquid-paper.ts'), 'utf8');
    expect(src).not.toMatch(/\/exchange\b|signL1Action|hyperliquid-testnet|privateKey|secp256k1/);
  });

  it('reports the real account behind the API wallet and the paper balance, and writes nothing', async () => {
    const v = venue();
    const c = await v.ex.selfCheck();
    expect(c).toEqual({
      ok: true,
      lines: [
        'read-only: API wallet "eyeline" of 0x0000...00bb, valid until 2027-02-25 - EYELINE never signs for mainnet',
        'real account: USDC 4.94 spot, 0.00 perps, 0 positions',
        'paper: USDC 1,000.00, 0 positions | fills walk the live mainnet book, taker 0.045% | funding not simulated',
      ],
    });
    expect(existsSync(v.file)).toBe(false);
    // balances are read for the owner, never for the agent's own (empty) address
    expect(v.w.calls.filter((x) => String(x.body['type']).endsWith('learinghouseState')).map((x) => x.body['user'])).toEqual([OWNER, OWNER]);
  });

  it('keeps working when the key is not an API wallet, warns about an account key, and fails over when the API is down', async () => {
    const missing = await venue({ api: world({ role: { role: 'missing' } }) }).ex.selfCheck();
    expect(missing.ok).toBe(true);
    expect(missing.todo).toBeUndefined();
    expect(missing.lines[0]).toMatch(/is not an API wallet on mainnet .* paper fills still work; the real account is unknown$/);

    const own = await venue({ api: world({ role: { role: 'user' } }) }).ex.selfCheck();
    expect(own.ok).toBe(true);
    expect(own.lines[0]).toMatch(/^WARNING: this is the account's own key .* can withdraw/);
    expect(own.todo).toMatch(/API wallet key.*HYPERLIQUID_MAINNET_ACCOUNT/);

    expect((await venue({ api: world({ metaDown: true }) }).ex.selfCheck()).ok).toBe(false);

    const byAddress = await venue({ signer: null, account: OWNER }).ex.selfCheck();
    expect(byAddress.lines.slice(0, 2)).toEqual(['read-only: account 0x0000...00bb (address only) - EYELINE never signs for mainnet', 'real account: USDC 4.94 spot, 0.00 perps, 0 positions']);
  });
});

describe('HyperliquidPaper: fills on the live book, by Hyperliquid rules', () => {
  it('opens like an IOC market order: walks the asks only within 5% of the mark and reports a partial fill', async () => {
    const v = venue();
    v.w.books['SOL'] = { bids: [[99.9, 10]], asks: [[100.5, 1], [102, 1], [106, 10]] };
    const f = await v.ex.open('SOL', 'long', 300, undefined, { clientOrderId: 'c1' });
    expect(f).toMatchObject({ ok: true, symbol: 'SOL', side: 'BUY', qty: 2, orderId: 'HLP-1', clientOrderId: 'c1', leverage: 3, venue: 'Hyperliquid paper, live mainnet book' });
    expect(f.avgPrice).toBeCloseTo(101.25, 10);
    expect(f.notionalUsd).toBeCloseTo(202.5, 10);
    const s = read(v.file);
    expect(s.cash).toBeCloseTo(1000 - 202.5 * 0.00045, 10);
    expect(s.positions['SOL']).toMatchObject({ szi: 2, leverage: 3 });
    expect(s.positions['SOL']!.entryPx).toBeCloseTo(101.25, 10);
  });

  it('fills nothing when no level sits inside the band, and leaves the book alone', async () => {
    const v = venue();
    v.w.books['SOL'] = { bids: [[94, 10]], asks: [[105.5, 10]] };
    expect(await v.ex.open('SOL', 'long', 100)).toMatchObject({ ok: false, error: 'no liquidity within 5% of the mark' });
    expect(existsSync(v.file)).toBe(false);
  });

  it('rounds to the lot, lifts a tiny order to the $10 minimum, caps it, and refuses an unlisted coin', async () => {
    const v = venue();
    v.w.books['ETH'] = { bids: [[2999, 50]], asks: [[3000, 50]] };
    const small = await v.ex.open('ETH', 'long', 5);
    expect(small).toMatchObject({ ok: true, qty: 0.0034 }); // $10.20 / 3000, rounded up to 4 decimals
    const big = await v.ex.open('ETH', 'long', 5000);
    expect(big.qty).toBe(0.1666); // capped at $500
    expect(await v.ex.open('NOPE', 'long', 100)).toMatchObject({ ok: false, error: 'NOPE is not listed on Hyperliquid' });
  });

  it('checks cross margin on what grows, and never refuses an order that only nets down', async () => {
    const v = venue({ startUsd: 20 });
    v.w.books['SOL'] = { bids: [[100, 100]], asks: [[100, 100]] };
    expect((await v.ex.open('SOL', 'long', 50)).ok).toBe(true); // $16.67 of margin out of $20
    expect(await v.ex.open('SOL', 'long', 100)).toMatchObject({ ok: false, error: 'not enough paper USDC' });
    expect((await v.ex.open('SOL', 'short', 30)).ok).toBe(true); // only nets the long down
    expect(read(v.file).positions['SOL']!.szi).toBeCloseTo(0.2, 10);
  });

  it('trims by rounding down to the lot, books realized PnL and the fee, and keeps the stop', async () => {
    const v = venue();
    seed(v.file, { SOL: { szi: 12.35, entryPx: 90, leverage: 3, stop: { triggerPx: 80, sz: 12.35, id: 'HLS-0' } } });
    v.w.books['SOL'] = { bids: [[100, 50]], asks: [[100.1, 50]] };
    const f = await v.ex.reduce('SOL', 0.5, { clientOrderId: 't1' });
    expect(f).toMatchObject({ ok: true, side: 'SELL', qty: 6.17, avgPrice: 100, orderId: 'HLP-1' });
    const s = read(v.file);
    expect(s.positions['SOL']!.szi).toBe(6.18);
    expect(s.positions['SOL']!.stop?.triggerPx).toBe(80);
    expect(s.realizedUsd).toBeCloseTo(61.7, 10);
    expect(s.cash).toBeCloseTo(1000 + 61.7 - 617 * 0.00045, 10);
  });

  it('refuses a partial trim under the $10 minimum, but closes a small position in full', async () => {
    const v = venue();
    seed(v.file, { SOL: { szi: 0.06, entryPx: 100, leverage: 3, stop: { triggerPx: 90, sz: 0.06, id: 'HLS-0' } } });
    v.w.books['SOL'] = { bids: [[100, 50]], asks: [[100.1, 50]] };
    expect(await v.ex.reduce('SOL', 0.5)).toMatchObject({ ok: false, error: 'below the $10 venue minimum' });
    expect(await v.ex.reduce('SOL', 1)).toMatchObject({ ok: true, qty: 0.06 });
    expect(read(v.file).positions).toEqual({}); // the stop went with it
    expect(await v.ex.reduce('SOL', 1)).toMatchObject({ ok: false, error: 'no open position' });
  });

  it('flips through zero: realized PnL on the old size, the fill price as the new entry, the old stop cleared', async () => {
    const v = venue();
    seed(v.file, { ETH: { szi: 0.06, entryPx: 3000, leverage: 3, stop: { triggerPx: 2900, sz: 0.06, id: 'HLS-0' } } });
    v.w.books['ETH'] = { bids: [[2999, 5]], asks: [[3001, 5]] };
    expect(await v.ex.open('ETH', 'short', 200)).toMatchObject({ ok: true, side: 'SELL', qty: 0.0666, avgPrice: 2999 });
    const s = read(v.file);
    expect(s.positions['ETH']).toEqual({ szi: -0.0066, entryPx: 2999, leverage: 3 });
    expect(s.realizedUsd).toBeCloseTo(-0.06, 10);
  });

  it('fills one card once, even after a restart', async () => {
    const v = venue();
    v.w.books['SOL'] = { bids: [[99.9, 50]], asks: [[100.1, 50]] };
    expect((await v.ex.open('SOL', 'long', 100, undefined, { clientOrderId: 'card-7' })).ok).toBe(true);
    const before = readFileSync(v.file, 'utf8');
    expect(await v.ex.open('SOL', 'long', 100, undefined, { clientOrderId: 'card-7' })).toMatchObject({ ok: false, error: 'duplicate order id' });
    const restarted = venue({ dir: v.dir, api: v.api });
    expect(await restarted.ex.reduce('SOL', 1, { clientOrderId: 'card-7' })).toMatchObject({ ok: false, error: 'duplicate order id' });
    expect(readFileSync(v.file, 'utf8')).toBe(before);
    expect((await restarted.ex.getPositions())[0]).toMatchObject({ symbol: 'SOL', side: 'long', size: 1 });
  });

  it('converts kPEPE contracts (1,000 PEPE each) to coins and back, the stop included', async () => {
    const v = venue();
    v.w.books['kPEPE'] = { bids: [[0.004, 1e6]], asks: [[0.004, 1e6]] };
    const f = await v.ex.open('PEPE', 'long', 100, 0.0000036);
    expect(f).toMatchObject({ ok: true, symbol: 'PEPE', qty: 25_000_000, stop: { placed: true } });
    expect(f.avgPrice).toBeCloseTo(0.000004, 12);
    expect(f.stop!.requested).toBeCloseTo(0.0000036, 12);
    expect(read(v.file).positions['kPEPE']).toMatchObject({ szi: 25000, stop: { triggerPx: 0.0036, sz: 25000 } });
    const [p] = await v.ex.getPositions();
    expect(p).toMatchObject({ symbol: 'PEPE', side: 'long', size: 25_000_000 });
    expect(p!.entry).toBeCloseTo(0.000004, 12);
  });
});

describe('HyperliquidPaper: positions, liquidation and stops', () => {
  it('computes the cross-margin liquidation price like Hyperliquid, long and short', () => {
    expect(crossLiqPx(-0.1, 3000, 0.02, 1000, 0)).toBeCloseTo(12745.1, 1);
    expect(crossLiqPx(0.1, 3000, 0.02, 1000, 0)).toBeUndefined(); // the account covers any fall
    expect(crossLiqPx(0.1, 3000, 0.02, 20, 0)).toBeCloseTo(2857.14, 2);
    expect(crossLiqPx(0.1, 3000, 0.02, 1, 400)).toBe(3000); // already under maintenance: clamped to the mark
  });

  it("shows ROE as Hyperliquid does, and counts the other positions' maintenance margin", async () => {
    const v = venue();
    seed(v.file, { ETH: { szi: 0.1, entryPx: 3000, leverage: 3 }, SOL: { szi: 1, entryPx: 90, leverage: 3 } }, 10);
    const ps = await v.ex.getPositions();
    const eth = ps.find((p) => p.symbol === 'ETH')!;
    const sol = ps.find((p) => p.symbol === 'SOL')!;
    expect(sol).toMatchObject({ side: 'long', size: 1, entry: 90, mark: 100, leverage: 3, unrealizedPnl: 10 });
    expect(sol.pnlPct).toBeCloseTo((10 / 30) * 100, 8); // +$10 on $30 of margin
    // equity 10 cash + 10 SOL uPnL = 20; SOL's maintenance margin 1 x 100 / (2 x 20) = 2.5
    expect(eth.liqPrice).toBeCloseTo((0.1 * 3000 + 2.5 - 20) / (0.1 - 0.1 * 0.02), 6);
  });

  it('refuses a stop on the wrong side; a crossed stop closes against the bids, but never from selfCheck', async () => {
    const v = venue();
    v.w.books['SOL'] = { bids: [[99.9, 50]], asks: [[100.1, 50]] };
    const wrong = await v.ex.open('SOL', 'long', 150, 105);
    expect(wrong).toMatchObject({ ok: true, stop: { placed: false, error: 'stop is on the wrong side of 100.1' } });
    const ok = await v.ex.open('SOL', 'long', 150, 95, { clientOrderId: 's2' });
    expect(ok.stop).toMatchObject({ placed: true, requested: 95, id: 'HLS-2' });
    v.w.marks['SOL'] = 94.5;
    v.w.books['SOL'] = { bids: [[94.4, 2], [80, 100]], asks: [[94.6, 50]] };
    const before = readFileSync(v.file, 'utf8');
    await v.ex.selfCheck();
    expect(readFileSync(v.file, 'utf8')).toBe(before); // the doctor never changes the book
    // 3 SOL long; the stop sells within 10% of 95 (85.5): 2 at 94.4 fill, the bid at 80 is past the limit
    expect(await v.ex.getPositions()).toMatchObject([{ symbol: 'SOL', size: 1 }]);
    expect(v.logs.some((m) => /stop hit: sold 2 SOL @ 94.4/.test(m))).toBe(true);
    expect(read(v.file).positions['SOL']!.stop).toBeUndefined(); // spent
  });

  it('keeps showing paper positions when the mainnet API stops answering', async () => {
    const v = venue();
    seed(v.file, { SOL: { szi: 2, entryPx: 90, leverage: 3 } });
    expect((await v.ex.getPositions())[0]).toMatchObject({ mark: 100 });
    v.w.metaDown = true;
    expect((await v.ex.getPositions())[0]).toMatchObject({ symbol: 'SOL', size: 2, mark: 100 }); // the last mark seen
    const cold = venue({ dir: v.dir, api: v.api });
    expect((await cold.ex.getPositions())[0]).toMatchObject({ symbol: 'SOL', size: 2, mark: 90 }); // none seen yet: the entry
  });
});

describe('HyperliquidPaper: one book, shared safely', () => {
  it('queues changes: two opens and a read at once lose nothing, and a refusal does not jam the queue', async () => {
    const v = venue();
    v.w.books['SOL'] = { bids: [[99.9, 50]], asks: [[100.1, 50]] };
    const [a, bad, b, ps] = await Promise.all([v.ex.open('SOL', 'long', 100), v.ex.open('NOPE', 'long', 100), v.ex.open('SOL', 'long', 100), v.ex.getPositions()]);
    expect([a.ok, bad.ok, b.ok]).toEqual([true, false, true]);
    expect(ps[0]?.size).toBe(2);
    expect(read(v.file).seq).toBe(2);
  });

  it("sees another process's reset, and refuses to trade on a corrupt book without touching it", async () => {
    const a = venue();
    a.w.books['SOL'] = { bids: [[99.9, 50]], asks: [[100.1, 50]] };
    await a.ex.open('SOL', 'long', 100);
    await venue({ dir: a.dir, api: a.api }).ex.reset(); // e.g. `npm run testnet:seed reset` while the server runs
    expect(await a.ex.getPositions()).toEqual([]);
    writeFileSync(a.file, '{"v":1, oops');
    expect(await a.ex.open('SOL', 'long', 100)).toMatchObject({ ok: false, error: 'paper book unreadable' });
    expect(await a.ex.reduce('SOL', 1)).toMatchObject({ ok: false, error: 'paper book unreadable' });
    expect(readFileSync(a.file, 'utf8')).toBe('{"v":1, oops');
    const c = await a.ex.selfCheck();
    expect(c.ok).toBe(true);
    expect(c.todo).toMatch(/^fix or delete .*hyperliquid-paper\.json$/);
  });
});
