/**
 * `npm run desk:run` - run EYELINE Desk headless (no glasses server):
 * the board, the paper/testnet pairs, funding booked from settled history,
 * and the guard/flip monitor. The main server runs the same desk; whichever
 * starts first owns it (one writer), the other shows it read-only.
 *   --experiment N   open the paper experiment (top N carries) if none is open
 *   --usd X          notional per leg for the experiment (default 1000)
 *   --status         print the desk once and exit
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { Journal } from '../journal.js';
import { Store } from '../store.js';
import { Desk } from './desk.js';
import { buildBoard } from './feeds.js';
import { VENUE_LABEL } from './types.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const config = loadConfig();
const store = new Store(config.dataDir ?? join(root, '.data'));
const journal = new Journal(store.path('journal'));
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const board = buildBoard({ log, historyDir: store.path('funding') });
const desk = new Desk(board, store, journal, { log });

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const money = (v: number) => `${v < 0 ? '-' : '+'}$${Math.abs(v).toFixed(2)}`;

async function status(): Promise<void> {
  const hs = await desk.health();
  log(`desk: ${hs.length} open pair${hs.length === 1 ? '' : 's'} | funding today ${money(desk.fundingToday())}`);
  for (const h of hs) {
    const p = h.pair;
    log(
      `  ${p.symbol.padEnd(8)} short ${p.short.label} / long ${p.long.label} | ${p.short.qty}/${p.long.qty} ${p.symbol} | funding ${money(h.fundingUsd)} fees -$${h.feesUsd.toFixed(2)} price ${money(h.upnlUsd + p.realizedUsd)} | net ${money(h.netUsd)} | carry now ${h.carryNowAprPct?.toFixed(0) ?? '?'}% | liq ${h.worst.distPct?.toFixed(0) ?? '?'}% away (${VENUE_LABEL[h.worst.leg.venue]})${h.level !== 'ok' ? ` | ${h.level.toUpperCase()}` : ''}${h.flipped ? ' | FLIPPED' : ''}${p.status === 'unhedged' ? ` | UNHEDGED: ${p.note ?? ''}` : ''}`,
    );
  }
  // The whole experiment, closed pairs included: what docs/BUSINESS.md section 7 reports.
  const st = desk.experiment();
  const all = desk.experimentPairs();
  if (!st || !all.length) return;
  const open = new Map(hs.map((h) => [h.pair.id, h.upnlUsd]));
  let total = 0;
  const voided = all.filter((p) => p.void);
  log(`experiment ${st.tag} since ${st.startedAt}: ${all.length - voided.length} pair(s), ${all.filter((p) => p.status === 'closed' && !p.void).length} closed${voided.length ? ` (+${voided.length} void, not counted)` : ''}`);
  for (const p of all) {
    if (p.void) {
      log(`  void     ${p.symbol.padEnd(8)} ${p.short.label} / ${p.long.label} | not counted: ${p.void.reason}`);
      continue;
    }
    const r = desk.result(p, open.get(p.id) ?? 0);
    total += r.netUsd;
    const held = (((p.closedAt ?? Date.now()) - p.openedAt) / 3_600_000).toFixed(1);
    log(`  ${p.status.padEnd(8)} ${p.symbol.padEnd(8)} ${p.short.label} / ${p.long.label} | ${held}h | funding ${money(r.fundingUsd)} fees -$${r.feesUsd.toFixed(2)} price ${money(r.priceUsd)} | net ${money(r.netUsd)}${p.note ? ` | ${p.note}` : ''}`);
  }
  log(`  total net ${money(total)} on $${st.usd}/leg`);
}

if (process.argv.includes('--dry-run')) {
  await board.start();
  const sel = await desk.selectExperiment(Number(arg('experiment') ?? 3), Number(arg('usd') ?? 1000));
  console.log(sel.rule);
  for (const c of sel.considered) console.log(' ', JSON.stringify(c));
  process.exit(0);
}
const owner = await desk.start();
if (process.argv.includes('--status')) {
  await status();
  desk.stop();
  process.exit(0);
}
if (!owner) {
  log('another process owns the desk; exiting');
  process.exit(1);
}
desk.on((e) => {
  if (e.type === 'guard') log(`GUARD ${e.level}: ${e.h.pair.symbol} ${e.h.worst.leg.label} ${e.h.worst.distPct?.toFixed(1)}% from liquidation`);
  if (e.type === 'flip') log(`FLIP: ${e.h.pair.symbol} carry now ${e.h.carryNowAprPct?.toFixed(1)}% APR`);
  if (e.type === 'unhedged') log(`UNHEDGED: ${e.pair.symbol}: ${e.error}`);
});

const n = Number(arg('experiment') ?? 0);
if (n > 0) {
  const st = desk.startExperiment(n, Number(arg('usd') ?? 1000));
  log(`experiment ${st.tag} (since ${st.startedAt}): up to ${st.n} pairs at $${st.usd}/leg, re-checked every 30 min`);
  await desk.tick();
}
await status();
setInterval(() => void status(), 300_000);
const shutdown = () => {
  desk.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
