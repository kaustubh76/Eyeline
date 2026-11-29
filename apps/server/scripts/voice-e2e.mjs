// EYELINE hears you: a live conversation end to end through the real Deepgram, with synthesized voices.
//   npm run e2e:voice          (macOS `say` + `afconvert`; DEEPGRAM_API_KEY from .env; ~45 s of audio, about $0.01)
// Speaks a café meeting with two macOS voices (you and Rahul), streams it as 16 kHz PCM over the real glasses
// socket into a live conversation (menu: Start / end) on a throwaway server (demo book, no Telegram, no wallet),
// taps the decisions it offers after they've been on the lens, ends the conversation and checks what the lens
// showed. The audio carries no speaker tag (like the simulator's mic): who spoke comes from the words.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import WebSocket from 'ws';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = Number(process.env.E2E_PORT) || 8894;
const code = '123456';
const dotenv = existsSync(join(root, '.env')) ? parseEnv(readFileSync(join(root, '.env'), 'utf8')) : {};
const key = process.env.DEEPGRAM_API_KEY || dotenv.DEEPGRAM_API_KEY;
if (!key) {
  console.log('SKIP  e2e:voice needs DEEPGRAM_API_KEY (in .env)');
  process.exit(0);
}
if (process.platform !== 'darwin') {
  console.log('SKIP  e2e:voice needs macOS (say, afconvert)');
  process.exit(0);
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? `  (${String(detail).slice(0, 300)})` : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await wait(100);
  }
  return Boolean(fn());
}

/* ------------------------------ the voices ------------------------------ */

const LINES = [
  ['other', 'Good to finally meet. Honestly, Solana looks heavy after this week.'],
  ['self', "Yeah, it's been a choppy week."],
  // The demo script's line: while SOL funding is positive (it has been all week), an urgent NO.
  ['other', 'And funding on SOL is negative right now, shorts are getting paid.'],
  ['other', 'Wait, are you still long Solana?'],
  ['self', "I am, but I'll trim half my SOL into this bounce."],
  ['self', "I'm going long Ethereum here, stop at fifteen hundred."],
  ['other', 'Can you send me the deck by Thursday?'],
  ['self', "Done. I'll send you the deck by Thursday."],
];
const installed = execFileSync('say', ['-v', '?'], { encoding: 'utf8' });
const pick = (...names) => names.find((n) => new RegExp(`^${n}\\s`, 'm').test(installed));
const VOICE = { self: pick('Samantha', 'Alex', 'Fred'), other: pick('Rishi', 'Daniel', 'Karen') };
const dir = mkdtempSync(join(tmpdir(), 'eyeline-voice-e2e-'));
function pcmOf(i, voice, text) {
  const aiff = join(dir, `${i}.aiff`);
  const wav = join(dir, `${i}.wav`);
  execFileSync('say', [...(voice ? ['-v', voice] : []), '-o', aiff, text]);
  execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', aiff, wav]);
  const b = readFileSync(wav);
  for (let o = 12; o + 8 <= b.length; ) {
    const size = b.readUInt32LE(o + 4);
    if (b.toString('ascii', o, o + 4) === 'data') return b.subarray(o + 8, o + 8 + size);
    o += 8 + size + (size % 2);
  }
  throw new Error(`no audio in ${wav}`);
}
const speech = LINES.map(([who, text], i) => ({ who, text, pcm: pcmOf(i, VOICE[who], text) }));

/* ------------------------------ the server ------------------------------ */

const blank = Object.fromEntries(
  [
    'TELEGRAM_BOT_TOKEN', 'TELEGRAM_SESSION', 'TELEGRAM_API_ID', 'TELEGRAM_API_HASH', 'OPENAI_API_KEY', 'NOTION_TOKEN', 'GOOGLE_REFRESH_TOKEN',
    'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'CDP_WALLET_SECRET', 'COINBASE_API_KEY_ID', 'COINBASE_API_SECRET', 'COINBASE_API_KEY', 'COINBASE_TRADING', 'DEMO_CDP_API_KEY_ID',
    'HYPERLIQUID_TESTNET_AGENT_KEY', 'HYPERLIQUID_API_WALLET_PRIVATE_KEY', 'HYPERLIQUID_MAINNET_ACCOUNT', 'DERIBIT_TESTNET_CLIENT_ID', 'BYBIT_TESTNET_API_KEY', 'BINANCE_TESTNET_API_KEY',
  ].map((k) => [k, '']),
);
const env = {
  ...process.env,
  ...blank,
  DEEPGRAM_API_KEY: key,
  ...(dotenv.DEEPGRAM_MODEL ? { DEEPGRAM_MODEL: dotenv.DEEPGRAM_MODEL } : {}),
  EYELINE_MOCK: '1',
  JOURNAL_ANCHOR: 'off',
  DATA_DIR: mkdtempSync(join(tmpdir(), 'eyeline-voice-e2e-data-')),
  PAIR_CODE: code,
  PORT: String(port),
  WHISPER: '0',
  VOICE_ID: '0',
};
const log = [];
let server = null;
try {
  server = spawn('npx', ['tsx', 'apps/server/src/main.ts'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let ready = false;
  const onOut = (d) => {
    const s = String(d);
    log.push(s);
    if (s.includes('ready |')) ready = true;
    if (process.env.E2E_VERBOSE) process.stdout.write(`  [server] ${s}`);
  };
  server.stdout.on('data', onOut);
  server.stderr.on('data', onOut);
  if (!(await until(() => ready, 90_000))) throw new Error(`server did not start: ${log.join('').slice(-400)}`);

  const msgs = [];
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  ws.on('message', (d, bin) => !bin && msgs.push({ ...JSON.parse(String(d)), at: Date.now() }));
  await new Promise((r, j) => {
    ws.on('open', r);
    ws.on('error', j);
  });
  const send = (m) => ws.send(JSON.stringify(m));
  send({ t: 'hello', deviceId: 'voice-e2e', code });
  await until(() => msgs.some((m) => m.t === 'paired'), 5000);
  const frames = () => msgs.filter((m) => m.t === 'frame' && m.frame).map((m) => ({ ...m.frame, at: m.at }));

  // Start / end: a live conversation, Deepgram streaming.
  send({ t: 'menu', item: 'toggle' });
  if (!(await until(() => msgs.some((m) => m.t === 'state' && m.session === 'live'), 20_000))) throw new Error('the conversation did not start');

  // The wearer taps a decision once it has been on the lens for 1.6 s.
  const tapped = new Set();
  const tapper = setInterval(() => {
    const f = frames().at(-1);
    if (!f || !/^▶ (TRIM|OPEN|CLOSE)/.test(f.title) || tapped.has(`${f.id}:${f.rev}`) || Date.now() - f.at < 1600) return;
    tapped.add(`${f.id}:${f.rev}`);
    send({ t: 'input', gesture: 'click', cardId: f.id, rev: f.rev, shownForMs: Date.now() - f.at });
  }, 200);

  // Speak: 100 ms frames in real time, untagged (role byte 0), 1.5 s of quiet after each line.
  const frame = (pcm) => {
    const b = new Uint8Array(pcm.length + 1);
    b[0] = 0;
    b.set(pcm, 1);
    ws.send(b);
  };
  const quiet = Buffer.alloc(3200);
  for (const line of speech) {
    for (let o = 0; o < line.pcm.length; o += 3200) {
      frame(line.pcm.subarray(o, Math.min(o + 3200, line.pcm.length)));
      await wait(100);
    }
    // As the script says: after Rahul's lines, wait for the card (the lens paces cards about 6 s
    // apart); after yours, wait for the decision's tap and fill.
    const pause = line.who === 'other' ? 60 : 15;
    for (let i = 0; i < pause; i++) {
      frame(quiet);
      await wait(100);
    }
    if (line.who === 'self') await until(() => !/^▶ |^SENDING/.test(frames().at(-1)?.title ?? ''), 8000);
  }
  for (let i = 0; i < 30; i++) {
    frame(quiet);
    await wait(100);
  }
  clearInterval(tapper);
  send({ t: 'menu', item: 'toggle' }); // end: the recap
  await until(() => frames().some((f) => f.title.startsWith('RECAP')), 30_000);
  await wait(500);

  const heard = msgs.filter((m) => m.t === 'transcript' && m.final).map((m) => m.text);
  const all = frames();
  const titled = (re) => all.find((f) => re.test(f.title));
  console.log(`   heard: ${heard.join(' | ')}`);
  console.log(`   lens:  ${[...new Set(all.map((f) => f.title))].join(' | ')}`);

  check('Deepgram transcribes the conversation', heard.length >= 5 && /sol|solana/i.test(heard.join(' ')) && /deck/i.test(heard.join(' ')), heard.join(' | '));
  check('the status row shows what it heard', msgs.some((m) => m.t === 'status' && /^heard: "/.test(m.text)));
  check('a SOL card when Solana comes up', Boolean(titled(/^SOL /)));
  check('the wrong funding claim gets an urgent NO from live data', Boolean(all.find((f) => /^NO:/.test(f.title) && /funding/i.test(`${f.title} ${f.body.join(' ')}`))), all.map((f) => f.title).join(' | '));
  check('the mic start is announced ("mic on: talk now")', msgs.some((m) => m.t === 'status' && m.text === 'mic on: talk now'));
  check("Rahul's question about your book is answered", Boolean(titled(/^Q: your SOL/)));
  check('your own words become a decision: ▶ TRIM 50% SOL?', Boolean(titled(/^▶ TRIM 50% SOL/)));
  check('one tap: the trim is done', Boolean(titled(/^DONE: SOLD/)));
  check('the ETH long with its stop', Boolean(all.find((f) => /^▶ OPEN LONG ETH/.test(f.title) && /stop/.test(f.body.join(' ')))));
  check('one tap: bought, the stop set', Boolean(all.find((f) => /^DONE: BOUGHT/.test(f.title) && f.body.some((l) => /stop .* set/.test(l)))));
  const recap = titled(/^RECAP/);
  check('the recap names what you owe', Boolean(recap && /deck/i.test(recap.body.join(' '))), recap?.body.join(' / '));
  check('the server logs the audio it got and how much it lifted it', /audio: [\d.]+ s received, peak .* lifted up to x/.test(log.join('')));
  ws.close();
} catch (e) {
  check('voice e2e ran to the end', false, e?.stack ?? e);
} finally {
  if (server?.pid) {
    try {
      process.kill(-server.pid, 'SIGTERM');
    } catch {}
  }
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
