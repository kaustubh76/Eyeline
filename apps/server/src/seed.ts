/**
 * `npm run testnet:seed [reset] [SYMBOL] [USD]` - give the café demo a position
 * to trim: opens a small long (default SOL, $150) on your venue - a testnet, or
 * HL paper on the live mainnet book - unless that coin is already open.
 * `reset` first starts a fresh paper book (a bare word: npm would swallow
 * `--reset`). Never touches the demo book; capped like any order.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fmtPrice } from '@eyeline/conversation-kit';
import { loadConfig } from './config.js';
import { HyperliquidPaper } from './exchange/hyperliquid-paper.js';
import { RoutedExchange } from './exchange/routed.js';
import { buildServices } from './services.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const config = loadConfig();
const args = process.argv.slice(2);
const reset = args.some((a) => a.toLowerCase() === 'reset');
const rest = args.filter((a) => a.toLowerCase() !== 'reset');
const symbol = (rest.find((a) => /^[A-Za-z]{2,10}$/.test(a)) ?? 'SOL').toUpperCase();
const usd = Math.min(Number(rest.find((a) => /^\d+(\.\d+)?$/.test(a)) ?? 150), config.binance.maxNotionalUsd);

// No speech, no Telegram: this only talks to the exchange.
const s = await buildServices({ ...config, stt: { ...config.stt, whisper: false }, telegram: { ...config.telegram, botToken: undefined, session: undefined } }, root, (m) => console.log(`  ${m}`));
await s.ready;
if (s.exchange.demo) {
  console.log('\nNo venue passed its self-check (a testnet key, or a Hyperliquid key for paper fills; see npm run doctor), so there is nothing to seed.');
  process.exit(1);
}
const ex = s.exchange;
// With the Coinbase trading wallet on, the paper book sits behind the router.
const paper = ex instanceof RoutedExchange ? ex.rest : ex;
if (reset) {
  if (!(paper instanceof HyperliquidPaper)) {
    console.log(`\n"reset" only starts a fresh HL paper book; ${paper.venue} is a real testnet account, so nothing was changed.`);
    process.exit(1);
  }
  const fresh = await paper.reset();
  console.log(`\nFresh paper book: USDC ${fresh.cash.toFixed(2)}, no positions.`);
}
const existing = await ex.getPosition(symbol);
if (existing) {
  console.log(`\n${symbol} is already ${existing.side.toUpperCase()} ${existing.size} on ${ex.venue}: nothing to do.`);
  process.exit(0);
}
const fill = await ex.open(symbol, 'long', usd, undefined, { clientOrderId: `eyl-seed-${Date.now().toString(36)}` });
console.log(
  fill.ok
    ? `\nOpened ${symbol} LONG ${fill.qty} @ ${fmtPrice(fill.avgPrice ?? 0)}${fill.leverage ? ` (${fill.leverage}x)` : ''} on ${fill.venue}, order ${fill.orderId}${ex.paper ? ' (paper)' : ''}. Start the server with DEMO_EXCHANGE=live and the café demo trims it.`
    : `\nCould not open ${symbol}: ${fill.error}`,
);
process.exit(fill.ok ? 0 : 1);
