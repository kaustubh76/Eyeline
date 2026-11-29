// EYELINE Desk end-to-end over the real WebSocket protocol (live public market data, paper twins).
//   node apps/server/scripts/desk-e2e.mjs            # spawns its own server with a temporary data dir
// Drives the menu's "Desk demo" like the glasses would: the Desk view, a framed two-leg decision,
// a tap, both legs filled against live order books, the scripted price shock (labelled DEMO), the
// leg guard, a tap that trims both legs, and a decision journal whose hash chain verifies. Then the
// journal card: a tap pins this run's journal on Base Sepolia with the demo Coinbase wallet (eyeline-demo,
// never the real one; Coinbase keys from .env), and journal:proof --demo checks the pin on chain.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { getTextWidth } from '@evenrealities/pretext';
import WebSocket from 'ws';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = Number(process.env.E2E_PORT) || 8898;
const code = '123456';
const GLYPHS = '●○▲▼△▽▶▷◀■□━─│★·•…→←↑↓°±×';
const fitsLens = (s) => getTextWidth(s) <= 530 && [...s].every((c) => (c >= ' ' && c <= '~') || GLYPHS.includes(c));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? `  (${detail})` : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await wait(100);
  }
  return false;
}

const dataDir = mkdtempSync(join(tmpdir(), 'eyeline-desk-e2e-'));
// Only the Coinbase variables come from .env (DEMO_CDP_* first: a demo project of its own), in demo mode:
// the server pins this throwaway journal with eyeline-demo; it refuses the real wallet and the real journal.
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
const env = { ...process.env, ...coinbase, EYELINE_MOCK: '1', PAIR_CODE: code, PORT: String(port), WHISPER: '0', DEEPGRAM_API_KEY: '', OPENAI_API_KEY: '', DATA_DIR: dataDir, VOICE_ID: '0', TELEGRAM_BOT_TOKEN: '', TELEGRAM_SESSION: '', HYPERLIQUID_TESTNET_AGENT_KEY: '', HYPERLIQUID_API_WALLET_PRIVATE_KEY: '', HYPERLIQUID_MAINNET_ACCOUNT: '', DERIBIT_TESTNET_CLIENT_ID: '', BYBIT_TESTNET_API_KEY: '', BINANCE_TESTNET_API_KEY: '', DESK_LEG_USD: '200' };
let server = null;
try {
  server = spawn('npx', ['tsx', 'apps/server/src/main.ts'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let ready = false;
  let deskUp = false;
  server.stdout.on('data', (d) => {
    const s = String(d);
    if (s.includes('ready |')) ready = true;
    if (s.includes('desk: running')) deskUp = true;
    if (process.env.E2E_VERBOSE) process.stdout.write(`  [server] ${s}`);
  });
  if (!(await until(() => ready && deskUp, 60_000))) throw new Error('server or desk did not start');

  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  const msgs = [];
  ws.on('message', (d, bin) => !bin && msgs.push(JSON.parse(String(d))));
  await new Promise((r) => ws.on('open', r));
  const send = (m) => ws.send(JSON.stringify(m));
  send({ t: 'hello', deviceId: 'desk-e2e', code });
  await until(() => msgs.some((m) => m.t === 'paired'), 5000);
  const frames = () => msgs.filter((m) => m.t === 'frame' && m.frame).map((m) => m.frame);
  const last = (re) => [...frames()].reverse().find((f) => re.test(f.title));
  const tap = (f) => send({ t: 'input', gesture: 'click', cardId: f.id, rev: f.rev, shownForMs: 1500 });

  send({ t: 'view', name: 'desk' });
  check('the Desk view answers on the lens', await until(() => Boolean(last(/^DESK /)), 20_000), frames().map((f) => f.title).join(' | '));

  send({ t: 'menu', item: 'desk_demo' });
  // The best carry that clears the bar arrives as a card first (tap -> decision); with none, SOL's decision directly.
  await until(() => Boolean(last(/^\w+ CARRY [+-]\d+% APR NET$|^▶ OPEN \w+ CARRY/)), 30_000);
  const carry = last(/^\w+ CARRY [+-]\d+% APR NET$/);
  if (carry && !last(/^▶ OPEN \w+ CARRY/)) {
    check('the best carry reaches the lens as a card with its venues', /^short .+ \| long .+/.test(carry.body[0] ?? '') && /^tap open \$200/.test(carry.hint), `${carry.body.join(' / ')} [${carry.hint}]`);
    await wait(600);
    tap(carry);
  }
  const offered = await until(() => Boolean(last(/^▶ OPEN \w+ CARRY \$200\/LEG\?$/)), 30_000);
  check('a framed two-leg decision is offered', offered, frames().map((f) => f.title).slice(-5).join(' | '));
  const decision = last(/^▶ OPEN \w+ CARRY/);
  check('both legs and their venues are named on it', Boolean(decision && /^short .+ \| long .+/.test(decision.body[0] ?? '')), decision?.body.join(' / '));
  if (decision) {
    await wait(600);
    tap(decision);
  }
  check('tap: SENDING 2 LEGS with the cancel window', await until(() => Boolean(last(/^SENDING 2 LEGS \w+/)), 10_000));
  const done = await until(() => Boolean(last(/^DONE: \w+ PAIR OPEN|^NOT SENT|^LEG 2 FAILED|^UNHEDGED/)), 30_000);
  const opened = last(/^DONE: \w+ PAIR OPEN/);
  check('both legs filled against live order books (paper twins)', Boolean(done && opened), last(/^NOT SENT|^LEG 2|^UNHEDGED/)?.body.join(' / '));
  if (opened) check('the fill names both quantities and venues', /short .+ paper/.test(opened.body[0] ?? '') && /long .+ paper/.test(opened.body[1] ?? ''), opened.body.join(' / '));

  const guarded = await until(() => Boolean(last(/^▶ \w+ SHORT LEG \d+% FROM LIQ$/)), 30_000);
  const guard = last(/^▶ \w+ SHORT LEG/);
  check('scripted shock: the leg guard interrupts as a framed decision', guarded, frames().map((f) => f.title).slice(-4).join(' | '));
  if (guard) {
    check('the guard says DEMO and shows the other leg', /DEMO PRICE/.test(guard.body.join(' ')) && /leg .+ safe/.test(guard.body.join(' ')), guard.body.join(' / '));
    check('the guard offers to trim BOTH legs', /^tap trim both 25%/.test(guard.hint), guard.hint);
    await wait(600);
    tap(guard);
  }
  check('tap: both legs trimmed together, hedge intact', await until(() => Boolean(last(/^DONE: TRIMMED BOTH 25%/)), 30_000), frames().map((f) => f.title).slice(-4).join(' | '));

  // The demo's last beat: the decision journal, and a tap that pins it on Base Sepolia.
  const journalShown = await until(() => Boolean(last(/^JOURNAL: /)), 20_000);
  const journalCard = last(/^JOURNAL: /);
  check('the journal card ends the demo', journalShown && (!pinning || /^tap pin now/.test(journalCard?.hint ?? '')), journalCard ? `${journalCard.title} / ${journalCard.body.join(' / ')} [${journalCard.hint}]` : frames().map((f) => f.title).slice(-3).join(' | '));
  if (pinning && journalCard) {
    await wait(600);
    tap(journalCard);
    const why = () => last(/^NOT PINNED|^NOTHING NEW|^SENT: /);
    const settled = await until(() => Boolean(last(/^PINNED ON BASE: BLOCK/) || why()), 120_000);
    check('tap: pinned on Base Sepolia by the demo Coinbase wallet', settled && Boolean(last(/^PINNED ON BASE: BLOCK [\d,]+$/)), why() ? `${why().title} / ${why().body.join(' / ')}` : frames().map((f) => f.title).slice(-3).join(' | '));
  } else if (!pinning) console.log('SKIP  pinned on Base: no Coinbase key in .env (npm run wallet:setup -- --demo)');
  check('every Desk line fits 530 px of the G2 font, verified glyphs only', frames().filter((f) => /DESK|CARRY|LEG|PAIR|TRIMMED|JOURNAL|PINN/.test(f.title)).every((f) => [f.title, ...f.body, f.hint].every(fitsLens)));

  ws.close();
  await wait(500);
  const day = new Date().toISOString().slice(0, 10);
  const file = join(dataDir, 'journal', `${day}.jsonl`);
  const events = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).event) : [];
  const has = (...e) => e.every((x) => events.includes(x));
  check('journal: offered, confirmed, both fills, pair opened, guard, trimmed', has('offered', 'confirmed', 'filled', 'pair_opened', 'guard', 'pair_trimmed') && events.filter((e) => e === 'filled').length >= 2, events.join(','));
  const v = spawnSync('npx', ['tsx', 'apps/server/src/journal-verify.ts'], { cwd: root, env, encoding: 'utf8' });
  check('journal hash chain verifies (npm run journal:verify)', v.status === 0 && /^OK/m.test(v.stdout), v.stdout + v.stderr);
  if (pinning) {
    const p = spawnSync('npx', ['tsx', 'apps/server/src/anchor-cli.ts', 'proof', '--dir', join(dataDir, 'journal'), '--demo'], { cwd: root, env, encoding: 'utf8' });
    check('the pin verifies on Base Sepolia (journal:proof --demo)', p.status === 0 && /^OK/m.test(p.stdout), (p.stdout + p.stderr).slice(-600));
    const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    const pins = read(join(dataDir, 'journal', 'anchors.jsonl'));
    const real = read(join(root, '.data', 'journal', 'anchors.jsonl'))[0]?.from?.toLowerCase();
    check("the pin came from the demo wallet, never the journal's real one", pins.length > 0 && pins.every((r) => r.from.toLowerCase() !== real), pins.map((r) => r.from).join(', '));
  }
} catch (e) {
  check('desk e2e ran', false, e.message);
} finally {
  if (server) {
    try {
      process.kill(-server.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
