/**
 * EYELINE's Coinbase wallet and the journal's anchors on Base Sepolia (testnet).
 *
 *   npm run wallet:setup                 create the wallet, lock it to anchors with a Coinbase
 *                                        policy, check the lock while it's empty, fund it (faucet)
 *   npm run journal:anchor [-- --watch]  pin the journal's new heads now, or every
 *                                        JOURNAL_ANCHOR_MIN minutes (15) when it changed
 *   npm run journal:proof [-- --dir D] [--rpc URL] [--address 0x…] [--bundle OUT]
 *                                        check every anchor against the chain and the journal
 *                                        (no keys); --bundle writes a copy anyone can check
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANCHORS_FILE, Anchorer, releaseAnchorLock, takeAnchorLock, verifyAnchors, type ProofReport } from './anchor.js';
import { loadConfig } from './config.js';
import { addressUrl, balanceOf, feeWei, fmtEth, publicRpc, txUrl, waitForReceipt } from './integrations/base-sepolia.js';
import { CoinbaseWallet, explainCdpError, isNotFound, realCdp, walletEnv } from './integrations/coinbase-wallet.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const args = process.argv.slice(2);
const cmd = args[0];
const has = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
/** Paths on the command line are relative to where npm was run, not to apps/server. */
const userPath = (p: string) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
const journalDir = () => join(loadConfig().dataDir ?? join(root, '.data'), 'journal');
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const log = (m: string) => console.log(`${stamp()} ${m}`);

function fail(m: string): never {
  console.error(m);
  process.exit(1);
}

/** Keeps enough gas for a few anchors; a faucet claim gives 0.0001 ETH. */
const START_WEI = 300_000_000_000_000n; // 0.0003 ETH
const MIN_RESERVE_WEI = 2_000_000_000_000n; // 0.000002 ETH, until the first real fee is known

async function wallet(o: { needSecret: boolean }) {
  const env = walletEnv();
  if (!env.keyId || !env.keySecret) fail('No Coinbase API key: set COINBASE_API_KEY_ID and COINBASE_API_SECRET in .env (or CDP_API_KEY_ID / CDP_API_KEY_SECRET).');
  if (o.needSecret && !env.walletSecret) {
    fail(
      'CDP_WALLET_SECRET is not set. In portal.cdp.coinbase.com, open the project your API key belongs to > Wallets > Non-custodial > Security > Generate Wallet Secret, and put it in .env as CDP_WALLET_SECRET= (Coinbase shows it once).',
    );
  }
  return { env, wallet: new CoinbaseWallet(await realCdp(env)) };
}

async function setup() {
  const { env, wallet: w } = await wallet({ needSecret: true });
  const rpc = publicRpc();
  const address = await w.address({ create: true });
  log(`wallet ${address} on Base Sepolia (testnet): ${addressUrl(address)}`);

  let policy = false;
  try {
    const p = await w.ensurePolicy();
    policy = true;
    log(`policy ${p.created ? 'created and attached' : 'already attached'} (${p.id}): sends 0 ETH to itself on Base Sepolia, signs nothing else`);
  } catch (e) {
    log(`WARNING: no policy attached: ${explainCdpError(e)}`);
    log('  Anchoring works without it. To lock the wallet down, give the API key "API restrictions > Non-custodial > Manage" and run this again.');
  }

  if (policy) {
    // Simulated by Coinbase: nothing is signed or sent, so the wallet's history stays anchors only.
    const p = await w.probe();
    for (const [what, r] of Object.entries(p)) log(`  ${r.ok ? 'as required' : 'WRONG      '}  ${what}: ${r.detail}`);
    if (!Object.values(p).every((r) => r.ok)) fail('The policy does not behave as required (above); not funding the wallet. Check it in the portal (Wallets > Policies).');
  }

  const after = await w.fund(rpc, { minWei: START_WEI, maxClaims: 3, log });
  log(`ready: ${fmtEth(after)} ETH. Next: npm run journal:anchor (once) or npm run journal:anchor -- --watch (every ${env.anchorEveryMin} min, only when the journal changed)`);
}

async function anchor() {
  const { env, wallet: w } = await wallet({ needSecret: true });
  const dir = journalDir();
  const watch = has('watch');
  const lock = takeAnchorLock(dir);
  if (!lock.ok) fail(`Another anchoring process (pid ${lock.heldBy}) is running for ${dir}; it pins new entries every ${env.anchorEveryMin} min.`);
  process.on('exit', () => releaseAnchorLock(dir));
  process.on('SIGINT', () => process.exit(130));
  process.on('SIGTERM', () => process.exit(143));

  const address = await w.address().catch((e: unknown) => fail(isNotFound(e) ? 'No wallet yet: npm run wallet:setup' : explainCdpError(e)));
  const rpc = publicRpc();
  const anchorer = new Anchorer({ dir, sink: w, log });
  let lastFee: bigint | undefined;
  let lastClaim = 0;
  let busy = false;

  const once = async () => {
    if (busy) return;
    busy = true;
    try {
      // Gas first: top up (one claim, at most hourly) below 5 anchors' worth.
      const bal = await balanceOf(rpc, address);
      const reserve = lastFee ? 5n * lastFee : MIN_RESERVE_WEI;
      if (bal < reserve && Date.now() - lastClaim > 3_600_000) {
        lastClaim = Date.now();
        await w.fund(rpc, { minWei: bal + 1n, maxClaims: 1, log }).catch((e: unknown) => log(`faucet: ${explainCdpError(e)}`));
      }
      const r = await anchorer.tick();
      log(r.reason);
      if (!r.sent) return;
      log(`  ${txUrl(r.sent.tx)}`);
      const rc = await waitForReceipt(rpc, r.sent.tx);
      if (!rc) log('  not mined within 90 s; journal:proof shows it once it is');
      else if (Number(rc.status) !== 1) log(`  FAILED on chain (status ${Number(rc.status)})`);
      else {
        lastFee = feeWei(rc);
        log(`  mined in block ${Number(rc.blockNumber)}, fee ${fmtEth(lastFee, 9)} ETH`);
      }
    } catch (e) {
      log(`anchor failed: ${explainCdpError(e)}`);
      if (!watch) process.exitCode = 1;
    } finally {
      busy = false;
    }
  };

  await once();
  if (!watch) return;
  log(`watching ${relative(root, dir) || dir}: every ${env.anchorEveryMin} min, only when the journal changed`);
  setInterval(() => void once(), env.anchorEveryMin * 60_000);
}

function printProof(dir: string, r: ProofReport) {
  const at = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
  console.log(`EYELINE journal proof: ${relative(process.env.INIT_CWD ?? root, dir) || dir}`);
  if (r.address) console.log(`wallet ${r.address} on Base Sepolia (testnet): ${addressUrl(r.address)}`);
  if (r.anchors.length) {
    console.log(r.anchors.length === 1 ? '\n1 anchor on chain, the only transaction this wallet has sent:' : `\n${r.anchors.length} anchors on chain, every transaction this wallet has sent:`);
    for (const a of r.anchors) console.log(`  block ${a.block}  ${at(a.time)}  ${a.heads.map((h) => `${h.day} #${h.seq}`).join(', ')}  ${a.url}`);
  }
  if (r.days.length) console.log('\ndays:');
  for (const d of r.days) {
    const pinned = d.anchored ? `entries 1-${d.anchored} pinned (first anchor ${at(d.firstAnchor!)}; the longest an entry waited for one: ${fmtWait(d.maxWaitMin!)})` : 'not anchored yet';
    console.log(`  ${d.day}  ${d.entries} entries, ${pinned}${d.tail ? `; ${d.tail} newer not pinned yet` : ''}`);
  }
  for (const n of r.notes) console.log(`  note: ${n}`);
  console.log(r.problems.length ? `\nBROKEN:\n${r.problems.map((p) => `  ${p}`).join('\n')}` : '\nOK: every anchored entry is exactly as it was when it was pinned.');
  console.log('An anchor dates when an entry was written (its "at"), not when the event it describes happened.');
}

const fmtWait = (min: number) => (min < 120 ? `${min} min` : `${(min / 60).toFixed(1)} h`);

function writeBundle(from: string, out: string, r: ProofReport) {
  mkdirSync(out, { recursive: true });
  const files = readdirSync(from).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) || f === ANCHORS_FILE);
  for (const f of files) copyFileSync(join(from, f), join(out, f));
  const lines = [
    '# EYELINE decision journal: proof bundle',
    '',
    `A copy of EYELINE Desk's decision journal (\`${files.filter((f) => f !== ANCHORS_FILE).join('`, `')}\`) and its anchors (\`${ANCHORS_FILE}\`), taken ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
    '',
    `Each anchor is a 0 ETH transaction from EYELINE's Coinbase wallet to itself on **Base Sepolia, a testnet**, whose input is the journal's head hashes in plain text (BaseScan: "View Input As > UTF-8"). Wallet: [\`${r.address}\`](${r.address ? addressUrl(r.address) : ''}).`,
    '',
    '## Check it (no keys, no account)',
    '',
    '```bash',
    `npm run journal:proof -- --dir ${relative(process.env.INIT_CWD ?? root, out) || out}`,
    '# optional: --rpc <your own Base Sepolia node>',
    '```',
    '',
    'It recomputes every day\'s SHA-256 chain, reads each anchor from the chain, and requires every transaction the wallet has ever sent to be a listed anchor. A rewritten day fails even when its new chain is internally consistent.',
    '',
    '## What it proves, and what it does not',
    '',
    '- Proves: entries 1..N of a day existed exactly as they are, no later than the block that pinned them.',
    '- Does not prove that the journal is complete or that the events are true, and says nothing about entries newer than the last anchor.',
    '- It dates when an entry was **written** (its `at`), not when the event happened. Example: a liquidation that happened at 03:10 can be booked at 06:30; `data.at` carries the event time.',
    ...(r.anchors[0] ? [`- Anchoring started on ${r.anchors[0].time.slice(0, 10)}; entries written before the first anchor are dated from that anchor on, not from when they were written.`] : []),
    '',
    '## At the time of this copy',
    '',
    ...r.days.map((d) => `- ${d.day}: ${d.entries} entries, ${d.anchored ? `1-${d.anchored} pinned (longest wait for an anchor: ${fmtWait(d.maxWaitMin!)})` : 'not anchored'}${d.tail ? `, ${d.tail} newer not pinned yet` : ''}`),
    ...r.anchors.slice(-5).map((a) => `- anchor: [block ${a.block}](${a.url}), ${a.time.slice(0, 16).replace('T', ' ')} UTC`),
    '',
    r.ok ? 'Result: OK.' : `Result: BROKEN (${r.problems.length} problem${r.problems.length === 1 ? '' : 's'}): see \`npm run journal:proof\`.`,
    '',
  ];
  writeFileSync(join(out, 'README.md'), lines.join('\n'));
  console.log(`\nbundle: ${files.length} files and README.md in ${relative(process.env.INIT_CWD ?? root, out) || out}`);
}

async function proof() {
  const dir = opt('dir') ? userPath(opt('dir')!) : journalDir();
  if (!existsSync(dir)) fail(`no journal at ${dir}`);
  const rpcUrl = opt('rpc');
  const report = await verifyAnchors({ dir, rpc: publicRpc(rpcUrl ? { urls: [rpcUrl] } : {}), address: opt('address') }).catch((e: unknown) => fail(`proof failed to run: ${(e as Error).message}`));
  printProof(dir, report);
  const out = opt('bundle');
  if (out) writeBundle(dir, userPath(out), report);
  process.exit(report.ok ? 0 : 1);
}

const run: Record<string, () => Promise<void>> = { setup, anchor, proof };
const fn = cmd ? run[cmd] : undefined;
if (!fn) fail('usage: anchor-cli.ts setup | anchor [--watch] | proof [--dir D] [--rpc URL] [--address 0x…] [--bundle OUT]');
await fn().catch((e: unknown) => fail(explainCdpError(e)));
// The SDK's keep-alive sockets would hold a one-shot command open for a while.
if (!(cmd === 'anchor' && has('watch'))) process.exit(process.exitCode ?? 0);
