/**
 * `npm run desk` - the live cross-exchange funding board in the terminal.
 * Read-only: public market data only, no keys, no orders.
 *   --top N      opportunities to list (default 12)
 *   --size USD   notional per leg (default 500)
 *   --watch      refresh every 30 s
 */
import { buildBoard } from './feeds.js';
import { CARD_RULES, cardWorthy, DEFAULT_PARAMS, per8hPct, hourly, scan, signedPct, withBooks } from './carry.js';
import { VENUE_LABEL, type VenueId } from './types.js';

const arg = (name: string, dflt: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : dflt;
};
const top = arg('top', 12);
const sizeUsd = arg('size', 500);
const watch = process.argv.includes('--watch');

const board = buildBoard({ log: (m) => console.error(m) });
const tradable = (v: VenueId) => !board.health().find((h) => h.venue === v)?.fundingOnly;

async function once(): Promise<void> {
  await board.refresh();
  console.log(`\nEYELINE Desk | ${new Date().toISOString().slice(0, 19)}Z | $${sizeUsd}/leg, 7-day hold, taker fees both ways\n`);
  for (const h of board.health()) {
    console.log(`  ${h.up ? '●' : '○'} ${h.label.padEnd(8)} ${h.up ? `${String(h.markets).padStart(4)} perps${h.fundingOnly ? ` | funding only (${h.source})` : ''}` : `down: ${h.lastError ?? 'no answer'}`}`);
  }
  const p = { ...DEFAULT_PARAMS, sizeUsd, tradable };
  const ranked = scan(board.bySymbol(2), p).slice(0, top * 2);
  const priced = [];
  for (const c of ranked) {
    const [bs, bl] = await Promise.all([board.book(c.short.venue, c.symbol).catch(() => null), board.book(c.long.venue, c.symbol).catch(() => null)]);
    const s = board.ticker(c.short.venue, c.symbol);
    const l = board.ticker(c.long.venue, c.symbol);
    const q = bs && bl && s && l ? withBooks(c, s, l, { short: bs, long: bl }, p) : null;
    priced.push(q ?? c);
  }
  priced.sort((a, b) => b.netAprPct - a.netAprPct);
  console.log(`\n  ${'coin'.padEnd(8)}${'short'.padEnd(18)}${'long'.padEnd(18)}${'gross'.padStart(8)}${'net'.padStart(8)}${'b/even'.padStart(8)}  card`);
  for (const c of priced.slice(0, top)) {
    const leg = (l: typeof c.short) => `${VENUE_LABEL[l.venue]} ${signedPct(per8hPct(l.hourly))}`.padEnd(18);
    console.log(
      `  ${c.symbol.padEnd(8)}${leg(c.short)}${leg(c.long)}${`${c.grossAprPct.toFixed(0)}%`.padStart(8)}${`${c.netAprPct.toFixed(0)}%`.padStart(8)}${`${Number.isFinite(c.breakevenH) ? c.breakevenH.toFixed(0) : '-'}h`.padStart(8)}  ${cardWorthy(c) ? 'YES' : ''}${c.fromBooks ? '' : ' (top of book)'}`,
    );
  }
  console.log(`\n  card = net >= ${CARD_RULES.minNetAprPct}% APR and breakeven <= ${CARD_RULES.maxBreakevenH}h. Funding per 8h; Binance via Hyperliquid has no book, so it is shown but never a leg.`);
  const sol = board.tickersFor('SOL');
  if (sol.length) console.log(`  SOL funding now: ${sol.map((t) => `${VENUE_LABEL[t.venue]} ${signedPct(per8hPct(hourly(t)))}`).join(' | ')}`);
}

await once();
if (watch) setInterval(() => void once(), 30_000);
else process.exit(0);
