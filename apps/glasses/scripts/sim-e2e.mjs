// End-to-end on the real glasses runtime: drives the Even Hub simulator's
// automation API (inputs, glasses screenshots, console) through the café demo.
//
//   npm run e2e:sim                      # starts server + Vite + simulator, runs, stops them
//   node apps/glasses/scripts/sim-e2e.mjs --attach [--port 9898] [--out docs/screens]
//
// Every decision is confirmed with a real (simulated) tap only after it has
// been on the lens for 1.5 s - the same path a wearer takes.
//
// Two things about the simulator on macOS:
//  - macOS suspends the web view of a covered window, so cards pushed by the
//    server pile up unseen. This script brings the simulator to the front, and
//    while it polls takes a webview snapshot every 2 s, which keeps the page
//    running even when you work in another app (macOS then refuses to raise it);
//  - the run ends by opening the exit dialog, which closes EYELINE's page in the
//    simulator: start a fresh simulator before the next --attach run.
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, d) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : d;
};
const attach = args.includes('--attach');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const simPort = Number(opt('port', 9898));
const serverPort = Number(opt('server-port', 8797));
const out = resolve(root, opt('out', '.tmp/screens'));
const lensDir = opt('lens-dir') ? resolve(root, opt('lens-dir')) : null;
/** Stable names for README images (titles carry live prices). */
const STABLE = [
  [/^NEXT: /, 'brief'],
  [/^SOL [\d.]+/, 'context'],
  [/^NO: funding/, 'fact-check'],
  [/^Q: your/, 'question'],
  [/^▶ TRIM/, 'trim'],
  [/^SENDING TRIM/, 'sending'],
  [/^DONE: SOLD/, 'done'],
  [/^▶ OPEN LONG/, 'call'],
  [/^DONE: BOUGHT/, 'done-stop'],
  [/^RECAP/, 'recap'],
];
const API = `http://127.0.0.1:${simPort}/api`;
mkdirSync(out, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
function start(cmd, argv, env = {}, cwd = root) {
  // own process group, so the whole tree (npx -> node -> simulator binary) can be stopped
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
/** macOS pauses the web view of a hidden window: put the simulator in front for the run. */
const toFront = () =>
  process.platform === 'darwin'
    ? new Promise((r) => execFile('osascript', ['-e', 'tell application "System Events" to set frontmost of (first process whose name is "evenhub-simulator") to true'], () => r()))
    : Promise.resolve();
let since = -1;
const frames = [];
let awakeAt = 0;
/**
 * macOS suspends the web view of a covered window, and refuses to bring the
 * simulator to the front while you are using another app: cards then queue
 * unseen. A webview snapshot makes the page run again, so polling takes one
 * every 2 s (it is not a gesture: the lens never sees it).
 */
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
  const file = join(out, `${String(++shots).padStart(2, '0')}-${name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 40)}.png`);
  const png = Buffer.from(await r.arrayBuffer());
  writeFileSync(file, png);
  const stable = name === 'menu' ? 'menu' : STABLE.find(([re]) => re.test(name))?.[1];
  if (lensDir && stable) {
    mkdirSync(lensDir, { recursive: true });
    writeFileSync(join(lensDir, `${stable}.png`), png);
  }
  return file;
}

const results = [];
const check = (name, ok) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
};

try {
  if (!attach) {
    start('npx', ['tsx', 'apps/server/src/main.ts'], { EYELINE_MOCK: '1', PAIR_CODE: '123456', WHISPER: '0', PORT: String(serverPort), DATA_DIR: join(root, '.tmp', 'e2e-sim-data'), TELEGRAM_BOT_TOKEN: '', TELEGRAM_SESSION: '', COINBASE_TRADING: '' });
    start('npx', ['vite', '--port', '5173', '--strictPort'], {}, join(root, 'apps', 'glasses'));
    await until(async () => (await fetch(`http://localhost:${serverPort}/health`)).ok, 30_000, 'server');
    await until(async () => (await fetch('http://localhost:5173/')).ok, 30_000, 'vite');
    const url = `http://localhost:5173/?server=${encodeURIComponent(`ws://localhost:${serverPort}/ws`)}&code=123456&debug=1`;
    start('npx', ['evenhub-simulator', '--no-glow', '--automation-port', String(simPort), url]);
    await until(async () => (await (await fetch(`${API}/ping`)).text()).includes('pong'), 30_000, 'simulator');
  }
  await toFront();
  await until(async () => (await poll(), frames.some((f) => f.title)), 30_000, 'first card');
  check('glasses paired and show a card (never a black screen)', Boolean(lastFrame()?.status));
  await shot('brief');

  // OS contextual menu -> "Cafe demo" (6th item)
  await input('context_menu');
  await sleep(600);
  await shot('menu');
  for (let i = 0; i < 5; i++) {
    await input('down');
    await sleep(250);
  }
  await input('click');
  await until(async () => (await poll(), /^NEXT: Rahul/.test(lastFrame()?.title ?? '')), 15_000, 'demo brief');
  check('menu starts the demo with the meeting brief', true);
  await sleep(1500);
  await shot('demo-brief');
  await input('click'); // "tap start"

  const seen = new Set();
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await poll();
    const f = lastFrame();
    if (f?.title && !seen.has(f.title)) {
      seen.add(f.title);
      await sleep(400);
      await shot(f.title);
      console.log(`  lens: ${f.title}${f.body?.length ? ` / ${f.body.join(' / ')}` : ''}`);
      if (f.tone === 'decision' && f.title.startsWith('▶')) {
        await sleep(1500); // read it, then confirm
        await input('click');
      }
      if (/^RECAP/.test(f.title)) break;
    }
    await sleep(300);
  }
  const titles = [...seen];
  check('context card for SOL with your position', titles.some((t) => /^SOL [\d.]+/.test(t)));
  check('funding claim contradicted by live data', titles.some((t) => /^NO: funding is/.test(t)));
  check('question about your book answered', titles.some((t) => t.startsWith('Q: your SOL')));
  check('trim offered as a framed decision', titles.some((t) => t.startsWith('▶ TRIM 50% SOL')));
  check('trim executed after a tap', titles.some((t) => t.startsWith('DONE: SOLD')));
  check('ETH long offered with its stop', titles.some((t) => t.startsWith('▶ OPEN LONG ETH')));
  check('ETH long executed', titles.some((t) => t.startsWith('DONE: BOUGHT')));
  check('recap on the lens', titles.some((t) => t.startsWith('RECAP')));
  const recap = frames.find((f) => f.title?.startsWith('RECAP'));
  check('recap names what you owe', Boolean(recap?.body?.some((l) => l.startsWith('you owe: deck'))));

  // Root double tap -> system exit dialog
  await input('double_click'); // hide the recap
  await sleep(800);
  await input('double_click'); // nothing on the lens: exit dialog
  await sleep(1200);
  await shot('exit-dialog');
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
