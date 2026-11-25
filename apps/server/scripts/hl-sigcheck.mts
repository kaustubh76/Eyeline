// npm run check:hyperliquid - prove EYELINE's Hyperliquid signing against the
// real TESTNET, with no keys and no funds. A fresh throwaway key signs an order
// (with a client id), a stop-loss trigger and a leverage change. The venue
// recovers the signer from each signature and names it in its reply ("User or
// API Wallet 0x... does not exist"); if that address is ours, the action hash,
// EIP-712 digest and signature are all byte-exact. Nothing can be placed: the
// key owns no account.
import { randomBytes } from 'node:crypto';
import { addressOf, HL_TESTNET_API, hlPrice, signL1Action, toWire } from '../src/exchange/hyperliquid.ts';

const key = `0x${randomBytes(32).toString('hex')}`;
const me = addressOf(key);
const ETH = 4; // asset index of ETH on the testnet universe; any listed asset works for this check

const actions: [string, Record<string, unknown>][] = [
  ['order + client id', { type: 'order', orders: [{ a: ETH, b: true, p: hlPrice(1000, 4), s: toWire(0.01), r: false, t: { limit: { tif: 'Gtc' } }, c: `0x${randomBytes(16).toString('hex')}` }], grouping: 'na' }],
  ['stop-loss trigger', { type: 'order', orders: [{ a: ETH, b: false, p: hlPrice(950, 4), s: toWire(0.01), r: true, t: { trigger: { isMarket: true, triggerPx: hlPrice(1000, 4), tpsl: 'sl' } } }], grouping: 'na' }],
  ['leverage change', { type: 'updateLeverage', asset: ETH, isCross: true, leverage: 3 }],
];

console.log(`throwaway signer ${me} (owns nothing)\n`);
let good = 0;
for (const [label, action] of actions) {
  const nonce = Date.now();
  const res = await fetch(`${HL_TESTNET_API}/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, nonce, signature: signL1Action(key, action, nonce), vaultAddress: null }),
    signal: AbortSignal.timeout(10_000),
  });
  const reply = await res.text();
  const named = (reply.match(/0x[0-9a-fA-F]{40}/)?.[0] ?? '').toLowerCase();
  const ok = named === me;
  if (ok) good++;
  console.log(`${ok ? '[ OK ]' : '[FAIL]'} ${label.padEnd(18)} venue recovered ${named || '(no address)'}`);
}
console.log(good === actions.length ? '\nSignatures verified by the Hyperliquid testnet.' : '\nSignature mismatch: do not trade with this build.');
process.exit(good === actions.length ? 0 : 1);
