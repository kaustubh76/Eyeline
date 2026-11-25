/**
 * `npm run testnet:seed [SYMBOL] [USD]` - give the café demo a real position to
 * trim: opens a small long (default SOL, $150) on your TESTNET venue, unless
 * that coin is already open. Never touches the demo book; capped like any order.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fmtPrice } from '@eyeline/conversation-kit';
import { loadConfig } from './config.js';
import { buildServices } from './services.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const config = loadConfig();
const args = process.argv.slice(2);
const symbol = (args.find((a) => /^[A-Za-z]{2,10}$/.test(a)) ?? 'SOL').toUpperCase();
const usd = Math.min(Number(args.find((a) => /^\d+(\.\d+)?$/.test(a)) ?? 150), config.binance.maxNotionalUsd);

// No speech, no Telegram: this only talks to the exchange.
const s = await buildServices({ ...config, stt: { ...config.stt, whisper: false }, telegram: { ...config.telegram, botToken: undefined, session: undefined } }, root, (m) => console.log(`  ${m}`));
await s.ready;
if (s.exchange.demo) {
  console.log('\nNo testnet venue passed its self-check (see npm run doctor), so there is nothing to seed.');
  process.exit(1);
}
const existing = await s.exchange.getPosition(symbol);
if (existing) {
  console.log(`\n${symbol} is already ${existing.side.toUpperCase()} ${existing.size} on ${s.exchange.venue}: nothing to do.`);
  process.exit(0);
}
const fill = await s.exchange.open(symbol, 'long', usd, undefined, { clientOrderId: `eyl-seed-${Date.now().toString(36)}` });
console.log(
  fill.ok
    ? `\nOpened ${symbol} LONG ${fill.qty} @ ${fmtPrice(fill.avgPrice ?? 0)}${fill.leverage ? ` (${fill.leverage}x)` : ''} on ${fill.venue}, order ${fill.orderId}. The café demo can trim it now.`
    : `\nCould not open ${symbol}: ${fill.error}`,
);
process.exit(fill.ok ? 0 : 1);
