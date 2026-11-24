/**
 * `npm run demo` — replays the café conversation in the terminal and prints
 * exactly what the lens shows, card by card, then the recap. Needs no keys.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { loadDemo, runDemo } from './demo.js';
import { FactChecker, loadUnlocks } from './facts.js';
import { recapPlainText } from './recap.js';
import { buildServices } from './services.js';
import { Wearer, type ToGlasses } from './session.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dataDir = join(root, 'data');

const live = process.env.DEMO_LIVE_EXCHANGE === '1';
const services = buildServices({ ...config, forceMock: !live, followupDelayMs: 2_147_000_000 }, dataDir, () => {});
services.facts = new FactChecker(services.exchange, loadUnlocks(join(dataDir, 'unlocks.demo.json')), () => new Date(), live ? 'binance' : 'mock');

const W = 34;
const box = (label: string, text: string) => {
  const lines = text.split('\n');
  const top = `+-- ${label} ${'-'.repeat(Math.max(0, W - label.length - 4))}+`;
  return [top, ...lines.map((l) => `| ${l.padEnd(W - 1)}|`), `+${'-'.repeat(W)}+`].join('\n');
};

let clockLabel = '00:00';
const send = (m: ToGlasses) => {
  if (m.t === 'card') console.log(`\n${box(`LENS ${clockLabel}`, m.text)}`);
  else if (m.t === 'transcript' && m.final) console.log(`  ${m.speaker === 'self' ? 'YOU ' : 'THEM'} ${m.text}`);
  else if (m.t === 'state' && m.note) console.log(`  [${m.note}]`);
};

const wearer = new Wearer(services, send);
const script = loadDemo(join(dataDir, 'demo-script.json'));
console.log(`EYELINE demo: ${script.title}\nexchange: ${services.exchange.venue}\n`);

const recap = await runDemo(wearer, script, {
  onStep: (s) => {
    const sec = Math.floor(s.at / 1000);
    clockLabel = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
    if (s.gesture) console.log(`  >> ${s.note ?? s.gesture}`);
  },
});

if (recap) {
  console.log('\n================ RECAP (Telegram / Notion / Gmail draft) ================\n');
  console.log(recapPlainText(recap));
}
services.telegram?.stop();
process.exit(0);
