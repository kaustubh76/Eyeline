/**
 * `npm run demo` - replays the café conversation in the terminal and prints
 * exactly what the lens shows, card by card, then the recap. No keys needed:
 * prices are live (or a labelled snapshot offline); the book is the demo book.
 *
 * A replay never touches your real data: it runs on a throwaway data folder
 * unless DATA_DIR is set (the journal in .data is hash-chained and pinned on
 * Base Sepolia), pins nothing unless JOURNAL_ANCHOR is set, and delivers the
 * recap nowhere (Telegram, Notion, Gmail, Calendar) unless `-- --deliver`.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LensFrame, ToGlasses } from '@eyeline/conversation-kit';
import { loadConfig } from './config.js';
import { loadDemo, runDemo } from './demo.js';
import { recapPlainText } from './recap.js';
import { buildServices } from './services.js';
import { Wearer } from './wearer.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const base = loadConfig();
const live = process.env['DEMO_LIVE_EXCHANGE'] === '1';
const deliver = process.argv.slice(2).includes('--deliver');
process.env['JOURNAL_ANCHOR'] ??= 'off';
const dataDir = process.env['DATA_DIR'] ? base.dataDir : mkdtempSync(join(tmpdir(), 'eyeline-demo-'));
const services = await buildServices(
  {
    ...base,
    dataDir,
    forceMock: !live,
    followupDelayMs: 2_147_000_000,
    stt: { ...base.stt, whisper: false },
    telegram: deliver ? { ...base.telegram, session: undefined } : { ...base.telegram, botToken: undefined, session: undefined },
    ...(deliver
      ? {}
      : {
          notion: { token: undefined, recapDatabaseId: undefined, notesDatabaseId: undefined },
          google: { clientId: undefined, clientSecret: undefined, refreshToken: undefined },
        }),
  },
  root,
  () => {},
);
await services.ready;
console.log(`data: ${process.env['DATA_DIR'] ? dataDir : `throwaway (${dataDir})`} | recap delivery: ${deliver ? 'on' : 'off (-- --deliver to send it)'}`);

const W = 64;
const box = (label: string, f: LensFrame) => {
  const lines = [f.title, ...f.body, ...(f.hint ? [`  ${f.hint}`] : [])];
  const top = `+-- ${label} ${'-'.repeat(Math.max(0, W - label.length - 4))}+`;
  const frame = f.decision ? '#' : '|';
  return [top, ...lines.map((l) => `${frame} ${l.padEnd(W - 1)}${frame}`), `+${'-'.repeat(W)}+`].join('\n');
};

let clockLabel = '00:00';
let lastFrame = '';
const send = (m: ToGlasses) => {
  if (m.t === 'frame' && m.frame) {
    const key = `${m.frame.id}:${m.frame.rev}`;
    if (key === lastFrame) return;
    lastFrame = key;
    console.log(`\n${box(`LENS ${clockLabel} | ${m.frame.tone}`, m.frame)}`);
  } else if (m.t === 'transcript' && m.final) console.log(`  ${m.speaker === 'self' ? 'YOU ' : m.speaker === 'other' ? 'THEM' : ' ?  '} ${m.text}`);
  else if (m.t === 'state' && m.note) console.log(`  [${m.note}]`);
};

const script = loadDemo(join(services.dataDir, 'demo-script.json'));
console.log(`EYELINE demo: ${script.title}`);
console.log(`market: ${services.market.health().filter((h) => h.up).map((h) => h.name).join(' > ')} | book: ${live ? services.exchange.venue : services.demoExchange.venue}\n`);

const w = new Wearer('cli-demo', services);
w.attach(send);
await new Promise((r) => setTimeout(r, 300));

const recap = await runDemo(w, script, services.market, {
  autotap: true,
  liveExchange: live,
  onStep: (s) => {
    const sec = Math.floor(s.at / 1000);
    clockLabel = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
    if (s.gesture) console.log(`  >> ${s.note ?? s.gesture}`);
  },
});
await new Promise((r) => setTimeout(r, 300));

if (recap) {
  console.log('\n================ RECAP (saved, and sent to Telegram / Notion / Gmail when configured) ================\n');
  console.log(recapPlainText(recap));
}
w.dispose();
services.bot?.stop();
services.nudges.stop();
process.exit(0);
