import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { FundingBoard } from '../src/desk/board.js';
import { aprPct, bestCarry, cardWorthy, DEFAULT_PARAMS, evaluate, hourly, rankHedgeVenues, realizedAprPct, scan, walk, withBooks } from '../src/desk/carry.js';
import { PaperBook, PaperVenue, liqEstimate } from '../src/desk/paper.js';
import { statusCard, type Card } from '@eyeline/conversation-kit';
import { Desk, type DeskEvent } from '../src/desk/desk.js';
import { DeskLens, type DeskHost } from '../src/desk/lens.js';
import { commonLot, PairBook, PairExecutor, pairHealth, roundLot, type Pair } from '../src/desk/pairs.js';
import type { Book, FundingPrint, LegFill, LegVenue, LotRule, PerpTicker, VenueFeed, VenueId } from '../src/desk/types.js';
import { BinanceFeed } from '../src/desk/venues/binance.js';
import { BybitFeed } from '../src/desk/venues/bybit.js';
import { splitMultiplier } from '../src/desk/venues/common.js';
import { DeribitFeed, deribitCoin } from '../src/desk/venues/deribit.js';
import { HlPublic, HyperliquidFeed, hlCoin } from '../src/desk/venues/hyperliquid.js';
import { OkxFeed } from '../src/desk/venues/okx.js';
import { Journal, journalCsv, verifyLines } from '../src/journal.js';
import { Store } from '../src/store.js';
import { carryReport } from '../src/desk/telegram.js';
import { registerJournalBot } from '../src/journal-bot.js';
import type { AnchorService } from '../src/anchor-service.js';
import type { TelegramBot } from '../src/integrations/telegram-bot.js';

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'desk');
const fx = (name: string) => readFileSync(join(FX, name), 'utf8');

/** fetch that answers from fixtures by URL (or POST body type); anything else fails like a dead host. */
function fakeFetch(routes: [match: (url: string, body: string) => boolean, file: string | (() => unknown)][]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? init.body : '';
    for (const [m, f] of routes) {
      if (m(url, body)) return new Response(typeof f === 'string' ? fx(f) : JSON.stringify(f()), { status: 200 });
    }
    throw new Error(`ETIMEDOUT ${url}`);
  }) as typeof fetch;
}

const NOW = 1_795_674_920_000;

describe('venue feeds (recorded live responses)', () => {
  it('Bybit: USDT perps only, 1000PEPE divided back to one PEPE, interval from the ticker', async () => {
    const f = new BybitFeed({ now: () => NOW, fetchImpl: fakeFetch([[(u) => u.includes('/tickers'), 'bybit-tickers.json'], [(u) => u.includes('instruments-info'), 'bybit-instruments.json']]) });
    const t = await f.tickers();
    expect(t.map((x) => x.symbol).sort()).toEqual(['BTC', 'PEPE', 'SOL']); // SOLPERP (USDC) and dated futures skipped
    const sol = t.find((x) => x.symbol === 'SOL')!;
    expect(sol).toMatchObject({ venue: 'bybit', market: 'SOLUSDT', mult: 1, intervalH: 8, source: 'Bybit' });
    expect(sol.bid).toBeLessThanOrEqual(sol.ask!);
    const pepe = t.find((x) => x.symbol === 'PEPE')!;
    expect(pepe.mult).toBe(1000);
    expect(pepe.mark!).toBeLessThan(0.01); // per coin, not per 1000
    expect(await f.lot('SOL')).toMatchObject({ step: 0.1, min: 0.1 });
    const lp = await f.lot('PEPE');
    expect(lp!.step).toBe(100 * 1000 >= lp!.step ? lp!.step : NaN); // scaled by the multiplier
    expect(lp!.step % 1000).toBe(0);
  });

  it('Hyperliquid: hourly funding, kPEPE -> PEPE x1000, next settlement from predictedFundings', async () => {
    const hl = new HlPublic({ now: () => NOW, fetchImpl: fakeFetch([[(_, b) => b.includes('metaAndAssetCtxs'), 'hl-meta.json'], [(_, b) => b.includes('predictedFundings'), 'hl-predicted.json'], [(_, b) => b.includes('l2Book'), 'hl-book.json']]) });
    const f = new HyperliquidFeed(hl);
    const t = await f.tickers();
    expect(t.map((x) => x.symbol).sort()).toEqual(['BTC', 'PEPE', 'SOL']);
    const sol = t.find((x) => x.symbol === 'SOL')!;
    expect(sol).toMatchObject({ intervalH: 1, market: 'SOL', nextAt: 1795672800000 });
    expect(t.find((x) => x.symbol === 'PEPE')).toMatchObject({ market: 'kPEPE', mult: 1000 });
    const b = await f.book('SOL');
    expect(b.bids[0]![0]).toBeLessThan(b.asks[0]![0]);
    expect(await f.lot('SOL')).toMatchObject({ step: 0.01 });
  });

  it('Binance: falls back to Hyperliquid predictedFundings when fapi does not answer; funding only, never a book', async () => {
    const hl = new HlPublic({ now: () => NOW, fetchImpl: fakeFetch([[(_, b) => b.includes('predictedFundings'), 'hl-predicted.json']]) });
    const f = new BinanceFeed({ hl, now: () => NOW, fetchImpl: fakeFetch([]) });
    const t = await f.tickers();
    const sol = t.find((x) => x.symbol === 'SOL')!;
    expect(sol).toMatchObject({ source: 'Binance via Hyperliquid', intervalH: 8, rate: 0.00006696 });
    expect(sol.bid).toBeUndefined();
    expect(f.viaHyperliquid).toBe(true);
    await expect(f.book('SOL')).rejects.toThrow(/unreachable/);
  });

  it('Binance direct: premiumIndex + bookTicker + fundingInfo, 1000PEPE handled', async () => {
    const f = new BinanceFeed({
      now: () => NOW,
      fetchImpl: fakeFetch([
        [(u) => u.includes('premiumIndex'), 'binance-premium.json'],
        [(u) => u.includes('bookTicker'), () => [{ symbol: 'SOLUSDT', bidPrice: '70.87', askPrice: '70.88' }]],
        [(u) => u.includes('fundingInfo'), () => [{ symbol: 'SOLUSDT', fundingIntervalHours: 4 }]],
      ]),
    });
    const t = await f.tickers();
    expect(t.find((x) => x.symbol === 'SOL')).toMatchObject({ source: 'Binance', intervalH: 4, bid: 70.87, ask: 70.88 });
    expect(t.find((x) => x.symbol === 'PEPE')!.mult).toBe(1000);
  });

  it('Deribit: linear USDC perpetuals only, funding_8h as the 8-hour rate, hourly realized history', async () => {
    const f = new DeribitFeed({
      now: () => NOW,
      fetchImpl: fakeFetch([
        [(u) => u.includes('get_book_summary_by_currency'), 'deribit-summary.json'],
        [(u) => u.includes('get_instruments'), 'deribit-instruments.json'],
        [(u) => u.includes('get_funding_rate_history'), 'deribit-fhist.json'],
      ]),
    });
    const t = await f.tickers();
    expect(t.map((x) => x.symbol).sort()).toEqual(['BTC', 'PEPE', 'SOL']); // dated futures skipped
    expect(t.find((x) => x.symbol === 'PEPE')!.mult).toBe(1000);
    expect(t.find((x) => x.symbol === 'SOL')).toMatchObject({ intervalH: 8, continuous: true, market: 'SOL_USDC-PERPETUAL' });
    expect(await f.lot('SOL')).toMatchObject({ step: 0.001, min: 0.001, taker: 0.00035 });
    const h = await f.fundingHistory('SOL', 0, NOW);
    expect(h.length).toBe(36);
    expect(h.every((p) => Number.isFinite(p.rate))).toBe(true);
    expect(deribitCoin('1000PEPE_USDC-PERPETUAL')).toEqual({ coin: 'PEPE', mult: 1000 });
    expect(deribitCoin('BTC-PERPETUAL')).toBeNull(); // inverse: not used
  });

  it('OKX: contracts converted to coins, interval from the two funding times (documented v5 shapes)', async () => {
    const f = new OkxFeed({
      now: () => NOW,
      fetchImpl: fakeFetch([
        [(u) => u.includes('/market/tickers'), () => ({ code: '0', data: [{ instId: 'SOL-USDT-SWAP', bidPx: '70.8', askPx: '70.81', last: '70.8', volCcy24h: '1000000' }] })],
        [(u) => u.includes('mark-price'), () => ({ code: '0', data: [{ instId: 'SOL-USDT-SWAP', markPx: '70.805' }] })],
        [(u) => u.includes('funding-rate?'), () => ({ code: '0', data: [{ instId: 'SOL-USDT-SWAP', fundingRate: '0.0002', fundingTime: '1795680000000', nextFundingTime: '1795694400000' }, { instId: 'BTC-USD-SWAP', fundingRate: '0.0001', fundingTime: '1', nextFundingTime: '2' }] })],
        [(u) => u.includes('instruments'), () => ({ code: '0', data: [{ instId: 'SOL-USDT-SWAP', ctVal: '1', lotSz: '0.01', minSz: '0.01' }] })],
        [(u) => u.includes('/market/books'), () => ({ code: '0', data: [{ bids: [['70.8', '5', '0', '1']], asks: [['70.81', '3', '0', '1']] }] })],
      ]),
    });
    const t = await f.tickers();
    expect(t).toHaveLength(1); // coin-margined swap skipped
    expect(t[0]).toMatchObject({ symbol: 'SOL', intervalH: 4, rate: 0.0002, bid: 70.8, mark: 70.805 });
    expect((await f.book('SOL')).asks[0]).toEqual([70.81, 3]);
    expect(await f.lot('SOL')).toEqual({ step: 0.01, min: 0.01 });
  });

  it('name parsing', () => {
    expect(splitMultiplier('1000PEPE')).toEqual({ coin: 'PEPE', mult: 1000 });
    expect(splitMultiplier('1INCH')).toEqual({ coin: '1INCH', mult: 1 });
    expect(hlCoin('kPEPE')).toEqual({ coin: 'PEPE', mult: 1000 });
    expect(hlCoin('SOL')).toEqual({ coin: 'SOL', mult: 1 });
    expect(BybitFeed.parse('SOLPERP')).toBeNull();
  });
});

/* ------------------------------ carry math ------------------------------ */

const tk = (venue: VenueId, rate: number, intervalH: number, bid = 100, ask = 100.02, extra: Partial<PerpTicker> = {}): PerpTicker => ({
  venue,
  symbol: 'SOL',
  market: 'SOL',
  mult: 1,
  bid,
  ask,
  mark: (bid + ask) / 2,
  rate,
  intervalH,
  at: NOW,
  source: venue,
  ...extra,
});

describe('carry engine', () => {
  it('compares funding per hour: 0.01%/8h on Bybit equals 0.00125%/1h on Hyperliquid (no carry)', () => {
    expect(hourly(tk('bybit', 0.0001, 8))).toBeCloseTo(hourly(tk('hyperliquid', 0.0000125, 1)), 12);
    expect(bestCarry('SOL', [tk('bybit', 0.0001, 8), tk('hyperliquid', 0.0000125, 1)])).toBeNull();
  });

  it('net APR = funding spread over the hold minus fees, spread both ways and adverse basis', () => {
    const s = tk('bybit', 0.0004, 8, 100, 100.02); // 0.005%/h
    const l = tk('hyperliquid', -0.00002, 1, 100, 100.02); // -0.002%/h
    const c = evaluate('SOL', s, l, { shortPx: 100, longPx: 100.02, shortMid: 100.01, longMid: 100.01 }, { sizeUsd: 500, holdH: 168, fees: DEFAULT_PARAMS.fees });
    expect(c.grossAprPct).toBeCloseTo(0.00007 * 8760 * 100, 6); // 61.32%
    expect(c.feesPct).toBeCloseTo(2 * (0.00055 + 0.00045) * 100, 9); // 0.2%
    const slip = 2 * (0.01 / 100.01 + 0.01 / 100.01) * 100;
    expect(c.slippagePct).toBeCloseTo(slip, 9);
    expect(c.basisPct).toBeCloseTo(0, 9);
    const net = 0.00007 * 168 * 100 - 0.2 - slip;
    expect(c.netAprPct).toBeCloseTo((net / 168) * 8760, 6);
    expect(c.breakevenH).toBeCloseTo((0.2 + slip) / (0.00007 * 100), 6);
  });

  it('picks the highest and lowest hourly funding among tradable venues; funding-only venues are never legs', () => {
    const list = [tk('bybit', 0.0004, 8), tk('hyperliquid', -0.00002, 1), tk('deribit', 0.0001, 8), { ...tk('binance', 0.002, 8), bid: undefined, ask: undefined }];
    const c = bestCarry('SOL', list)!;
    expect([c.short.venue, c.long.venue]).toEqual(['bybit', 'hyperliquid']);
    const noHl = bestCarry('SOL', list, { ...DEFAULT_PARAMS, tradable: (v) => v !== 'hyperliquid' })!;
    expect(noHl.long.venue).toBe('deribit');
  });

  it('refuses pairs whose prices disagree by more than 2% (same ticker, different coin)', () => {
    expect(bestCarry('SOL', [tk('bybit', 0.0004, 8, 100, 100.1), tk('hyperliquid', -0.00002, 1, 110, 110.1)])).toBeNull();
  });

  it('skips thin markets by open interest', () => {
    expect(bestCarry('SOL', [tk('bybit', 0.0004, 8, 100, 100.02, { oiUsd: 1e6 }), tk('hyperliquid', -0.00002, 1)])).toBeNull();
  });

  it('walks the book for size; too little depth gives nothing', () => {
    expect(walk([[10, 1], [11, 1]], 1.5)).toEqual({ avgPx: (10 + 5.5) / 1.5, filled: 1.5 });
    const c = bestCarry('SOL', [tk('bybit', 0.0004, 8), tk('hyperliquid', -0.00002, 1)])!;
    const deep = { bids: [[100, 100]] as [number, number][], asks: [[100.02, 100]] as [number, number][] };
    const thin = { bids: [[100, 0.5]] as [number, number][], asks: [[100.02, 0.5]] as [number, number][] };
    expect(withBooks(c, tk('bybit', 0.0004, 8), tk('hyperliquid', -0.00002, 1), { short: deep, long: deep }, DEFAULT_PARAMS)!.fromBooks).toBe(true);
    expect(withBooks(c, tk('bybit', 0.0004, 8), tk('hyperliquid', -0.00002, 1), { short: thin, long: deep }, DEFAULT_PARAMS)).toBeNull();
  });

  it('card rules: >= 15% net APR and breakeven within 72 h', () => {
    const good = bestCarry('SOL', [tk('bybit', 0.0004, 8), tk('hyperliquid', -0.00002, 1)])!;
    expect(cardWorthy(good)).toBe(true);
    const weak = bestCarry('SOL', [tk('bybit', 0.00012, 8), tk('hyperliquid', 0, 1)])!;
    expect(weak.netAprPct).toBeLessThan(15);
    expect(cardWorthy(weak)).toBe(false);
  });

  it('realized spread from settled prints, and scan ranks coins by net APR', () => {
    const p = (rate: number): FundingPrint => ({ at: 0, rate });
    expect(realizedAprPct([p(0.0001), p(0.0001), p(0.0001)], Array.from({ length: 24 }, () => p(-0.00001)), 24)).toBeCloseTo(aprPct((0.0003 + 0.00024) / 24), 9);
    const eth = [tk('bybit', 0.0008, 8), tk('hyperliquid', -0.00002, 1)].map((t) => ({ ...t, symbol: 'ETH' }));
    const sol = [tk('bybit', 0.0004, 8), tk('hyperliquid', -0.00002, 1)];
    expect(scan(new Map([['SOL', sol], ['ETH', eth]])).map((c) => c.symbol)).toEqual(['ETH', 'SOL']);
  });

  it('hedge venues: a short goes where funding pays the short most, after fees', () => {
    const r = rankHedgeVenues([tk('bybit', 0.0004, 8), tk('hyperliquid', -0.00002, 1), tk('deribit', 0.0001, 8)], 'short');
    expect(r.map((x) => x.venue)).toEqual(['bybit', 'deribit', 'hyperliquid']);
    expect(r[2]!.earnAprPct).toBeLessThan(0); // shorting on HL would pay funding
  });
});

/* ------------------------------ journal ------------------------------ */

describe('decision journal', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'eyeline-journal-'));
  const day = new Date(NOW).toISOString().slice(0, 10);

  it('chains entries and verifies; resumes the chain after a restart', () => {
    const d = dir();
    let t = NOW;
    const j = new Journal(d, () => t++);
    j.append({ event: 'offered', actor: 'lens', card: { id: 'c1', rev: 0, title: '▶ OPEN SOL CARRY $200/LEG?', lines: ['short Bybit | long HL'] }, quote: 'put on the SOL carry' });
    j.append({ event: 'confirmed', actor: 'lens', dwellMs: 1840 });
    const j2 = new Journal(d, () => t++);
    const e3 = j2.append({ event: 'pair_opened', actor: 'lens', symbol: 'SOL' });
    expect(e3.seq).toBe(3);
    expect(j2.verify(day)).toMatchObject({ ok: true, entries: 3, head: e3.hash });
    expect(journalCsv(j2.read(day)).split('\n')).toHaveLength(4);
  });

  it('catches an edited, deleted or reordered line', () => {
    const d = dir();
    let t = NOW;
    const j = new Journal(d, () => t++);
    for (const event of ['offered', 'confirmed', 'filled', 'filled', 'pair_opened'] as const) j.append({ event, actor: 'lens', symbol: 'SOL' });
    const file = join(d, `${day}.jsonl`);
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(verifyLines(day, lines).ok).toBe(true);
    const edited = [...lines];
    edited[2] = edited[2]!.replace('"SOL"', '"ETH"');
    expect(verifyLines(day, edited)).toMatchObject({ ok: false, brokenAtLine: 3, reason: expect.stringMatching(/edited/) });
    expect(verifyLines(day, [lines[0]!, lines[2]!, lines[3]!, lines[4]!])).toMatchObject({ ok: false, brokenAtLine: 2 });
    expect(verifyLines(day, [lines[1]!, lines[0]!, ...lines.slice(2)])).toMatchObject({ ok: false, brokenAtLine: 1 });
    writeFileSync(file, `${edited.join('\n')}\n`);
    expect(j.verify(day).ok).toBe(false);
  });
});

/* ------------------------------ paper + pairs ------------------------------ */

class MemFeed implements VenueFeed {
  books = new Map<string, Book>();
  history: FundingPrint[] = [];
  lotRule: LotRule = { step: 0.01, min: 0.01 };
  rate = 0.0001;
  constructor(
    readonly id: VenueId,
    public mark = 100,
  ) {}
  async tickers(): Promise<PerpTicker[]> {
    return [tk(this.id, this.rate, 8, this.mark - 0.01, this.mark + 0.01, { at: Date.now() })];
  }
  async book(symbol: string): Promise<Book> {
    return this.books.get(symbol) ?? { venue: this.id, symbol, bids: [[this.mark - 0.01, 1000]], asks: [[this.mark + 0.01, 1000]], at: Date.now() };
  }
  async lot(): Promise<LotRule> {
    return this.lotRule;
  }
  async fundingHistory(_s: string, from: number, to: number): Promise<FundingPrint[]> {
    return this.history.filter((p) => p.at > from && p.at <= to);
  }
}

function deskFixture() {
  const feeds = { bybit: new MemFeed('bybit'), hyperliquid: new MemFeed('hyperliquid') };
  const board = new FundingBoard([feeds.bybit, feeds.hyperliquid]);
  const store = new Store(mkdtempSync(join(tmpdir(), 'eyeline-desk-')));
  const paper = new PaperBook(store);
  const journal = new Journal(store.path('journal'));
  const venues: Partial<Record<VenueId, LegVenue>> = { bybit: new PaperVenue('bybit', board, paper), hyperliquid: new PaperVenue('hyperliquid', board, paper) };
  const book = new PairBook(store);
  const exec = new PairExecutor((v) => venues[v]!, book, board, journal);
  return { feeds, board, store, paper, journal, venues, book, exec };
}

const carryFor = () => bestCarry('SOL', [tk('bybit', 0.0004, 8), tk('hyperliquid', -0.00002, 1)])!;

/** A venue that refuses (or refuses only reduce-only orders) - for the both-or-none paths. */
function refusing(inner: LegVenue, o: { all?: boolean; reduce?: boolean }): LegVenue {
  return {
    id: inner.id,
    mode: inner.mode,
    label: inner.label,
    lot: (s) => inner.lot(s),
    position: (s) => inner.position(s),
    market: async (s, side, qty, opt): Promise<LegFill> => {
      if (o.all || (o.reduce && opt.reduceOnly)) return { ok: false, venue: inner.id, symbol: s, side, qty: 0, mode: inner.mode, error: 'venue refused' };
      return inner.market(s, side, qty, opt);
    },
  };
}

describe('paper twin', () => {
  it('fills by walking the live book at the venue fee; reduce-only never flips; one client id fills once', async () => {
    const { feeds, board, paper } = deskFixture();
    await board.refresh();
    feeds.bybit.books.set('SOL', { venue: 'bybit', symbol: 'SOL', bids: [[99.99, 1], [99.9, 10]], asks: [[100.01, 1], [100.1, 10]], at: NOW });
    const v = new PaperVenue('bybit', board, paper);
    const f = await v.market('SOL', 'sell', 2, { clientId: 'x1' });
    expect(f).toMatchObject({ ok: true, qty: 2, mode: 'paper' });
    expect(f.avgPx).toBeCloseTo((99.99 + 99.9) / 2, 9);
    expect(f.feeUsd).toBeCloseTo(f.avgPx! * 2 * 0.00055, 9);
    expect(await v.market('SOL', 'sell', 2, { clientId: 'x1' })).toEqual(f); // idempotent
    const r = await v.market('SOL', 'buy', 5, { reduceOnly: true, clientId: 'x2' });
    expect(r.qty).toBe(2); // capped at the position
    expect(await v.position('SOL')).toBeNull();
    expect((await v.market('SOL', 'buy', 1, { reduceOnly: true, clientId: 'x3' })).error).toBe('nothing to reduce');
    expect(liqEstimate(100, 'short', 3, 0.005)).toBeCloseTo(132.83, 2);
    expect(liqEstimate(100, 'long', 3, 0.005)).toBeCloseTo(67.17, 2);
  });
});

describe('pair executor: both legs or none', () => {
  it('opens both legs with the same quantity on a common lot grid, and journals it', async () => {
    const { board, exec, book, journal } = deskFixture();
    await board.refresh();
    const r = await exec.open(carryFor(), 200, { clientId: 'card1', actor: 'lens' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pair.short.qty).toBe(r.pair.long.qty);
    expect(r.pair.short.qty).toBe(1.99); // $200 / 100.01, rounded down to the 0.01 grid
    expect(book.open()).toHaveLength(1);
    expect(journal.read(new Date().toISOString().slice(0, 10)).map((e) => e.event)).toEqual(['filled', 'filled', 'pair_opened']);
  });

  it('unwinds the first leg when the second is refused', async () => {
    const { board, venues, book, journal, store } = deskFixture();
    await board.refresh();
    const exec = new PairExecutor((v) => (v === 'hyperliquid' ? refusing(venues.hyperliquid!, { all: true }) : venues[v]!), book, board, journal);
    const r = await exec.open(carryFor(), 200, { clientId: 'card2', actor: 'lens' });
    expect(r).toMatchObject({ ok: false, stage: 'leg2' });
    expect(await venues.bybit!.position('SOL')).toBeNull(); // nothing left behind
    expect(book.open()).toHaveLength(0);
    expect(journal.read(new Date().toISOString().slice(0, 10)).map((e) => e.event)).toContain('unwound');
    expect(store.read('desk/pairs.json', { pairs: [] }).pairs).toHaveLength(0);
  });

  it('reports UNHEDGED when the unwind fails too', async () => {
    const { board, venues, book, journal } = deskFixture();
    await board.refresh();
    const exec = new PairExecutor(
      (v) => (v === 'hyperliquid' ? refusing(venues.hyperliquid!, { all: true }) : refusing(venues.bybit!, { reduce: true })),
      book,
      board,
      journal,
    );
    const r = await exec.open(carryFor(), 200, { clientId: 'card3', actor: 'lens' });
    expect(r).toMatchObject({ ok: false, stage: 'unwind', unhedged: true });
    expect(journal.read(new Date().toISOString().slice(0, 10)).map((e) => e.event)).toContain('unhedged');
  });

  it('trims both legs together, then closes', async () => {
    const { board, exec, book } = deskFixture();
    await board.refresh();
    const o = await exec.open(carryFor(), 400, { clientId: 'card4', actor: 'lens' });
    if (!o.ok) throw new Error(o.error);
    const t = await exec.trim(o.pair.id, 0.25, { clientId: 'card5', actor: 'lens' });
    expect(t.ok).toBe(true);
    expect(o.pair.short.qty).toBeCloseTo(3, 6); // 3.99 - 0.99
    expect(o.pair.long.qty).toBeCloseTo(3, 6);
    const c = await exec.trim(o.pair.id, 1, { clientId: 'card6', actor: 'lens' });
    expect(c.ok).toBe(true);
    expect(book.get(o.pair.id)!.status).toBe('closed');
  });

  it('books funding from settled history: the short earns positive funding, the long pays it', async () => {
    const { board, exec, feeds } = deskFixture();
    await board.refresh();
    const o = await exec.open(carryFor(), 200, { clientId: 'card7', actor: 'lens' });
    if (!o.ok) throw new Error(o.error);
    const t0 = Date.now() - 10_000;
    o.pair.short.fundedUntil = o.pair.long.fundedUntil = t0;
    feeds.bybit.history = [{ at: t0 - 1, rate: 9 }, { at: t0 + 1000, rate: 0.0004 }]; // before the open: not ours
    feeds.hyperliquid.history = [{ at: t0 + 1000, rate: -0.00002 }, { at: t0 + 2000, rate: -0.00002 }];
    const q = o.pair.short.qty;
    const got = await exec.accrue(o.pair);
    expect(o.pair.short.fundingUsd).toBeCloseTo(0.0004 * q * 100, 6);
    expect(o.pair.long.fundingUsd).toBeCloseTo(2 * 0.00002 * q * 100, 6);
    expect(got).toBeCloseTo(0.0004 * q * 100 + 2 * 0.00002 * q * 100, 6);
    expect(await exec.accrue(o.pair)).toBe(0); // booked once
  });

  it('lot grid: least common multiple of both steps, no float dust', () => {
    expect(commonLot({ step: 0.1, min: 0.1 }, { step: 0.01, min: 0.01 }).step).toBeCloseTo(0.1, 12);
    expect(commonLot({ step: 0.25, min: 0.25 }, { step: 0.1, min: 0.1 }).step).toBeCloseTo(0.5, 12);
    expect(roundLot(2.8299999, { step: 0.01, min: 0.01 })).toBe(2.82);
    expect(roundLot(0.3, { step: 0.1, min: 0.1 })).toBe(0.3);
  });
});

describe('leg guard and flip', () => {
  it('measures each leg against its own liquidation price and escalates at 15% / 8%', async () => {
    const { board, exec, feeds, venues } = deskFixture();
    await board.refresh();
    const o = await exec.open(carryFor(), 200, { clientId: 'card8', actor: 'lens' });
    if (!o.ok) throw new Error(o.error);
    const health = async () => pairHealth(o.pair, { short: await venues.bybit!.position('SOL'), long: await venues.hyperliquid!.position('SOL') }, board);
    expect((await health()).level).toBe('ok');
    // short liquidates ~32.8% above entry at 3x: +20% leaves ~10% -> attention; +25% leaves ~6% -> urgent
    feeds.bybit.mark = 120;
    feeds.hyperliquid.mark = 120;
    await board.refresh();
    let h = await health();
    expect(h.worst.leg.side).toBe('short');
    expect(h.level).toBe('attention');
    board.setDemoShock('SOL', 125 / 120);
    h = await health();
    expect(h.level).toBe('urgent');
    expect(h.worst.distPct!).toBeLessThan(8);
    board.setDemoShock('SOL', 1);
  });

  it('a leg whose venue gives funding only borrows its partner mark, so a hedge nets out', async () => {
    const { board, exec, feeds } = deskFixture();
    await board.refresh();
    const o = await exec.open(carryFor(), 200, { clientId: 'card10', actor: 'lens' });
    if (!o.ok) throw new Error(o.error);
    feeds.hyperliquid.mark = 90; // price falls 10% everywhere...
    feeds.bybit.tickers = async () => [{ ...tk('bybit', 0.0001, 8), bid: undefined, ask: undefined, mark: undefined, at: Date.now() }]; // ...but Bybit answers funding only
    await board.refresh();
    const h = pairHealth(o.pair, { short: null, long: null }, board);
    expect(h.short.mark).toBe(90);
    expect(Math.abs(h.upnlUsd)).toBeLessThan(0.5); // short gains what the long loses
  });

  it('flags a flip when the venues now pay the other way', async () => {
    const { board, exec } = deskFixture();
    await board.refresh();
    const o = await exec.open(carryFor(), 200, { clientId: 'card9', actor: 'lens' });
    if (!o.ok) throw new Error(o.error);
    // MemFeed tickers: both venues at 0.0001/8h -> spread 0 -> not flipped
    expect(pairHealth(o.pair, { short: null, long: null }, board).flipped).toBe(false);
    const swapped = { ...o.pair, short: { ...o.pair.short, venue: 'hyperliquid' as VenueId }, long: { ...o.pair.long, venue: 'bybit' as VenueId } };
    const fb = new FundingBoard([
      { ...new MemFeed('hyperliquid'), id: 'hyperliquid', tickers: async () => [tk('hyperliquid', -0.0001, 1, 99.99, 100.01, { at: Date.now() })], book: async () => { throw new Error('x'); }, lot: async () => null, fundingHistory: async () => [] },
      { ...new MemFeed('bybit'), id: 'bybit', tickers: async () => [tk('bybit', 0.0001, 8, 99.99, 100.01, { at: Date.now() })], book: async () => { throw new Error('x'); }, lot: async () => null, fundingHistory: async () => [] },
    ]);
    await fb.refresh();
    expect(pairHealth(swapped, { short: null, long: null }, fb).flipped).toBe(true);
  });
});

/* ------------------------- liquidation + the experiment's rule ------------------------- */

function deskRig() {
  const feeds = { bybit: new MemFeed('bybit'), hyperliquid: new MemFeed('hyperliquid') };
  let skew = 0;
  const board = new FundingBoard([feeds.bybit, feeds.hyperliquid], { now: () => Date.now() + skew });
  const store = new Store(mkdtempSync(join(tmpdir(), 'eyeline-desk-')));
  const journal = new Journal(store.path('journal'));
  const desk = new Desk(board, store, journal);
  desk.owner = true; // as if start() took the lock, without its timers
  const events: DeskEvent[] = [];
  desk.on((e) => events.push(e));
  const later = (ms: number) => (skew += ms); // lets the 5 s book cache expire
  const move = async (mark: number) => {
    later(10_000); // past the 5 s book cache, so closes fill at the new price
    feeds.bybit.mark = mark;
    feeds.hyperliquid.mark = mark;
    await board.refresh();
  };
  return { feeds, board, store, journal, desk, events, later, move };
}

describe('the pair-open result on the lens', () => {
  it('prints fills as a trader reads them: SOL @ 70.96, never 70.960', async () => {
    const { feeds, board, journal, desk } = deskRig();
    feeds.bybit.mark = 70.96;
    feeds.hyperliquid.mark = 70.96;
    await board.refresh();
    const results: { title: string; lines: string[] }[] = [];
    const host: DeskHost = {
      push: () => undefined,
      result: (title, lines) => void results.push({ title, lines }),
      toast: () => undefined,
      undo: async () => ({ go: true }),
      clientId: (id) => `c-${id}`,
      nowMs: () => Date.now(),
      session: () => undefined,
      budget: () => null,
      spent: () => undefined,
      journal,
      log: () => undefined,
    };
    const card = statusCard('▶ OPEN SOL CARRY $200/LEG?', [], Date.now(), 90, 'decision');
    await new DeskLens(desk, host).open({ symbol: 'SOL', usd: 200, short: 'bybit', long: 'hyperliquid' }, card);
    const done = results.find((r) => r.title === 'DONE: SOL PAIR OPEN');
    expect(done, JSON.stringify(results)).toBeDefined();
    expect(done!.lines[0]).toMatch(/^short 2\.8\d? @ 70\.9\d Bybit/);
    expect(done!.lines[1]).toMatch(/^long 2\.8\d? @ 70\.9\d /);
    expect(done!.lines.join(' ')).not.toMatch(/\d\.\d{3}\b|\d,\d{3}/);
  });
});

describe('client ids: a coin opened again trades again', () => {
  it('the experiment reopens a coin after its close with fresh fills at the new price, never its first fills', async () => {
    const { feeds, board, store, journal, desk, move } = deskRig();
    const now = Date.now();
    feeds.bybit.rate = 0.0004;
    feeds.hyperliquid.rate = -0.0002;
    feeds.bybit.history = [1, 9, 17].map((h) => ({ at: now - h * 3_600_000, rate: 0.0004 }));
    feeds.hyperliquid.history = [1, 9, 17].map((h) => ({ at: now - h * 3_600_000, rate: -0.0002 }));
    await board.refresh();
    const st = desk.startExperiment(1, 200);
    await desk.tick();
    const [a] = desk.experimentPairs();
    expect(a?.status).toBe('open');
    expect((await desk.exec.trim(a!.id, 1, { clientId: 'close-a', actor: 'cli', tag: st.tag })).ok).toBe(true);
    await move(90);
    store.write('desk/experiment.json', { ...desk.experiment()!, lastCheckAt: 0 }); // the next 30-min check
    await desk.tick();
    const all = desk.experimentPairs();
    expect(all).toHaveLength(2);
    const b = all[1]!;
    expect(b.status).toBe('open');
    expect(b.short.orderIds[0]).not.toBe(a!.short.orderIds[0]);
    expect(b.long.orderIds[0]).not.toBe(a!.long.orderIds[0]);
    expect(b.long.entryPx).toBeCloseTo(90, 1);
    expect(journal.read().some((e) => e.event === 'pair_failed')).toBe(false);
  });

  it('the executor refuses a client id that already filled a pair: nothing new is sent, no second pair', async () => {
    const { board, journal, desk } = deskRig();
    await board.refresh();
    const a = await desk.exec.open(carryFor(), 200, { clientId: 'same', actor: 'cli' });
    if (!a.ok) throw new Error(a.error);
    await desk.exec.trim(a.pair.id, 1, { clientId: 'close-a', actor: 'cli' });
    const filled = journal.read().filter((e) => e.event === 'filled').length;
    const b = await desk.exec.open(carryFor(), 200, { clientId: 'same', actor: 'cli' });
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.error).toMatch(/already belongs to/);
    expect(desk.pairs.all()).toHaveLength(1);
    expect(journal.read().filter((e) => e.event === 'filled')).toHaveLength(filled);
    expect(journal.read().at(-1)?.event).toBe('pair_failed');
  });

  it("a pair recorded on an earlier pair's fills is void: closed, out of today's funding, journaled once", async () => {
    const { board, journal, desk } = deskRig();
    await board.refresh();
    const a = await desk.exec.open(carryFor(), 200, { clientId: 'x', actor: 'cli', tag: 't' });
    if (!a.ok) throw new Error(a.error);
    const [s0, l0] = [a.pair.short.orderIds[0]!, a.pair.long.orderIds[0]!];
    const qty = a.pair.short.qty;
    await desk.exec.trim(a.pair.id, 1, { clientId: 'close-a', actor: 'cli', tag: 't' });
    // What the experiment's reused client id produced on Nov 27-28: a second pair on the first one's fills.
    const ghost: Pair = {
      ...structuredClone(a.pair),
      id: 'ghost',
      status: 'unhedged',
      openedAt: a.pair.openedAt + 1,
      closedAt: undefined,
      realizedUsd: -66.67,
      short: { ...structuredClone(a.pair.short), qty, orderIds: [s0] },
      long: { ...structuredClone(a.pair.long), qty: 0, orderIds: [l0] },
    };
    desk.pairs.add(ghost);
    journal.append({ event: 'funding', actor: 'monitor', symbol: 'SOL', pair: 'ghost', data: { usd: 5 } });
    const before = desk.fundingToday();
    await desk.tick();
    const g = desk.pairs.get('ghost')!;
    expect(g.void?.replayOf).toBe(a.pair.id);
    expect(g.status).toBe('closed');
    expect(desk.pairs.get(a.pair.id)!.void).toBeUndefined();
    expect(desk.fundingToday()).toBeCloseTo(before - 5, 6);
    await desk.tick();
    const voids = journal.read().filter((e) => e.event === 'pair_void');
    expect(voids).toHaveLength(1);
    expect(voids[0]!.data).toMatchObject({ replayOf: a.pair.id, orderIds: [s0, l0] });
    expect(journal.verify().ok).toBe(true);
  });
});

describe('paper liquidation and the experiment rule', () => {
  it('liquidates a paper leg whose mark reaches its liquidation price; the experiment then closes the leg left', async () => {
    const { board, journal, desk, events, move } = deskRig();
    await board.refresh();
    const st = desk.startExperiment(3, 200);
    const o = await desk.exec.open(carryFor(), 200, { clientId: 'exp1', actor: 'cli', tag: st.tag });
    if (!o.ok) throw new Error(o.error);
    const qty = o.pair.short.qty;
    await move(134); // the Bybit short (3x, entry ~100) liquidates at ~132.8
    await desk.tick();
    const p = desk.pairs.get(o.pair.id)!;
    expect(p.short.qty).toBe(0);
    expect(p.status).toBe('closed'); // the rule closed the long that was left
    const lost = (o.pair.short.entryPx * qty) / 3;
    const longGain = (134 - 0.01 - o.pair.long.entryPx) * qty; // sold into the bid
    expect(p.realizedUsd).toBeCloseTo(-lost + longGain, 1);
    expect(events.filter((e) => e.type === 'unhedged')).toHaveLength(1);
    const kinds = journal.read().map((e) => e.event);
    expect(kinds).toEqual(expect.arrayContaining(['liquidated', 'experiment', 'pair_closed']));
    const liq = journal.read().find((e) => e.event === 'liquidated')!;
    expect(liq.data).toMatchObject({ leg: 'short', leverage: 3, lossUsd: Number(lost.toFixed(2)) });
    expect(journal.read().find((e) => e.event === 'experiment' && e.data?.['exit'])?.reason).toBe('one leg left');
  });

  it("never closes a wearer's pair: a liquidated lens pair stays UNHEDGED, alerted once", async () => {
    const { board, desk, events, move } = deskRig();
    await board.refresh();
    desk.startExperiment(3, 200);
    const o = await desk.exec.open(carryFor(), 200, { clientId: 'lens1', actor: 'lens' });
    if (!o.ok) throw new Error(o.error);
    await move(134);
    await desk.tick();
    await desk.tick();
    const p = desk.pairs.get(o.pair.id)!;
    expect(p.status).toBe('unhedged');
    expect(p.long.qty).toBe(o.pair.long.qty);
    expect(p.note).toMatch(/short leg liquidated on Bybit paper/);
    expect(events.filter((e) => e.type === 'unhedged')).toHaveLength(1);
  });

  it('closes both legs of an experiment pair when the carry flips, but only once both books answer', async () => {
    const { feeds, board, journal, desk, later } = deskRig();
    await board.refresh();
    const st = desk.startExperiment(3, 200);
    const o = await desk.exec.open(carryFor(), 200, { clientId: 'exp2', actor: 'cli', tag: st.tag });
    if (!o.ok) throw new Error(o.error);
    feeds.bybit.tickers = async () => [tk('bybit', -0.0004, 8, 99.99, 100.01, { at: Date.now() })]; // the short now pays
    const book = feeds.bybit.book.bind(feeds.bybit);
    feeds.bybit.book = async () => {
      throw new Error('unreachable');
    };
    later(10_000);
    await board.refresh();
    await desk.tick();
    let p = desk.pairs.get(o.pair.id)!;
    expect(p.status).toBe('open'); // never one leg alone
    expect(p.short.qty).toBe(o.pair.short.qty);
    expect(p.long.qty).toBe(o.pair.long.qty);
    feeds.bybit.book = book;
    await desk.tick();
    p = desk.pairs.get(o.pair.id)!;
    expect(p.status).toBe('closed');
    expect(journal.read().find((e) => e.event === 'experiment' && e.data?.['exit'])?.reason).toBe('flip');
  });

  it("the desk demo's scripted shock never closes or opens an experiment pair in that coin", async () => {
    const { board, journal, desk } = deskRig();
    await board.refresh();
    const st = desk.startExperiment(3, 200);
    const o = await desk.exec.open(carryFor(), 200, { clientId: 'exp3', actor: 'cli', tag: st.tag });
    if (!o.ok) throw new Error(o.error);
    board.setDemoShock('SOL', 1.25); // the short leg ~6% from liquidation: urgent, on a scripted price
    await desk.tick();
    let p = desk.pairs.get(o.pair.id)!;
    expect(p.status).toBe('open');
    expect(p.short.qty).toBe(o.pair.short.qty);
    expect(journal.read().some((e) => e.event === 'experiment' && e.data?.['exit'])).toBe(false);
    board.setDemoShock('SOL', 1); // the real market again: nothing to exit on
    await desk.tick();
    p = desk.pairs.get(o.pair.id)!;
    expect(p.status).toBe('open');
    expect(desk.pairs.all().filter((x) => x.tag === st.tag && x.symbol === 'SOL')).toHaveLength(1);
  });

  it('a paper leg retries a book that failed to load once, on the live book; two failures fail plainly', async () => {
    const { feeds, board, paper } = deskFixture();
    await board.refresh();
    const venue = new PaperVenue('bybit', board, paper, { retryMs: 1 });
    const book = feeds.bybit.book.bind(feeds.bybit);
    let calls = 0;
    feeds.bybit.book = async (s) => {
      calls++;
      if (calls === 1) throw new Error('The operation was aborted due to timeout');
      return book(s);
    };
    const ok = await venue.market('SOL', 'sell', 1, { clientId: 'r1' });
    expect(ok).toMatchObject({ ok: true, qty: 1 });
    expect(calls).toBe(2);
    expect(board.shaky('bybit')).toBe(true); // the dropped request is remembered
    feeds.bybit.book = async () => {
      throw new Error('The operation was aborted due to timeout');
    };
    const bad = await venue.market('ETH', 'sell', 1, { clientId: 'r2' });
    expect(bad).toMatchObject({ ok: false, error: 'no Bybit order book: The operation was aborted due to timeout' });
  });

  it('the lens offers no carry with a leg on a venue that failed to load in the last 10 minutes', async () => {
    const { feeds, board, desk, later } = deskRig();
    await board.refresh();
    vi.spyOn(desk, 'opportunities').mockResolvedValue([carryFor()]);
    (desk as unknown as { realizedApr: () => Promise<number> }).realizedApr = async () => 30;
    expect((await desk.best())?.carry.symbol).toBe('SOL');
    feeds.bybit.book = async () => {
      throw new Error('The operation was aborted due to timeout');
    };
    await board.book('bybit', 'SOL').catch(() => undefined);
    expect(await desk.best()).toBeNull();
    later(11 * 60_000);
    expect((await desk.best())?.carry.symbol).toBe('SOL');
  });

  it('the Desk demo offers a coin no open pair holds, so its shock never moves another pair', async () => {
    const { board, journal, desk } = deskRig();
    await board.refresh();
    const st = desk.startExperiment(3, 200);
    const o = await desk.exec.open(carryFor(), 200, { clientId: 'exp4', actor: 'cli', tag: st.tag });
    if (!o.ok) throw new Error(o.error);
    vi.spyOn(desk, 'opportunities').mockResolvedValue([carryFor(), { ...carryFor(), symbol: 'ETH' }]);
    let realized = 30;
    (desk as unknown as { realizedApr: () => Promise<number> }).realizedApr = async () => realized;
    expect((await desk.best())?.carry.symbol).toBe('SOL'); // the best carry is the experiment's coin
    expect((await desk.best(undefined, { exclude: new Set(['SOL']) }))?.carry.symbol).toBe('ETH');
    const pushed: Card[] = [];
    const host: DeskHost = {
      push: (c) => void pushed.push(c),
      result: () => undefined,
      toast: () => undefined,
      undo: async () => ({ go: true }),
      clientId: (id) => `c-${id}`,
      nowMs: () => Date.now(),
      session: () => undefined,
      budget: () => null,
      spent: () => undefined,
      journal,
      log: () => undefined,
    };
    expect(await new DeskLens(desk, host).demo(async () => false)).toBe(false); // nobody tapped
    expect(pushed.slice(1).map((c) => c.title).join(' | ')).toMatch(/^ETH /);
    // No carry clears the bar: the fallback is SOL, unless a pair holds SOL - then the best coin no pair holds.
    realized = 0;
    pushed.length = 0;
    await new DeskLens(desk, host).demo(async () => false);
    expect(pushed.slice(1).map((c) => c.title).join(' | ')).toMatch(/^ETH /);
    expect(pushed.slice(1).some((c) => /SOL/.test(c.title))).toBe(false);
  });

  it("the demo's shock raises no guard for an experiment pair, only for the wearer's pair in that coin", async () => {
    const { board, desk, events } = deskRig();
    await board.refresh();
    const st = desk.startExperiment(3, 200);
    const e = await desk.exec.open(carryFor(), 200, { clientId: 'exp5', actor: 'cli', tag: st.tag });
    const l = await desk.exec.open(carryFor(), 200, { clientId: 'lens5', actor: 'lens' });
    if (!e.ok || !l.ok) throw new Error('open failed');
    board.setDemoShock('SOL', 1.25);
    await desk.tick();
    const guards = events.filter((x): x is Extract<DeskEvent, { type: 'guard' }> => x.type === 'guard');
    expect(guards.map((g) => g.h.pair.id)).toEqual([l.pair.id]);
    expect(desk.pairs.get(e.pair.id)!.status).toBe('open');
    board.setDemoShock('SOL', 1);
  });

  it('catches a wick between samples from mark-price candles, and takes back funding booked after it', async () => {
    const { feeds, board, journal, desk } = deskRig();
    await board.refresh();
    const o = await desk.exec.open(carryFor(), 200, { clientId: 'lens2', actor: 'lens' });
    if (!o.ok) throw new Error(o.error);
    const p = desk.pairs.get(o.pair.id)!;
    const crossAt = Date.now() - 300_000;
    p.openedAt = Date.now() - 900_000;
    // A settlement after the wick was already booked to the short.
    feeds.bybit.history = [{ at: crossAt + 60_000, rate: 0.001 }];
    p.short.fundingUsd = 0.001 * p.short.qty * 100;
    p.short.fundedUntil = crossAt + 60_000;
    const asked: [number, string][] = [];
    (feeds.bybit as VenueFeed).markCross = async (_s, px, dir) => {
      asked.push([px, dir]);
      return crossAt;
    };
    await desk.tick(); // the sampled mark (100) is nowhere near: only the candles saw it
    expect(asked[0]![1]).toBe('above');
    expect(asked[0]![0]).toBeCloseTo(liqEstimate(o.pair.short.entryPx, 'short', 3, 0.005), 6);
    expect(p.short.qty).toBe(0);
    expect(p.short.fundingUsd).toBeCloseTo(0, 6);
    const liq = journal.read().find((e) => e.event === 'liquidated')!;
    expect(liq.data?.['at']).toBe(new Date(crossAt).toISOString());
    expect(liq.reason).toMatch(/mark-price candles/);
  });

  it('Bybit: finds the first mark-price candle that reached the price, at the finest interval that fits', async () => {
    const urls: string[] = [];
    const t0 = 1_795_747_800_000;
    const list = [
      [String(t0 + 600_000), '2.10', '2.11', '2.05', '2.06'],
      [String(t0 + 300_000), '2.20', '2.21', '2.0358', '2.10'],
      [String(t0), '2.30', '2.31', '2.19', '2.20'],
    ];
    const f = new BybitFeed({ fetchImpl: (async (u: string | URL | Request) => {
      urls.push(String(u));
      return new Response(JSON.stringify({ retCode: 0, result: { list } }), { status: 200 });
    }) as typeof fetch });
    expect(await f.markCross('EVAA', 2.0648, 'below', t0, t0 + 900_000)).toBe(t0 + 300_000);
    expect(urls[0]).toMatch(/mark-price-kline\?category=linear&symbol=EVAAUSDT&interval=1&/);
    expect(await f.markCross('EVAA', 2.0, 'below', t0, t0 + 900_000)).toBeNull();
    await f.markCross('EVAA', 2.0, 'below', t0, t0 + 24 * 3_600_000);
    expect(urls[2]).toMatch(/interval=5&/);
  });
});

describe('journal with two writers (server + desk:run)', () => {
  it('links every append to the last line on disk, so interleaved writers never fork the chain', () => {
    const d = mkdtempSync(join(tmpdir(), 'eyeline-j2-'));
    const server = new Journal(d);
    const deskRun = new Journal(d);
    server.append({ event: 'offered', actor: 'lens', symbol: 'SOL' });
    deskRun.append({ event: 'funding', actor: 'monitor', symbol: 'CC' }); // its first write of the day
    server.append({ event: 'confirmed', actor: 'lens', symbol: 'SOL' }); // its in-memory head would be stale
    deskRun.append({ event: 'guard', actor: 'monitor', symbol: 'EVAA' });
    const day = new Date().toISOString().slice(0, 10);
    expect(server.verify(day)).toMatchObject({ ok: true, entries: 4 });
    expect(server.read(day).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(deskRun.head()).toBe(server.read(day)[3]!.hash);
  });

  it('a lock left by a process that died mid-append expires', () => {
    const d = mkdtempSync(join(tmpdir(), 'eyeline-j3-'));
    const day = new Date().toISOString().slice(0, 10);
    const lock = join(d, `.${day}.lock`);
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const j = new Journal(d);
    expect(j.append({ event: 'offered', actor: 'lens' }).seq).toBe(1);
    expect(existsSync(lock)).toBe(false);
    expect(j.days()).toEqual([day]); // the lock file is not a journal day
  });
});

describe('the Desk in Telegram', () => {
  it('/carry is valid Telegram HTML: no bare < or > outside its tags (Telegram drops the whole reply otherwise)', () => {
    const text = carryReport([carryFor()], 200);
    expect(text).toMatch(/net ≥ 15% APR and breakeven ≤ 72 h/);
    expect(text.replace(/<\/?(b|i|code)>|<a href="[^"]*">|<\/a>/g, '')).not.toMatch(/[<>]/);
  });

  it('/proof says "Checking..." before its result, even when the result is instant', async () => {
    const d = mkdtempSync(join(tmpdir(), 'eyeline-proof-'));
    const commands = new Map<string, (args: string) => Promise<string | void>>();
    const sent: string[] = [];
    const bot = {
      onCommand: (n: string, h: (args: string) => Promise<string | void>) => commands.set(n, h),
      send: async (text: string) => (sent.push(text), 1),
      sendDocument: async () => undefined,
    } as unknown as TelegramBot;
    const anchors = { status: () => ({ mode: 'journal', today: { pinned: 0 }, everyMin: 15 }) } as unknown as AnchorService;
    const rpc = { call: async () => { throw new Error('no chain call for a journal with no anchors'); } };
    registerJournalBot(bot, new Journal(d), anchors, { log: () => undefined, rpc });
    expect(await commands.get('proof')!('')).toBeUndefined();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[0]).toMatch(/^Checking the journal against Base Sepolia/);
    expect(sent[1]).toMatch(/^No anchors yet/);
  });
});
