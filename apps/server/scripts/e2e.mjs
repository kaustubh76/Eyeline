// End-to-end over the real WebSocket protocol.
//   npm run e2e                                   # spawns a server (demo book, live prices)
//   node apps/server/scripts/e2e.mjs --spawn --whisper   # + live speech through local Whisper
//   node apps/server/scripts/e2e.mjs --spawn --deepgram  # + live speech through Deepgram (DEEPGRAM_API_KEY, or the root .env)
//   node apps/server/scripts/e2e.mjs --spawn --fallback  # a rejected Deepgram key: the conversation runs on local Whisper
//   node apps/server/scripts/e2e.mjs --spawn --voice     # teach the server a voice, then tell it from another (local, free)
//   node apps/server/scripts/e2e.mjs ws://host:port/ws CODE   # against a running server
// Each mode pins its speech engine, so a plain run never spends Deepgram or OpenAI credits.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTextWidth } from '@evenrealities/pretext';
import WebSocket from 'ws';

const args = process.argv.slice(2);
const spawnServer = args.includes('--spawn');
const whisper = args.includes('--whisper');
const deepgram = args.includes('--deepgram');
const fallback = args.includes('--fallback');
const voiceMode = args.includes('--voice');
const localModel = whisper || fallback || voiceMode;
const positional = args.filter((a) => !a.startsWith('--'));
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = Number(process.env.E2E_PORT) || 8897;
if (deepgram && !process.env.DEEPGRAM_API_KEY && existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
if (deepgram && !process.env.DEEPGRAM_API_KEY) {
  console.error('--deepgram needs DEEPGRAM_API_KEY (environment or root .env)');
  process.exit(1);
}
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
const dataDir = mkdtempSync(join(tmpdir(), 'eyeline-e2e-'));
try {
  if (spawnServer) {
    server = spawn('npx', ['tsx', 'apps/server/src/main.ts'], {
      cwd: root,
      env: {
        ...process.env,
        EYELINE_MOCK: '1',
        PAIR_CODE: code,
        PORT: String(port),
        // pin the speech engine for this mode (no fallback: a Deepgram run must prove Deepgram)
        WHISPER: localModel ? '1' : '0',
        // --fallback: a well-formed key Deepgram refuses at the handshake (401, nothing is billed)
        DEEPGRAM_API_KEY: deepgram ? process.env.DEEPGRAM_API_KEY : fallback ? '0'.repeat(40) : '',
        OPENAI_API_KEY: '',
        DATA_DIR: dataDir,
        VOICE_ID: voiceMode ? '1' : '0',
        TELEGRAM_BOT_TOKEN: '',
        TELEGRAM_SESSION: '',
        // the demo book only (EYELINE_MOCK above): no venue key reaches the test server
        HYPERLIQUID_API_WALLET_PRIVATE_KEY: '',
        COINBASE_TRADING: '',
        HYPERLIQUID_MAINNET_ACCOUNT: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let ready = false;
    server.stdout.on('data', (d) => {
      if (String(d).includes('ready |')) ready = true;
      if (process.env.E2E_VERBOSE) process.stdout.write(`  [server] ${d}`);
    });
    if (!(await until(() => ready, localModel ? 180_000 : 30_000))) throw new Error('server did not start');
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
    // The trim, then the unlock claim (F9), are seen live; then the socket drops during the ETH order.
    await until(() => c.frames().some((f) => f.title.startsWith('NO: next unlock')), 60_000);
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
    const funding = all.find((f) => /funding/.test(f.title)); // "NO: funding is ...", or "??: no live funding data" offline
    check('funding claim checked (NO from live data, or ?? when offline)', Boolean(funding) && (funding.title.startsWith('NO:') ? /source: (Binance|Bybit|Hyperliquid)/.test(funding.body.join(' ')) : funding.title.startsWith('??')));
    check('question about your book answered', titles.some((t) => t.startsWith('Q: your SOL')));
    check('trim offered as a framed decision', all.some((f) => f.decision && f.title.startsWith('▶ TRIM 50% SOL')));
    check('trim executed', titles.some((t) => t.startsWith('DONE: SOLD')));
    check('ETH long executed with its stop', all.some((f) => f.title.startsWith('DONE: BOUGHT') && f.body.some((l) => /^stop [\d,.]+ set$/.test(l))));
    check('recap on the lens', titles.some((t) => t.startsWith('RECAP')));
    check('the replay opens on the meeting brief (F1)', all.some((f) => /^NEXT: Rahul in \d+m/.test(f.title) && f.body.some((l) => l.startsWith('book:'))));
    check('unlock claim contradicted by your unlock list (F9)', titles.some((t) => t.startsWith('NO: next unlock')));
    const decisions = all.filter((f) => f.decision && /^▶ (TRIM|OPEN)/.test(f.title));
    const unruled = decisions.filter((f) => !f.body.includes('within rules'));
    check(
      'every decision seen carries the rule check, the TRIM included: "within rules" (SAFE-04)',
      decisions.some((f) => f.title.startsWith('▶ TRIM')) && unruled.length === 0,
      `${decisions.length} decisions; ${unruled.map((f) => `${f.title} :: ${f.body.join(' | ')}`).join(' / ')}`,
    );
    const bad = all.flatMap((f) => [f.title, ...f.body, f.hint]).filter((l) => l && !fitsLens(l));
    check('every line fits 530 px of the G2 font, verified glyphs only', bad.length === 0, bad.slice(0, 3).join(' / '));
    c.ws.close();
  }

  // 3b. the cancel window over the wire (SAFE-05): you tap the trim, then double-tap while it is SENDING
  {
    const c = await client({ deviceId: 'e2e-device', token });
    await until(() => c.msgs.some((m) => m.t === 'paired'), 3000);
    send(c, { t: 'demo', speed: 10 }); // the wearer taps, not the script
    const shown = new Map();
    const seen = (re) => c.frames().find((f) => re.test(f.title));
    const tapOn = (f) => send(c, { t: 'input', gesture: 'click', source: 'ring', cardId: f.id, rev: f.rev, shownForMs: 1500 });
    await until(() => seen(/^NEXT: Rahul/), 15_000);
    tapOn(seen(/^NEXT: Rahul/)); // "tap: start"
    await until(() => seen(/^▶ TRIM 50% SOL/), 60_000);
    const trim = seen(/^▶ TRIM 50% SOL/);
    shown.set('trim', trim);
    await wait(600);
    tapOn(trim);
    await until(() => seen(/^SENDING TRIM/), 5000);
    send(c, { t: 'input', gesture: 'double_click', source: 'ring' });
    await until(() => seen(/^CANCELLED$/) || seen(/^DONE: SOLD/), 5000);
    check('a double tap inside the cancel window sends nothing (SAFE-05, over the socket)', Boolean(seen(/^CANCELLED$/)) && !seen(/^DONE: SOLD/));
    send(c, { t: 'stop' });
    await until(() => c.frames().some((f) => f.title.startsWith('RECAP')), 30_000);
    c.ws.close();
  }

  // 4. live speech through local Whisper or Deepgram (real audio, 100 ms frames)
  if (localModel || deepgram) {
    const engine = deepgram ? 'Deepgram' : fallback ? 'local Whisper (Deepgram fallback)' : 'local Whisper';
    if (!existsSync('/usr/bin/say')) check('live speech (needs macOS say)', false, 'skipped');
    else {
      const dir = mkdtempSync(join(tmpdir(), 'eyeline-say-'));
      const lines = [
        'Wait, are you still long Solana?',
        "I'll trim half my SOL into this bounce.",
        // Deepgram: a natural pause mid-command must not split it into two utterances (endpointing)
        ...(deepgram ? ["I'll trim [[slnc 600]] half my SOL into this bounce."] : []),
      ];
      const toPcm = (l, i) => {
        const f = join(dir, `${i}.wav`);
        execFileSync('say', ['-o', f, '--data-format=LEI16@16000', l]);
        const b = readFileSync(f);
        const at = b.indexOf('data');
        return b.subarray(at + 8);
      };
      const pcms = lines.map(toPcm);
      const c = await client({ deviceId: 'e2e-live', code });
      await until(() => c.msgs.some((m) => m.t === 'paired'), 3000);
      send(c, { t: 'start' });
      await until(() => c.msgs.some((m) => m.t === 'state' && m.session === 'live'), fallback ? 120_000 : 20_000); // the fallback loads Whisper on demand
      const silence = Buffer.alloc(3200);
      const stream = async (pcm, trailingMs = 1200) => {
        for (let o = 0; o < pcm.length; o += 3200) {
          c.ws.send(Buffer.concat([Buffer.from([0]), pcm.subarray(o, o + 3200)]));
          await wait(100);
        }
        for (let i = 0; i < trailingMs / 100; i++) {
          c.ws.send(Buffer.concat([Buffer.from([0]), silence]));
          await wait(100);
        }
      };
      const finals = () => c.msgs.filter((m) => m.t === 'transcript' && m.final).map((m) => m.text);
      for (const pcm of pcms) await stream(pcm);
      await until(() => finals().length >= lines.length, 20_000);
      if (deepgram) await wait(1500); // give a split utterance time to show up as an extra final
      const heard = finals();
      console.log(`   heard: ${heard.join(' | ')}`);
      check(`${engine} transcribes live audio`, heard.some((t) => /long solana/i.test(t)));
      if (deepgram) check('a pause mid-command stays one utterance (endpointing)', heard.length === lines.length, `${heard.length} finals for ${lines.length} phrases`);
      if (fallback) {
        const stt = c.msgs.filter((m) => m.t === 'state' && m.stt).at(-1)?.stt ?? '';
        check('a rejected Deepgram key falls back to local Whisper, and says why', /local Whisper \(Deepgram unavailable: Deepgram rejected the API key \(401\)\)/.test(stt), stt);
      }
      await until(() => c.frames().some((f) => f.title.startsWith('▶ TRIM')), 15_000);
      check('unknown speaker: the question is answered, your trim is offered', c.frames().some((f) => f.title.startsWith('Q: your SOL')) && c.frames().some((f) => f.title.startsWith('▶ TRIM 50% SOL')));
      if (deepgram) {
        // Stop the moment the last word is out: Deepgram's final result arrives after CloseStream.
        await stream(toPcm("I'll send you the deck by Thursday.", 99), 0);
        send(c, { t: 'stop' });
      } else send(c, { t: 'stop' });
      await until(() => c.frames().some((f) => f.title.startsWith('RECAP')), 20_000);
      if (deepgram) check('stopping right after speech keeps the last sentence', finals().some((t) => /deck by thursday/i.test(t)), finals().slice(-2).join(' | '));
      c.ws.close();
    }
  }

  // 5. voice separation: teach the server Daniel's voice, then tell him from Karen (local Whisper + local speaker model)
  if (voiceMode) {
    if (!existsSync('/usr/bin/say')) check('voice separation (needs macOS say)', false, 'skipped');
    else {
      const dir = mkdtempSync(join(tmpdir(), 'eyeline-voice-'));
      let n = 0;
      const tts = (voice, text) => {
        const f = join(dir, `${n++}.wav`);
        execFileSync('say', ['-v', voice, '-o', f, '--data-format=LEI16@16000', text]);
        const b = readFileSync(f);
        return b.subarray(b.indexOf('data') + 8);
      };
      // Two voices Whisper transcribes reliably: this checks the plumbing end to end;
      // harder pairs (same accent and gender, far away) are measured by npm run voice:eval.
      const WEARER = 'Daniel';
      const OTHER = 'Samantha';
      const TEACH = [
        "I'll trim half my SOL into this bounce, and keep the rest running.",
        "I'm going long ETH here, with a stop just under sixteen hundred.",
        'Are you still long Solana, or did you sell after the unlock?',
      ];
      const c = await client({ deviceId: 'e2e-voice', code });
      await until(() => c.msgs.some((m) => m.t === 'paired'), 3000);
      const last = () => c.frames().at(-1);
      const tapCard = () => {
        const f = last();
        send(c, { t: 'input', gesture: 'click', cardId: f.id, rev: f.rev, shownForMs: 1500 });
      };
      const silence = Buffer.alloc(3200);
      const stream = async (pcm, leadMs = 600, trailingMs = 1500) => {
        for (let i = 0; i < leadMs / 100; i++) (c.ws.send(Buffer.concat([Buffer.from([0]), silence])), await wait(100));
        for (let o = 0; o < pcm.length; o += 3200) (c.ws.send(Buffer.concat([Buffer.from([0]), pcm.subarray(o, o + 3200)])), await wait(100));
        for (let i = 0; i < trailingMs / 100; i++) (c.ws.send(Buffer.concat([Buffer.from([0]), silence])), await wait(100));
      };

      send(c, { t: 'menu', item: 'voice' });
      await until(() => last()?.title === '▶ YOUR VOICE: not set', 10_000);
      check('My voice asks first: the tap on "teach" is the consent', last()?.title === '▶ YOUR VOICE: not set' && last()?.hint === 'tap teach | 2x close');
      await wait(600);
      tapCard();
      // the speaker model loads on first use; the card and the mic state arrive as separate messages
      const teaching = () => last()?.title === 'VOICE 1/3: read aloud' && c.msgs.some((m) => m.t === 'state' && m.mic === 'enroll');
      await until(teaching, 90_000);
      check('teaching starts with line 1 of 3 and the mic on', teaching());
      // read each line; when the lens asks for it again (a check failed), read the same line again, like a person would
      for (const [i, text] of TEACH.entries()) {
        const next = i < 2 ? `VOICE ${i + 2}/3: read aloud` : 'VOICE SAVED';
        const audio = tts(WEARER, text);
        for (let attempt = 0; attempt < 3; attempt++) {
          const seen = c.frames().length;
          await stream(audio);
          await until(() => last()?.title === next || c.frames().slice(seen).some((f) => /AGAIN|NOT SAVED/.test(f.title ?? '')), 30_000);
          const again = c.frames().slice(seen).find((f) => /AGAIN/.test(f.title ?? ''));
          if (last()?.title === next || /NOT SAVED/.test(last()?.title ?? '') || !again) break;
          console.log(`   lens asked again: ${again.title} / ${again.body.join(' / ')}`);
        }
      }
      const saved = last();
      check('three lines read aloud: VOICE SAVED', saved?.title === 'VOICE SAVED', `${saved?.title} / ${saved?.body?.join(' / ')}`);
      const file = join(dataDir, 'voice', 'e2e-voice.json');
      const rec = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
      check('the voiceprint is numbers only, readable by you only (0600)', Boolean(rec) && (statSync(file).mode & 0o777) === 0o600 && rec.lines.length === 3 && rec.centroid.length === rec.dim && !('audio' in rec));
      if (saved?.body) console.log(`   lens: ${saved.title} / ${saved.body.join(' / ')}`);

      send(c, { t: 'start' });
      await until(() => c.msgs.some((m) => m.t === 'state' && m.session === 'live'), 20_000);
      check('the conversation knows your voice', c.frames().some((f) => f?.title === 'LISTENING' && f.body.includes('knows your voice')));
      const finals = () => c.msgs.filter((m) => m.t === 'transcript' && m.final);
      await stream(tts(OTHER, 'Wait, are you still long Solana?'));
      await until(() => c.frames().some((f) => f?.title === 'Q: your SOL?'), 40_000);
      check("the other voice's question about your book is answered", c.frames().some((f) => f?.title === 'Q: your SOL?'));
      const before = c.frames().length;
      await stream(tts(OTHER, "Honestly, I'll trim half my SOL into this bounce."));
      await until(() => c.frames().slice(before).some((f) => /^[A-Z]+: TRIM 50% SOL$/.test(f?.title ?? '')), 40_000);
      const afterOther = c.frames().slice(before);
      check("the other voice's \"I'll trim half my SOL\" is their trade: no TRIM card for you", !afterOther.some((f) => f?.title?.startsWith('▶ TRIM')) && afterOther.some((f) => /^[A-Z]+: TRIM 50% SOL$/.test(f?.title ?? '')));
      await stream(tts(WEARER, "I'll trim half my SOL into this bounce."));
      await until(() => c.frames().some((f) => f?.title === '▶ TRIM 50% SOL?'), 40_000);
      const trim = c.frames().find((f) => f?.title === '▶ TRIM 50% SOL?');
      check('your "I\'ll trim half my SOL" is a decision, confirmed by your voice', Boolean(trim) && trim.body.includes('reduce-only | your voice'));
      const labels = finals().map((m) => `${m.label}: ${m.text}`);
      console.log(`   heard: ${labels.join(' | ')}`);
      check('the phone transcript says who spoke, by voice', finals().length >= 3 && finals().slice(0, 2).every((m) => m.label === 'Them') && finals().at(-1).label === 'You');
      send(c, { t: 'stop' });
      await until(() => c.frames().some((f) => f?.title?.startsWith('RECAP')), 20_000);

      send(c, { t: 'menu', item: 'voice' });
      await until(() => /^YOUR VOICE: set/.test(last()?.title ?? ''), 10_000);
      send(c, { t: 'input', gesture: 'down' });
      await wait(300);
      send(c, { t: 'input', gesture: 'down' });
      await until(() => last()?.title === 'DELETE YOUR VOICE?', 5000);
      await wait(600);
      tapCard();
      await until(() => last()?.title === 'VOICE DELETED', 5000);
      check('delete on the lens removes the voiceprint file', last()?.title === 'VOICE DELETED' && !existsSync(file));
      c.ws.close();
    }
  }

  // 6. brute force: five wrong codes lock the address out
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
