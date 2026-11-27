/**
 * `npm run doctor` - read-only check of every configured integration.
 * Places no orders and sends no messages.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fmtPct, fmtPrice } from '@eyeline/conversation-kit';
import { loadConfig } from './config.js';
import { readDemoLedger } from './anchor-service.js';
import { coinbaseDemoDoctor, coinbaseDoctor } from './integrations/coinbase-wallet.js';
import { checkDeepgramKey } from './integrations/deepgram.js';
import { buildServices } from './services.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const config = loadConfig();
const notes: string[] = [];
const s = await buildServices({ ...config, telegram: { ...config.telegram } }, root, (m) => notes.push(m));
await s.ready;
const ok = (b: boolean) => (b ? ' OK ' : 'MISS');
const line = (b: boolean, label: string, detail: string) => console.log(`[${ok(b)}] ${label.padEnd(18)} ${detail}`);

console.log('EYELINE doctor (read-only: no orders, no messages)\n');
const q = await s.market.getQuote('SOL');
const up = s.market.health().filter((h) => h.up && h.name !== 'snapshot' && h.name !== 'testnet');
line(Boolean(q && !q.synthetic), 'market data', q ? `SOL ${fmtPrice(q.price)} from ${q.source}${q.synthetic ? ' (NOT live)' : ''}; funding ${q.fundingPct !== undefined ? `${fmtPct(q.fundingPct, 4)} from ${q.fundingSource}` : 'n/a'}` : 'no source answered');
line(up.length > 0, 'venues up', s.market.health().map((h) => `${h.name}${h.up ? '' : ' (down)'}`).join(', '));
const check = await s.exchange.selfCheck();
const configured = [config.hyperliquid.agentKey && 'Hyperliquid', config.bybit.key && config.bybit.secret && 'Bybit', config.binance.key && config.binance.secret && 'Binance'].filter(Boolean);
const demoHint = config.forceMock
  ? ' -> EYELINE_MOCK is on'
  : configured.length
    ? ` -> ${configured.join(', ')} failed the self-check: see notes below`
    : ' -> for real testnet orders set HYPERLIQUID_TESTNET_AGENT_KEY (an API wallet), run npm run bybit:login, or set BINANCE_TESTNET_API_KEY/SECRET';
line(!s.exchange.demo && check.ok && !check.todo, 'exchange', `${s.exchange.venue} | ${check.lines.join(' | ')}${s.exchange.demo ? demoHint : check.todo ? ` -> ${check.todo}` : ''}`);
if (s.desk) {
  // EYELINE Desk: public funding data from each venue (read-only), and which legs trade for real.
  await s.desk.board.refresh();
  for (const h of s.desk.board.health()) line(h.up, `desk ${h.label}`, h.up ? `${h.markets} perps${h.fundingOnly ? ` | funding only (${h.source}) - shown, never a leg` : ''}` : `unreachable from this network: ${h.lastError ?? 'no answer'}`);
  const real = s.desk.realLegs();
  line(real.length > 0, 'desk legs', `${real.length ? real.join(' + ') : 'none'} real | every other venue trades on its paper twin${config.deribit.clientId ? '' : ' | for a real Deribit leg: test.deribit.com API key -> DERIBIT_TESTNET_CLIENT_ID/SECRET'}`);
  const exp = s.desk.experiment();
  if (exp) line(true, 'desk experiment', `${exp.tag}: ${s.desk.openPairs().filter((p) => p.tag === exp.tag).length}/${exp.n} pairs open | npm run desk:run -- --status`);
}
const dg = config.stt.deepgramKey ? await checkDeepgramKey(config.stt.deepgramKey) : null; // read-only: no audio sent
if (dg) line(dg.ok, 'speech-to-text', `${s.sttName()} | ${dg.detail}${config.stt.whisper ? ' | local Whisper as fallback' : ''}`);
else line(s.sttName() !== 'none', 'speech-to-text', s.sttName() !== 'none' ? s.sttName() : config.stt.whisper ? 'local Whisper unavailable: npm install --include=optional, or set DEEPGRAM_API_KEY' : 'off: set WHISPER=1 (local, free) or DEEPGRAM_API_KEY');
// read-only: looks at the model cache and the voiceprint files, loads nothing
const voice = s.voice.status();
const prints = s.voice.prints.count();
line(s.voice.enabled && !/runtime missing/.test(voice), 'voice id', `${voice}${s.voice.enabled && prints === 0 ? ' -> teach it your voice: glasses menu > My voice' : ''}`);
if (s.bot) {
  const bot = s.bot;
  const me = await bot.me().catch((e) => ({ error: (e as Error).message }) as { error: string });
  if ('error' in me) line(false, 'telegram bot', `token rejected: ${me.error}`);
  else {
    const hook = await bot.webhookUrl().catch(() => null);
    // A 409 here means something else is long-polling this bot right now (a running server is fine).
    const waiting = !bot.linked && !hook ? await bot.pendingStart().catch((e) => ({ error: (e as Error).message })) : null;
    const state = hook
      ? `webhook set by another app (${new URL(hook).host}): EYELINE polls, so it gets nothing - remove it (deleteWebhook) or use a new bot`
      : bot.linked
        ? 'linked'
        : waiting && 'from' in waiting
          ? `/start from ${waiting.from} is waiting - npm run dev:server links it`
          : waiting && 'error' in waiting && /409|conflict/i.test(waiting.error)
            ? 'another process is polling this bot - stop it, then send /start'
            : `send /start to @${me.username} while npm run dev:server runs`;
    line(bot.linked && !hook, 'telegram bot', `@${me.username} | ${state}`);
  }
} else line(false, 'telegram bot', 'TELEGRAM_BOT_TOKEN not set');
if (s.tgUser) line(s.tgUser.ready, 'telegram account', s.tgUser.ready ? `${s.tgUser.self?.name}${s.tgUser.self?.username ? ` (@${s.tgUser.self.username})` : ''} | watching: ${config.telegram.watch.join(', ') || 'nothing - set TELEGRAM_WATCH'}` : 'session not authorised: npm run telegram:login');
else line(false, 'telegram account', config.telegram.apiId ? 'run npm run telegram:login and set TELEGRAM_SESSION' : 'TELEGRAM_API_ID/HASH not set (my.telegram.org)');
const meeting = await s.agenda.nextMeeting().catch(() => null);
line(Boolean(meeting), 'next meeting', meeting ? `${meeting.title} with ${meeting.with} at ${meeting.start.toLocaleString()}` : 'none within 3 h (data/agenda.json or Google Calendar)');
for (const f of ['notes.json', 'agenda.json', 'unlocks.json']) line(existsSync(join(s.dataDir, f)), `data/${f}`, existsSync(join(s.dataDir, f)) ? 'present' : `optional - see data/${f.replace('.json', '.example.json').replace('unlocks.example', 'unlocks.demo')}`);
line(Boolean(s.google), 'google', s.google ? 'configured' : 'optional');
line(Boolean(s.notion), 'notion', s.notion ? 'configured' : 'optional');
const cb = await coinbaseDoctor(join(config.dataDir ?? join(root, '.data'), 'journal')); // read-only: never creates the wallet
line(cb.ok, 'coinbase wallet', cb.detail);
const cbDemo = await coinbaseDemoDoctor({ usedThisMonth: readDemoLedger(root).count }); // only when the demo wallet exists
if (cbDemo) line(cbDemo.ok, 'coinbase demo wallet', cbDemo.detail);
if (notes.length) console.log(`\nnotes:\n  ${notes.join('\n  ')}`);
await s.tgUser?.stop();
s.nudges.stop();
process.exit(0);
