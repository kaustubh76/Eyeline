// End-to-end over the real WebSocket protocol.
//   npm run e2e                                   # spawns a server (demo book, live prices)
//   node apps/server/scripts/e2e.mjs --spawn --whisper   # + live speech through local Whisper
//   node apps/server/scripts/e2e.mjs ws://host:port/ws CODE   # against a running server
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTextWidth } from '@evenrealities/pretext';
import WebSocket from 'ws';

const args = process.argv.slice(2);
const spawnServer = args.includes('--spawn');
const whisper = args.includes('--whisper');
const positional = args.filter((a) => !a.startsWith('--'));
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = 8897;
const url = positional[0] ?? `ws://localhost:${port}/ws`;
const code = positional[1] ?? '123456';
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

function client(hello) {
  return new Promise((resolveOpen) => {
    const ws = new WebSocket(url);
    const msgs = [];
    const c = { ws, msgs, closed: null, frames: () => msgs.filter((m) => m.t === 'frame' && m.frame).map((m) => m.frame) };
    ws.on('message', (d, bin) => !bin && msgs.push(JSON.parse(String(d))));
    ws.on('close', (code) => (c.closed = code));
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'hello', ...hello }));
      resolveOpen(c);
    });
  });
}
const send = (c, m) => c.ws.send(JSON.stringify(m));

let server = null;
try {
  if (spawnServer) {
    server = spawn('npx', ['tsx', 'apps/server/src/main.ts'], {
      cwd: root,
      env: { ...process.env, EYELINE_MOCK: '1', PAIR_CODE: code, PORT: String(port), WHISPER: whisper ? '1' : '0', DATA_DIR: mkdtempSync(join(tmpdir(), 'eyeline-e2e-')), TELEGRAM_BOT_TOKEN: '', TELEGRAM_SESSION: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let ready = false;
    server.stdout.on('data', (d) => {
      if (String(d).includes('ready |')) ready = true;
      if (process.env.E2E_VERBOSE) process.stdout.write(`  [server] ${d}`);
    });
    if (!(await until(() => ready, whisper ? 180_000 : 30_000))) throw new Error('server did not start');
  }

  // 1. wrong code
  {
    const c = await client({ deviceId: 'e2e-wrong', code: '000000' });
    await until(() => c.closed !== null, 3000);
    check('wrong pairing code is rejected (4003)', c.closed === 4003);
  }

  // 2. pairing, token, brief
  let token;
  {
    const c = await client({ deviceId: 'e2e-device', code });
    await until(() => c.msgs.some((m) => m.t === 'paired'), 3000);
    token = c.msgs.find((m) => m.t === 'paired')?.token;
    check('pairs with the code and receives a device token', Boolean(token));
    await until(() => c.frames().length > 0, 5000);
    check('shows the brief on connect', c.frames().some((f) => /book:/.test(f.body.join(' '))));
    check('status line is never empty', c.msgs.filter((m) => m.t === 'status').every((m) => m.text.trim().length > 0));
    c.ws.close();
  }

  // 3. café demo over the wire, with a socket drop in the middle
  {
    let c = await client({ deviceId: 'e2e-device', token });
    await until(() => c.msgs.some((m) => m.t === 'paired'), 3000);
    check('re-pairs with the token alone (no code)', c.msgs.some((m) => m.t === 'paired'));
    send(c, { t: 'demo', speed: 10, autotap: true });
    const all = [];
    await until(() => c.frames().some((f) => f.title.startsWith('DONE: SOLD')), 60_000);
    all.push(...c.frames());
    c.ws.terminate(); // Wi-Fi blip mid-conversation
    await wait(600);
    c = await client({ deviceId: 'e2e-device', token });
    await until(() => c.msgs.some((m) => m.t === 'state'), 3000);
    check('reconnect resumes the live conversation', c.msgs.some((m) => m.t === 'state' && m.session === 'live'));
    await until(() => c.frames().some((f) => f.title.startsWith('RECAP')), 90_000);
    all.push(...c.frames());
    const titles = all.map((f) => f.title);
    console.log(`   lens: ${[...new Set(titles)].join(' | ')}`);
    check('context card with your position', all.some((f) => /^SOL [\d.]+/.test(f.title) && f.body.some((l) => l.startsWith('you LONG'))));
    const funding = all.find((f) => /funding is/.test(f.title));
    check('funding claim checked (NO from live data, or ?? when offline)', Boolean(funding) && (funding.title.startsWith('NO:') ? /source: (Binance|Bybit|Hyperliquid)/.test(funding.body.join(' ')) : funding.title.startsWith('??')));
    check('question about your book answered', titles.some((t) => t.startsWith('Q: your SOL')));
    check('trim offered as a framed decision', all.some((f) => f.decision && f.title.startsWith('▶ TRIM 50% SOL')));
    check('trim executed', titles.some((t) => t.startsWith('DONE: SOLD')));
    check('ETH long executed with its stop', all.some((f) => f.title.startsWith('DONE: BOUGHT') && f.body.some((l) => /^stop [\d,.]+ set$/.test(l))));
    check('recap on the lens', titles.some((t) => t.startsWith('RECAP')));
    const bad = all.flatMap((f) => [f.title, ...f.body, f.hint]).filter((l) => l && !fitsLens(l));
    check('every line fits 530 px of the G2 font, verified glyphs only', bad.length === 0, bad.slice(0, 3).join(' / '));
    c.ws.close();
  }

  // 4. live speech through local Whisper (real audio, 100 ms frames)
  if (whisper) {
    if (!existsSync('/usr/bin/say')) check('live speech (needs macOS say)', false, 'skipped');
    else {
      const dir = mkdtempSync(join(tmpdir(), 'eyeline-say-'));
      const lines = ['Wait, are you still long Solana?', "I'll trim half my SOL into this bounce."];
      const pcms = lines.map((l, i) => {
        const f = join(dir, `${i}.wav`);
        execFileSync('say', ['-o', f, '--data-format=LEI16@16000', l]);
        const b = readFileSync(f);
        const at = b.indexOf('data');
        return b.subarray(at + 8);
      });
      const c = await client({ deviceId: 'e2e-live', code });
      await until(() => c.msgs.some((m) => m.t === 'paired'), 3000);
      send(c, { t: 'start' });
      await until(() => c.msgs.some((m) => m.t === 'state' && m.session === 'live'), 20_000);
      const silence = Buffer.alloc(3200);
      const stream = async (pcm) => {
        for (let o = 0; o < pcm.length; o += 3200) {
          c.ws.send(Buffer.concat([Buffer.from([0]), pcm.subarray(o, o + 3200)]));
          await wait(100);
        }
        for (let i = 0; i < 12; i++) {
          c.ws.send(Buffer.concat([Buffer.from([0]), silence]));
          await wait(100);
        }
      };
      for (const pcm of pcms) await stream(pcm);
      await until(() => c.msgs.filter((m) => m.t === 'transcript' && m.final).length >= 2, 20_000);
      const heard = c.msgs.filter((m) => m.t === 'transcript' && m.final).map((m) => m.text);
      console.log(`   heard: ${heard.join(' | ')}`);
      check('local Whisper transcribes live audio', heard.some((t) => /long solana/i.test(t)));
      await until(() => c.frames().some((f) => f.title.startsWith('▶ TRIM')), 15_000);
      check('unknown speaker: the question is answered, your trim is offered', c.frames().some((f) => f.title.startsWith('Q: your SOL')) && c.frames().some((f) => f.title.startsWith('▶ TRIM 50% SOL')));
      send(c, { t: 'stop' });
      await until(() => c.frames().some((f) => f.title.startsWith('RECAP')), 20_000);
      c.ws.close();
    }
  }

  // 5. brute force: five wrong codes lock the address out
  {
    for (let i = 0; i < 4; i++) {
      const c = await client({ deviceId: 'e2e-brute', code: String(100000 + i) });
      await until(() => c.closed !== null, 3000);
    }
    const last = await client({ deviceId: 'e2e-brute', code: '999999' });
    await until(() => last.closed !== null, 3000);
    const after = await client({ deviceId: 'e2e-brute', code });
    await until(() => after.closed !== null, 3000);
    check('five wrong codes lock the address out, even for the right code (4029)', after.closed === 4029);
  }
} catch (e) {
  check(`run completed (${e.message})`, false);
} finally {
  if (server) {
    try {
      process.kill(-server.pid, 'SIGTERM');
    } catch {
      server.kill('SIGTERM');
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
