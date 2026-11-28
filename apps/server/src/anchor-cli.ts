/**
 * EYELINE's Coinbase wallet and the journal's anchors on Base Sepolia (testnet).
 *
 *   npm run wallet:setup [-- --demo]     create the wallet (--demo: the simulator's and e2e runs'
 *                                        demo wallet), lock it to anchors with a Coinbase policy,
 *                                        check the lock while it's empty, fund it (faucet)
 *   npm run journal:anchor [-- --watch]  pin the journal's new heads now, or every
 *                                        JOURNAL_ANCHOR_MIN minutes (15) when it changed, and
 *                                        whenever a lens asks; --adopt <tx> records an anchor
 *                                        that was sent but never recorded
 *   npm run journal:proof [-- --dir D] [--rpc URL] [--address 0x…] [--bundle OUT] [--demo]
 *                                        check every anchor against the chain and the journal
 *                                        (no keys). A directory other than the live journal is a
 *                                        copy: complete up to its newest anchor. With no journal
 *                                        on this machine (a fresh clone) it checks docs/proof.
 *                                        --bundle writes a copy, checked, that anyone can verify
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adoptAnchor, ANCHORS_FILE, readAnchors, verifyAnchors, type ProofReport } from './anchor.js';
import { AnchorService, samePath } from './anchor-service.js';
import { loadConfig } from './config.js';
import { addressUrl, fmtEth, publicRpc, type Rpc } from './integrations/base-sepolia.js';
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
/** The real journal: a demo wallet must never be its wallet. */
const realJournalDir = () => join(root, '.data', 'journal');
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const log = (m: string) => console.log(`${stamp()} ${m}`);

function fail(m: string): never {
  console.error(m);
  process.exit(1);
}

/** Keeps enough gas for a few anchors; a faucet claim gives 0.0001 ETH. */
const START_WEI = 300_000_000_000_000n; // 0.0003 ETH

async function wallet(o: { needSecret: boolean; demo?: boolean }) {
  const env = walletEnv(o.demo ? { ...process.env, JOURNAL_ANCHOR: 'demo' } : process.env);
  if (!env.keyId || !env.keySecret) fail('No Coinbase API key: set COINBASE_API_KEY_ID and COINBASE_API_SECRET in .env (or CDP_API_KEY_ID / CDP_API_KEY_SECRET).');
  if (o.needSecret && !env.walletSecret) {
    fail(
      'CDP_WALLET_SECRET is not set. In portal.cdp.coinbase.com, open the project your API key belongs to > Wallets > Non-custodial > Security > Generate Wallet Secret, and put it in .env as CDP_WALLET_SECRET= (Coinbase shows it once).',
    );
  }
  return { env, wallet: new CoinbaseWallet(await realCdp(env, { ipv4: true }), env.account) };
}

async function setup() {
  const demo = has('demo');
  const { env, wallet: w } = await wallet({ needSecret: true, demo });
  const rpc = publicRpc();
  const address = await w.address({ create: true });
  if (demo) {
    const real = readAnchors(realJournalDir())[0]?.from;
    if (real && real.toLowerCase() === address.toLowerCase()) fail(`refused: ${env.account} is ${address}, the journal's real wallet`);
  }
  log(`${demo ? 'demo wallet' : 'wallet'} ${address} on Base Sepolia (testnet): ${addressUrl(address)}`);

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
  log(
    demo
      ? `ready: ${fmtEth(after)} ETH. The simulator (sim-desk) and npm run e2e:desk pin their throwaway journals with it (JOURNAL_ANCHOR=demo); the real journal never.`
      : `ready: ${fmtEth(after)} ETH. Next: npm run journal:anchor (once) or npm run journal:anchor -- --watch (every ${env.anchorEveryMin} min, only when the journal changed)`,
  );
}

async function anchor() {
  const dir = journalDir();
  const adopt = opt('adopt');
  if (adopt) {
    const { wallet: w } = await wallet({ needSecret: false });
    const address = await w.address().catch((e: unknown) => fail(isNotFound(e) ? 'No wallet yet: npm run wallet:setup' : explainCdpError(e)));
    const r = await adoptAnchor({ dir, rpc: publicRpc(), tx: adopt, address }).catch((e: unknown) => fail(`not adopted: ${(e as Error).message}`));
    log(`adopted ${r.tx}: ${r.heads.map((h) => `${h.day} #${h.seq}`).join(', ')} (npm run journal:proof checks it)`);
    return;
  }
  const env = walletEnv();
  if (!env.keyId || !env.keySecret) fail('No Coinbase API key: set COINBASE_API_KEY_ID and COINBASE_API_SECRET in .env (or CDP_API_KEY_ID / CDP_API_KEY_SECRET).');
  if (!env.walletSecret) fail('CDP_WALLET_SECRET is not set: see npm run wallet:setup.');
  const watch = has('watch');
  // The same code path as the server: guards, nonce, the request in flight, the heartbeat, pin requests.
  const svc = new AnchorService({ dir, root, env, mock: loadConfig().forceMock, log, ipv4: true });
  const st = await svc.start();
  if (st.mode === 'off') fail(`not pinning ${relative(root, dir) || dir}: ${st.reason}`);
  if (st.role !== 'owner') {
    await svc.stop();
    fail(`Another anchoring process (pid ${st.heldBy}) is running for ${dir}; it pins new entries every ${env.anchorEveryMin} min.`);
  }
  const quit = (code: number) => void svc.stop().finally(() => process.exit(code));
  process.on('SIGINT', () => quit(130));
  process.on('SIGTERM', () => quit(143));
  if (!watch) {
    const r = await svc.pinOnce();
    if (r.code === 'nothing_new') log(r.detail);
    else if (!r.ok) process.exitCode = 1;
    await svc.stop();
    return;
  }
  log(`watching ${relative(root, dir) || dir}: every ${st.everyMin} min when it changed, and when a lens asks (pid ${process.pid})`);
}

/** A path as the person typed it: relative to where npm was run. */
const shown = (p: string) => relative(process.env.INIT_CWD ?? root, p) || p;

function printProof(dir: string, r: ProofReport, demo: boolean, copy: boolean) {
  const at = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
  console.log(`EYELINE journal proof${demo ? ' (demo wallet)' : copy ? ' (a copy of the journal)' : ''}: ${shown(dir)}`);
  if (r.address) console.log(`${demo ? 'demo wallet' : 'wallet'} ${r.address} on Base Sepolia (testnet): ${addressUrl(r.address)}`);
  if (r.anchors.length) {
    const n = r.anchors.length;
    if (demo) console.log(`\n${n} demo anchor${n === 1 ? '' : 's'} on chain:`);
    else if (copy) console.log(n === 1 ? "\n1 anchor on chain, the wallet's first transaction:" : `\n${n} anchors on chain, every transaction the wallet sent up to the newest of them:`);
    else console.log(n === 1 ? '\n1 anchor on chain, the only transaction this wallet has sent:' : `\n${n} anchors on chain, every transaction this wallet has sent:`);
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

/** Complete lines only: a line being written right now is left out of the copy. */
function copyComplete(src: string, dst: string): void {
  const raw = readFileSync(src, 'utf8');
  writeFileSync(dst, raw.slice(0, raw.lastIndexOf('\n') + 1));
}

/** Copy the journal and its anchors to `out`, check the copy itself (as a copy), and describe it in a README. True when it checks out. */
async function writeBundle(from: string, out: string, rpc: Rpc, address?: string): Promise<boolean> {
  mkdirSync(out, { recursive: true });
  const files = readdirSync(from)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) || f === ANCHORS_FILE)
    .sort();
  for (const f of files) copyComplete(join(from, f), join(out, f));
  // What goes out is exactly what is checked: the copy, read back from disk, against the chain.
  const r = await verifyAnchors({ dir: out, rpc, address, copy: true });
  const takenAt = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const lines = [
    '# EYELINE decision journal: proof bundle',
    '',
    `A copy of EYELINE Desk's decision journal (\`${files.filter((f) => f !== ANCHORS_FILE).join('`, `')}\`) and its anchors (\`${ANCHORS_FILE}\`), taken ${takenAt} UTC.`,
    '',
    `Each anchor is a 0 ETH transaction from EYELINE's Coinbase wallet to itself on **Base Sepolia, a testnet**, whose input is the journal's head hashes in plain text (BaseScan: "View Input As > UTF-8"). Wallet: [\`${r.address}\`](${r.address ? addressUrl(r.address) : ''}).`,
    '',
    '## Check it (no keys, no account)',
    '',
    '```bash',
    `npm run journal:proof -- --dir ${shown(out)}`,
    '# on a fresh clone (no .data/journal), plain `npm run journal:proof` checks this copy too',
    '# optional: --rpc <your own Base Sepolia node>',
    '```',
    '',
    "It recomputes every day's SHA-256 chain, reads each anchor from the chain, and requires every transaction the wallet sent up to this copy's newest anchor to be one of the listed anchors, so none can be left out of it. The wallet keeps pinning after a copy is taken: those later transactions are counted in a note, not checked here. A rewritten day fails even when its new chain is internally consistent.",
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
    `- ${r.anchors.length} anchor${r.anchors.length === 1 ? '' : 's'}: every transaction the wallet had sent when this copy was taken.`,
    ...r.days.map((d) => `- ${d.day}: ${d.entries} entries, ${d.anchored ? `1-${d.anchored} pinned (longest wait for an anchor: ${fmtWait(d.maxWaitMin!)})` : 'not anchored'}${d.tail ? `, ${d.tail} newer not pinned yet` : ''}`),
    ...r.anchors.slice(-5).map((a) => `- anchor: [block ${a.block}](${a.url}), ${a.time.slice(0, 16).replace('T', ' ')} UTC`),
    '',
    r.ok ? 'Result: OK.' : `Result: BROKEN (${r.problems.length} problem${r.problems.length === 1 ? '' : 's'}): see \`npm run journal:proof\`.`,
    '',
  ];
  writeFileSync(join(out, 'README.md'), lines.join('\n'));
  console.log(`\nbundle: ${files.length} files and README.md in ${shown(out)}; the copy, checked as a copy: ${r.ok ? 'OK' : 'BROKEN'}`);
  for (const p of r.problems) console.log(`  ${p}`);
  return r.ok;
}

/** What a fresh clone has: the copy published in the repo (`.data/` is never committed). */
const publishedCopy = join(root, 'docs', 'proof');

async function proof() {
  const demo = has('demo');
  let dir = opt('dir') ? userPath(opt('dir')!) : journalDir();
  if (!opt('dir') && !existsSync(dir) && existsSync(join(publishedCopy, ANCHORS_FILE))) {
    console.log(`No journal on this machine (${shown(dir)}): checking the copy published in the repo, ${shown(publishedCopy)}.\n`);
    dir = publishedCopy;
  }
  if (!existsSync(dir)) fail(`no journal at ${dir}`);
  const out = opt('bundle');
  // Anything but the live journal is a copy: the wallet has kept pinning since it was taken.
  const copy = !demo && !samePath(dir, journalDir());
  if (demo && out) fail('--bundle is for the real journal only');
  if (copy && out) fail(`--bundle copies the live journal (${shown(journalDir())}); ${shown(dir)} is already a copy`);
  const rpcUrl = opt('rpc');
  const rpc = publicRpc(rpcUrl ? { urls: [rpcUrl] } : {});
  // A demo journal is never pinned from the real wallet.
  const refuse = demo ? readAnchors(realJournalDir()).slice(0, 1).map((r) => r.from) : undefined;
  const n = readAnchors(dir).length;
  if (n) console.log(`Reading ${n} anchor${n === 1 ? '' : 's'} from Base Sepolia...\n`);
  const report = await verifyAnchors({ dir, rpc, address: opt('address'), demo, refuse, copy }).catch((e: unknown) => fail(`proof failed to run: ${(e as Error).message}`));
  printProof(dir, report, demo, copy);
  if (out) {
    if (!report.ok) fail('\nNo bundle written: the journal does not check out (above).');
    if (!(await writeBundle(dir, userPath(out), rpc, opt('address')))) process.exit(1);
  }
  process.exit(report.ok ? 0 : 1);
}

const run: Record<string, () => Promise<void>> = { setup, anchor, proof };
const fn = cmd ? run[cmd] : undefined;
if (!fn) fail('usage: anchor-cli.ts setup [--demo] | anchor [--watch] [--adopt TX] | proof [--dir D] [--rpc URL] [--address 0x…] [--bundle OUT] [--demo]');
await fn().catch((e: unknown) => fail(explainCdpError(e)));
// The SDK's keep-alive sockets would hold a one-shot command open for a while.
if (!(cmd === 'anchor' && has('watch'))) process.exit(process.exitCode ?? 0);
