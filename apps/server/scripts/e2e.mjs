// End-to-end smoke test: run against a live server (see README "Verify").
// node scripts/e2e.mjs ws://localhost:8899/ws 123456
import WebSocket from 'ws';

const [url = 'ws://localhost:8899/ws', code = '123456'] = process.argv.slice(2);
const results = [];
const check = (name, ok) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
};

function open(c) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const msgs = [];
    ws.on('message', (d, bin) => !bin && msgs.push(JSON.parse(String(d))));
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'hello', code: c }));
      resolve({ ws, msgs });
    });
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. wrong code is rejected
{
  const { ws } = await open('000000');
  const closed = await new Promise((r) => ws.on('close', (c) => r(c)));
  check('wrong pairing code is rejected (4003)', closed === 4003);
}

// 2. pairing + brief + demo replay over the wire
{
  const { ws, msgs } = await open(code);
  await wait(800);
  check('pairs with the right code', msgs.some((m) => m.t === 'paired'));
  check('shows the brief on connect', msgs.some((m) => m.t === 'card' && /book:/.test(m.text)));
  ws.send(JSON.stringify({ t: 'demo', speed: 10 }));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !msgs.some((m) => m.t === 'card' && m.text.startsWith('RECAP'))) await wait(250);
  const cards = msgs.filter((m) => m.t === 'card').map((m) => m.text.split('\n')[0]);
  console.log('   lens titles:', cards.join(' | '));
  check('context card with your position', cards.some((t) => t.startsWith('SOL 241')));
  check('funding claim contradicted', msgs.some((m) => m.t === 'card' && m.text.includes('NO: funding')));
  check('question about your book answered', cards.some((t) => t.startsWith('Q: your SOL')));
  check('trim executed', cards.some((t) => t.startsWith('DONE: SELL')));
  check('ETH call opened', cards.some((t) => t.startsWith('DONE: BUY')));
  check('recap shown on the lens', cards.some((t) => t.startsWith('RECAP')));
  for (const m of msgs.filter((m) => m.t === 'card')) {
    const lines = m.text.split('\n');
    if (lines.length > 5 || lines.some((l) => l.length > 32 || /[^\x20-\x7E]/.test(l))) {
      check(`card fits the lens: ${lines[0]}`, false);
    }
  }
  check('every card <= 5 lines, <= 32 cols, ASCII only', !results.some((r) => r.name.startsWith('card fits') && !r.ok));
  ws.close();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
