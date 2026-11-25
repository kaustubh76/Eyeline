/**
 * `npm run doctor` - read-only check of every configured integration.
 * Places no orders and sends no messages.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fmtPct, fmtPrice } from '@eyeline/conversation-kit';
import { loadConfig } from './config.js';
import { buildServices } from './services.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const config = loadConfig();
const notes: string[] = [];
const s = await buildServices({ ...config, telegram: { ...config.telegram } }, root, (m) => notes.push(m));
s.bot?.stop();
await s.ready;
const ok = (b: boolean) => (b ? ' OK ' : 'MISS');
const line = (b: boolean, label: string, detail: string) => console.log(`[${ok(b)}] ${label.padEnd(18)} ${detail}`);

console.log('EYELINE doctor (read-only: no orders, no messages)\n');
const q = await s.market.getQuote('SOL');
const up = s.market.health().filter((h) => h.up && h.name !== 'snapshot' && h.name !== 'testnet');
line(Boolean(q && !q.synthetic), 'market data', q ? `SOL ${fmtPrice(q.price)} from ${q.source}${q.synthetic ? ' (NOT live)' : ''}; funding ${q.fundingPct !== undefined ? `${fmtPct(q.fundingPct, 4)} from ${q.fundingSource}` : 'n/a'}` : 'no source answered');
line(up.length > 0, 'venues up', s.market.health().map((h) => `${h.name}${h.up ? '' : ' (down)'}`).join(', '));
const check = await s.exchange.selfCheck();
line(!s.exchange.demo && check.ok, 'exchange', `${s.exchange.venue} | ${check.lines.join(' | ')}${s.exchange.demo ? ' -> npm run bybit:login (Bybit testnet AI sub-account) or set BINANCE_TESTNET_API_KEY/SECRET for real testnet orders' : ''}`);
line(s.sttName() !== 'none', 'speech-to-text', s.sttName() !== 'none' ? s.sttName() : config.stt.whisper ? 'local Whisper unavailable: npm install --include=optional, or set DEEPGRAM_API_KEY' : 'off: set WHISPER=1 (local, free) or DEEPGRAM_API_KEY');
if (s.bot) {
  const me = await s.bot.me().catch((e) => ({ error: (e as Error).message }) as { error: string });
  const good = !('error' in me);
  line(good && s.bot.linked, 'telegram bot', good ? `@${(me as { username?: string }).username}${s.bot.linked ? ' | linked' : ' | send /start to it once'}` : `token rejected: ${(me as { error: string }).error}`);
} else line(false, 'telegram bot', 'TELEGRAM_BOT_TOKEN not set');
if (s.tgUser) line(s.tgUser.ready, 'telegram account', s.tgUser.ready ? `${s.tgUser.self?.name}${s.tgUser.self?.username ? ` (@${s.tgUser.self.username})` : ''} | watching: ${config.telegram.watch.join(', ') || 'nothing - set TELEGRAM_WATCH'}` : 'session not authorised: npm run telegram:login');
else line(false, 'telegram account', config.telegram.apiId ? 'run npm run telegram:login and set TELEGRAM_SESSION' : 'TELEGRAM_API_ID/HASH not set (my.telegram.org)');
const meeting = await s.agenda.nextMeeting().catch(() => null);
line(Boolean(meeting), 'next meeting', meeting ? `${meeting.title} with ${meeting.with} at ${meeting.start.toLocaleString()}` : 'none within 3 h (data/agenda.json or Google Calendar)');
for (const f of ['notes.json', 'agenda.json', 'unlocks.json']) line(existsSync(join(s.dataDir, f)), `data/${f}`, existsSync(join(s.dataDir, f)) ? 'present' : `optional - see data/${f.replace('.json', '.example.json').replace('unlocks.example', 'unlocks.demo')}`);
line(Boolean(s.google), 'google', s.google ? 'configured' : 'optional');
line(Boolean(s.notion), 'notion', s.notion ? 'configured' : 'optional');
if (notes.length) console.log(`\nnotes:\n  ${notes.join('\n  ')}`);
await s.tgUser?.stop();
s.nudges.stop();
process.exit(0);
