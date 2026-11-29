// EYELINE Desk on the real glasses runtime: drives the Even Hub simulator's automation
// API through the menu's "Desk demo" (Desk view -> framed two-leg decision -> tap ->
// both legs fill on live books -> DEMO price shock -> leg guard -> tap -> both legs trimmed ->
// the decision journal -> tap -> pinned on Base Sepolia by the demo Coinbase wallet).
//
//   node apps/glasses/scripts/sim-desk.mjs --lens-dir docs/lens     # starts server + Vite + simulator
//
// The pin uses eyeline-demo (npm run wallet:setup -- --demo) with the Coinbase keys from .env,
// never the journal's real wallet; journal:proof --demo checks it on chain afterwards.
// Keep the simulator window visible (macOS pauses hidden web views); this script brings it to the front.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const args = process.argv.slice(2);
const opt = (name, d) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : d;
};
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const simPort = Number(opt('port', 9899));
const serverPort = Number(opt('server-port', 8798));
const out = resolve(root, opt('out', '.tmp/screens-desk'));
const lensDir = opt('lens-dir') ? resolve(root, opt('lens-dir')) : null;
/** Stable names for README images (titles carry live numbers). */
const STABLE = [
  [/^DESK /, 'desk'],
  [/^\w+ CARRY [+-]\d+% APR NET/, 'carry'],
  [/^▶ OPEN \w+ CARRY/, 'pair'],
  [/^SENDING 2 LEGS/, 'pair-sending'],
  [/^DONE: \w+ PAIR OPEN/, 'pair-done'],
  [/^▶ \w+ SHORT LEG \d+% FROM LIQ/, 'guard'],
  [/^TRIM BOTH/, 'guard-sending'],
  [/^DONE: TRIMMED BOTH/, 'guard-done'],
  [/^JOURNAL: /, 'journal'],
  [/^PINNED ON BASE: BLOCK/, 'journal-pinned'],
];
// Only the Coinbase variables from .env (DEMO_CDP_* first), in demo mode: the server pins its throwaway
// journal with eyeline-demo and refuses the real wallet and the real journal.
const dotenv = existsSync(join(root, '.env')) ? parseEnv(readFileSync(join(root, '.env'), 'utf8')) : {};
const ownProject = Boolean(dotenv.DEMO_CDP_API_KEY_ID);
const coinbase = {
  JOURNAL_ANCHOR: 'demo',
  CDP_API_KEY_ID: (ownProject ? dotenv.DEMO_CDP_API_KEY_ID : (dotenv.CDP_API_KEY_ID ?? dotenv.COINBASE_API_KEY_ID)) ?? '',
  CDP_API_KEY_SECRET: (ownProject ? dotenv.DEMO_CDP_API_KEY_SECRET : (dotenv.CDP_API_KEY_SECRET ?? dotenv.COINBASE_API_SECRET)) ?? '',
  CDP_WALLET_SECRET: (ownProject ? dotenv.DEMO_CDP_WALLET_SECRET : dotenv.CDP_WALLET_SECRET) ?? '',
  COINBASE_API_KEY_ID: '',
  COINBASE_API_SECRET: '',
  COINBASE_API_KEY: '',
  COINBASE_TRADING: '',
  DEMO_CDP_API_KEY_ID: '',
};
const pinning = Boolean(coinbase.CDP_API_KEY_ID && coinbase.CDP_API_KEY_SECRET && coinbase.CDP_WALLET_SECRET);
const API = `http://127.0.0.1:${simPort}/api`;
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
function start(cmd, argv, env = {}, cwd = root) {
  const p = spawn(cmd, argv, { cwd, env: { ...process.env, ...env }, stdio: 'ignore', detached: true });
  children.push(p);
  return p;
}
async function until(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (await fn()) return;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const input = (action) => fetch(`${API}/input`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
const toFront = () =>
  process.platform === 'darwin'
    ? new Promise((r) => execFile('osascript', ['-e', 'tell application "System Events" to set frontmost of (first process whose name is "evenhub-simulator") to true'], () => r()))
    : Promise.resolve();
let since = -1;
const frames = [];
/**
 * macOS suspends the simulator's web view while another app covers it (and
 * won't raise it while you type elsewhere), so frames would queue unseen.
 * Grabbing a web-view screenshot every 2 s keeps the page running; it is not
 * a gesture, so the lens never sees it. (Same as sim-e2e.mjs.)
 */
let awakeAt = 0;
async function keepAwake() {
  if (process.platform !== 'darwin' || Date.now() - awakeAt < 2000) return;
  awakeAt = Date.now();
  await fetch(`${API}/screenshot/webview`)
    .then((r) => r.arrayBuffer())
    .catch(() => undefined);
}
async function poll() {
  await keepAwake();
  const r = await fetch(`${API}/console${since >= 0 ? `?since_id=${since}` : ''}`);
  const j = await r.json();
  for (const e of j.entries ?? []) {
    since = Math.max(since, e.id);
    const m = /^\[eyeline\] lens (.*)$/.exec(e.message);
    if (m) frames.push({ at: Date.now(), ...JSON.parse(m[1]) });
    if (/\[uncaught\]|\[unhandledrejection\]/.test(e.message)) console.log(`  ! ${e.message}`);
  }
}
const lastFrame = () => frames[frames.length - 1];
let shots = 0;
async function shot(name) {
  const r = await fetch(`${API}/screenshot/glasses`);
  const png = Buffer.from(await r.arrayBuffer());
  writeFileSync(join(out, `${String(++shots).padStart(2, '0')}-${name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 40)}.png`), png);
  const stable = STABLE.find(([re]) => re.test(name))?.[1];
  if (lensDir && stable) {
    mkdirSync(lensDir, { recursive: true });
    writeFileSync(join(lensDir, `${stable}.png`), png);
  }
}
const results = [];
const check = (name, ok) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
};

try {
  const dataDir = mkdtempSync(join(tmpdir(), 'eyeline-sim-desk-'));
  start('npx', ['tsx', 'apps/server/src/main.ts'], { ...coinbase, EYELINE_MOCK: '1', PAIR_CODE: '123456', WHISPER: '0', DEEPGRAM_API_KEY: '', PORT: String(serverPort), DATA_DIR: dataDir, TELEGRAM_BOT_TOKEN: '', TELEGRAM_SESSION: '', VOICE_ID: '0', HYPERLIQUID_TESTNET_AGENT_KEY: '', HYPERLIQUID_API_WALLET_PRIVATE_KEY: '', HYPERLIQUID_MAINNET_ACCOUNT: '', BYBIT_TESTNET_API_KEY: '', DERIBIT_TESTNET_CLIENT_ID: '' });
  start('npx', ['vite', '--port', '5174', '--strictPort'], {}, join(root, 'apps', 'glasses'));
  await until(async () => (await fetch(`http://localhost:${serverPort}/health`)).ok, 30_000, 'server');
  await until(async () => (await fetch('http://localhost:5174/')).ok, 30_000, 'vite');
  const url = `http://localhost:5174/?server=${encodeURIComponent(`ws://localhost:${serverPort}/ws`)}&code=123456&debug=1`;
  start('npx', ['evenhub-simulator', '--no-glow', '--automation-port', String(simPort), url]);
  await until(async () => (await (await fetch(`${API}/ping`)).text()).includes('pong'), 30_000, 'simulator');
  await toFront();
  await until(async () => (await poll(), frames.some((f) => f.title)), 30_000, 'first card');
  check('glasses paired and show a card', Boolean(lastFrame()?.title));
  await sleep(4000); // the desk board's first poll

  // OS contextual menu -> "Desk demo" (9th item)
  await input('context_menu');
  await sleep(600);
  for (let i = 0; i < 8; i++) {
    await input('down');
    await sleep(250);
  }
  await input('click');

  const seen = new Set();
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    await poll();
    const f = lastFrame();
    if (f?.title && !seen.has(`${f.title}#${f.rev}`)) {
      seen.add(`${f.title}#${f.rev}`);
      await sleep(400);
      await shot(f.title);
      console.log(`  lens: ${f.title}${f.body?.length ? ` / ${f.body.join(' / ')}` : ''}${f.hint ? ` [${f.hint}]` : ''}`);
      if ((f.tone === 'decision' && f.title.startsWith('▶')) || /^\w+ CARRY [+-]\d+% APR NET/.test(f.title) || (pinning && /^JOURNAL: /.test(f.title))) {
        await sleep(1500); // read it, then tap (a carry card's tap brings up the framed decision; the journal's pins it)
        await input('click');
      }
      if (/^PINNED ON BASE: BLOCK|^NOT PINNED|^NOTHING NEW TO PIN|^SENT: |^NOT DONE|^UNHEDGED/.test(f.title) || (!pinning && /^JOURNAL: /.test(f.title))) break;
    }
    await sleep(300);
  }
  const titles = [...seen].map((s) => s.split('#')[0]);
  check('the Desk view on the lens', titles.some((t) => /^DESK /.test(t)));
  check('a framed two-leg decision', titles.some((t) => /^▶ OPEN \w+ CARRY/.test(t)));
  check('both legs filled after a tap', titles.some((t) => /^DONE: \w+ PAIR OPEN/.test(t)));
  check('the leg guard interrupts', titles.some((t) => /^▶ \w+ SHORT LEG \d+% FROM LIQ/.test(t)));
  check('both legs trimmed together after a tap', titles.some((t) => /^DONE: TRIMMED BOTH/.test(t)));
  check('the decision journal ends the demo', titles.some((t) => /^JOURNAL: /.test(t)));
  if (pinning) {
    check('tap: pinned on Base Sepolia by the demo Coinbase wallet', titles.some((t) => /^PINNED ON BASE: BLOCK [\d,]+$/.test(t)));
    const p = spawnSync('npx', ['tsx', 'apps/server/src/anchor-cli.ts', 'proof', '--dir', join(dataDir, 'journal'), '--demo'], { cwd: root, encoding: 'utf8' });
    check('the pin verifies on Base Sepolia (journal:proof --demo)', p.status === 0 && /^OK/m.test(p.stdout));
    if (p.status !== 0) console.log((p.stdout + p.stderr).slice(-600));
    const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    const pins = read(join(dataDir, 'journal', 'anchors.jsonl'));
    const real = read(join(root, '.data', 'journal', 'anchors.jsonl'))[0]?.from?.toLowerCase();
    check("the pin came from the demo wallet, never the journal's real one", pins.length > 0 && pins.every((r) => r.from.toLowerCase() !== real));
  } else console.log('SKIP  pinned on Base: no Coinbase key in .env (npm run wallet:setup -- --demo)');
} catch (e) {
  check(`run completed (${e.message})`, false);
} finally {
  for (const c of children) {
    try {
      process.kill(-c.pid, 'SIGTERM');
    } catch {
      c.kill('SIGTERM');
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed | screenshots in ${out}`);
  process.exitCode = failed ? 1 : 0;
}
