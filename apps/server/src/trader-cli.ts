/**
 * EYELINE's trading wallet (a Coinbase CDP server account on Base Sepolia).
 *
 *   npm run trader:setup            attach the swaps-only policy (checked with Coinbase's simulator when new)
 *   npm run trader:setup -- --probe check it again (about 10 Coinbase operations: keep it out of routine use,
 *                                   the free 5,000 a month are nearly all the journal's)
 *   npm run trader:status           read-only: balances, pool vs market, budget, position
 *   npm run trader:align [-- --dry] move the 0.01% WETH/USDC pool back to the market (one swap)
 *
 * The server trades with it only with COINBASE_TRADING=1. Testnet only.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { CoinbaseWalletSpot, ensureTraderPolicy, hyperliquidMid, TRADER_ACCOUNT, type TraderCdp } from './exchange/coinbase-spot.js';
import { explainCdpError, realCdp, walletEnv } from './integrations/coinbase-wallet.js';
import { addressUrl, publicRpc } from './integrations/base-sepolia.js';
import { Store } from './store.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const [cmd = 'status', ...rest] = process.argv.slice(2);
const log = (m: string) => console.log(m);

async function main(): Promise<void> {
  const env = walletEnv({ ...process.env, JOURNAL_ANCHOR: 'journal' });
  if (!env.keyId || !env.keySecret) throw new Error('set COINBASE_API_KEY_ID and COINBASE_API_SECRET (the same key as the journal wallet)');
  const cdp = (await realCdp(env, { ipv4: true })) as unknown as TraderCdp;
  const config = loadConfig();
  const wallet = new CoinbaseWalletSpot({ cdp, rpc: publicRpc(), store: new Store(config.dataDir ?? join(root, '.data')), markOf: (s) => hyperliquidMid(s), maxNotionalUsd: config.coinbaseTrading.maxUsd, log });
  if (cmd === 'setup') {
    if (!env.walletSecret) throw new Error('set CDP_WALLET_SECRET');
    const p = await ensureTraderPolicy(cdp);
    log(`${TRADER_ACCOUNT} ${p.address} (${addressUrl(p.address)})`);
    log(`policy ${p.id.slice(0, 8)} ${p.created ? 'created and attached' : 'already attached'}: swaps on Base Sepolia only`);
    if (!p.created && !rest.includes('--probe')) {
      log('not re-checked: -- --probe asks Coinbase again (about 10 operations from the free tier the journal relies on)');
      return;
    }
    log("checking it with Coinbase's simulator (nothing is signed or sent; about 10 operations, outside the trade budget)");
    let ok = true;
    for (const r of await wallet.probe()) {
      ok &&= r.ok;
      log(`${r.want === 'gap' ? 'GAP ' : r.ok ? 'OK  ' : 'FAIL'} ${r.name}: ${r.want === 'gap' ? '' : `wants ${r.want}, `}Coinbase says ${r.got}`);
    }
    if (!ok) process.exitCode = 1;
  } else if (cmd === 'align') {
    const r = await wallet.align({ dryRun: rest.includes('--dry'), log });
    if (!r.tx && Math.abs(r.after / r.mark - 1) <= 0.01) log('aligned: nothing sent');
  } else {
    const check = await wallet.selfCheck();
    for (const l of check.lines) log(l);
    if (check.todo) log(`TODO: ${check.todo}`);
    for (const p of check.ok ? await wallet.getPositions() : []) log(`position: ${p.size} ${p.symbol} @ ${p.entry.toFixed(2)} (mark ${p.mark.toFixed(2)}, pnl ${p.unrealizedPnl?.toFixed(2)} USDC)`);
    if (!check.ok) process.exitCode = 1;
  }
}

main().catch((e: unknown) => {
  console.error(`trader ${cmd}: ${(e as { errorType?: string }).errorType ? explainCdpError(e) : (e as Error).message}`);
  process.exitCode = 1;
});
