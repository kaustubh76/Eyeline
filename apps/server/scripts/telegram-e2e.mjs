// EYELINE's Telegram bot end to end, simulated: a Bot API double on 127.0.0.1 and the real server.
//   node apps/server/scripts/telegram-e2e.mjs        (npm run e2e:telegram; E2E_VERBOSE=1 prints the server log)
// Plays the linked chat: /start, /help, /note for a coin and a person, /notes, /brief, /book, then a café replay
// on the glasses socket (the notes on the lens, the recap in Telegram with its two buttons), /recap, /last,
// "✅ Follow-ups done" and "🔕 Skip 24h check" and what each does to the 24 h message, the Desk's /desk /carry
// /journal /proof /pilot, /mute, another chat (the owner lock), an unknown command, clearing a note and /forget.
// Every reply must be valid Telegram HTML. No key, account or network to Telegram: nothing reaches api.telegram.org.
// The server runs on a throwaway data folder with EYELINE_MOCK=1, JOURNAL_ANCHOR=off and COINBASE_TRADING off.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = Number(process.env.E2E_PORT) || 8896;
const code = '123456';
const TOKEN = '1234567:E2E-FAKE-TOKEN';
const ME = 1001; // the wearer's own chat
const OTHER = 2002; // anybody else who finds the bot
const NUDGE_MS = 12_000; // the "24 h" check, shortened

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? `  (${String(detail).slice(0, 400)})` : ''}`);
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

/* ------------------------------ the Bot API double ------------------------------ */

const calls = []; // every request: { method, body, at }
const pending = []; // updates not yet confirmed by a higher offset
let waiters = [];
let updateId = 500;
let messageId = 9000;
let badToken = 0;
const wake = () => {
  for (const w of waiters.splice(0)) w();
};

async function getUpdates(body) {
  const offset = Number(body.offset ?? 0);
  const drop = () => {
    while (pending.length && pending[0].update_id < offset) pending.shift();
  };
  drop();
  if (!pending.length) {
    const ms = Math.min(Number(body.timeout ?? 0), 25) * 1000;
    if (ms > 0)
      await new Promise((r) => {
        const t = setTimeout(r, ms);
        waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    drop();
  }
  return pending.slice(0, Number(body.limit ?? 100));
}

async function answer(method, body) {
  switch (method) {
    case 'getMe':
      return { id: 1, is_bot: true, first_name: 'EYELINE e2e', username: 'eyeline_e2e_bot' };
    case 'getWebhookInfo':
      return { url: '', pending_update_count: pending.length };
    case 'setMyCommands':
    case 'deleteWebhook':
    case 'answerCallbackQuery':
    case 'answerPreCheckoutQuery':
    case 'editMessageReplyMarkup':
    case 'editMessageText':
      return true;
    case 'getUpdates':
      return getUpdates(body);
    case 'sendMessage':
    case 'sendDocument':
      return { message_id: ++messageId, date: Math.floor(Date.now() / 1000), chat: { id: Number(body.chat_id), type: 'private' }, text: body.text };
    case 'createInvoiceLink':
      return 'https://t.me/$e2e-invoice';
    default:
      return undefined;
  }
}

const api = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '');
  const reply = (status, j) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(j));
  };
  if (!m) return reply(404, { ok: false, error_code: 404, description: 'Not Found' });
  if (m[1] !== TOKEN) {
    badToken++;
    return reply(401, { ok: false, error_code: 401, description: 'Unauthorized' });
  }
  const method = m[2];
  let body = {};
  const type = String(req.headers['content-type'] ?? '');
  if (type.includes('multipart/form-data')) {
    const form = await new Response(raw, { headers: { 'content-type': type } }).formData();
    const doc = form.get('document');
    body = { chat_id: form.get('chat_id'), caption: form.get('caption'), parse_mode: form.get('parse_mode'), filename: doc?.name, document: doc ? await doc.text() : '' };
  } else if (raw.length) body = JSON.parse(String(raw));
  const entry = { method, body, at: Date.now(), result: undefined };
  calls.push(entry);
  // Like Telegram: one unescaped "<" or "&" and the whole message is refused.
  const problem = (method === 'sendMessage' || method === 'editMessageText') && body.parse_mode === 'HTML' ? htmlProblem(String(body.text ?? '')) : null;
  if (problem) {
    entry.refused = problem;
    return reply(400, { ok: false, error_code: 400, description: `Bad Request: can't parse entities: ${problem}` });
  }
  entry.result = await answer(method, body);
  if (entry.result === undefined) return reply(404, { ok: false, error_code: 404, description: `Not Found: method ${method}` });
  reply(200, { ok: true, result: entry.result });
});
await new Promise((r) => api.listen(0, '127.0.0.1', r));
const apiPort = api.address().port;

/* ------------------------------ the chat side ------------------------------ */

const user = (chat) => ({ id: chat, is_bot: false, first_name: chat === ME ? 'Wearer' : 'Stranger' });
function say(text, chat = ME) {
  pending.push({ update_id: ++updateId, message: { message_id: ++messageId, date: Math.floor(Date.now() / 1000), chat: { id: chat, type: 'private' }, from: user(chat), text } });
  wake();
}
function press(data, onMessage, chat = ME) {
  const id = `cb-${++updateId}`;
  pending.push({ update_id: updateId, callback_query: { id, from: user(chat), chat_instance: 'e2e', data, message: { message_id: onMessage, date: Math.floor(Date.now() / 1000), chat: { id: chat, type: 'private' } } } });
  wake();
  return id;
}
/** What the chat actually received (a message Telegram refused never arrives). */
const sentAfter = (i, chat = ME) => calls.slice(i).filter((c) => c.method === 'sendMessage' && !c.refused && String(c.body.chat_id) === String(chat));
/** Send a command; resolve with the messages the bot sent back to that chat. */
async function ask(text, o = {}) {
  const chat = o.chat ?? ME;
  const i = calls.length;
  say(text, chat);
  await until(() => sentAfter(i, chat).some(o.until ?? (() => true)), o.ms ?? 15_000);
  if (o.settle) await wait(o.settle);
  return sentAfter(i, chat);
}
const texts = (ms) => ms.map((m) => m.body.text).join('\n---\n');
const keyboard = (m) => (m?.body.reply_markup?.inline_keyboard ?? []).flat();

/** Telegram's HTML: only its tags, balanced, entities escaped, at most 4096 characters. */
const TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'a', 'code', 'pre', 'tg-spoiler', 'span', 'blockquote']);
function htmlProblem(s) {
  if (s.length > 4096) return `longer than 4096 (${s.length})`;
  const stack = [];
  for (const t of s.matchAll(/<\/?([a-zA-Z-]+)[^>]*>|<|&(?!(?:amp|lt|gt|quot|#\d+|#x[0-9a-fA-F]+);)/g)) {
    if (t[0] === '<') return `a bare "<" at ${t.index}`;
    if (t[0] === '&') return `a bare "&" at ${t.index}`;
    const tag = t[1].toLowerCase();
    if (!TAGS.has(tag)) return `tag <${tag}>`;
    if (t[0].startsWith('</')) {
      if (stack.pop() !== tag) return `unbalanced </${tag}>`;
    } else stack.push(tag);
  }
  return stack.length ? `unclosed <${stack.at(-1)}>` : null;
}

/* ------------------------------ the server ------------------------------ */

const dataDir = mkdtempSync(join(tmpdir(), 'eyeline-tg-e2e-'));
const blank = Object.fromEntries(
  [
    'TELEGRAM_CHAT_ID', 'TELEGRAM_SESSION', 'TELEGRAM_API_ID', 'TELEGRAM_API_HASH', 'TELEGRAM_WATCH',
    'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'CDP_WALLET_SECRET', 'COINBASE_API_KEY_ID', 'COINBASE_API_SECRET', 'COINBASE_API_KEY', 'COINBASE_TRADING', 'DEMO_CDP_API_KEY_ID',
    'DEEPGRAM_API_KEY', 'OPENAI_API_KEY', 'NOTION_TOKEN', 'GOOGLE_CLIENT_ID', 'GOOGLE_REFRESH_TOKEN',
    'HYPERLIQUID_TESTNET_AGENT_KEY', 'HYPERLIQUID_API_WALLET_PRIVATE_KEY', 'HYPERLIQUID_MAINNET_ACCOUNT', 'DERIBIT_TESTNET_CLIENT_ID', 'BYBIT_TESTNET_API_KEY', 'BINANCE_TESTNET_API_KEY',
  ].map((k) => [k, '']),
);
const env = {
  ...process.env,
  ...blank,
  EYELINE_MOCK: '1',
  JOURNAL_ANCHOR: 'off',
  DATA_DIR: dataDir,
  PAIR_CODE: code,
  PORT: String(port),
  WHISPER: '0',
  VOICE_ID: '0',
  TELEGRAM_BOT_TOKEN: TOKEN,
  TELEGRAM_API_BASE: `http://127.0.0.1:${apiPort}`,
  FOLLOWUP_DELAY_MS: String(NUDGE_MS),
  DESK_LEG_USD: '200',
};
const log = [];
let server = null;
let exitCode = null;
try {
  server = spawn('npx', ['tsx', 'apps/server/src/main.ts'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  server.on('exit', (c) => (exitCode = c));
  let ready = false;
  const onOut = (d) => {
    const s = String(d);
    log.push(s);
    if (s.includes('ready |')) ready = true;
    if (process.env.E2E_VERBOSE) process.stdout.write(`  [server] ${s}`);
  };
  server.stdout.on('data', onOut);
  server.stderr.on('data', onOut);
  if (!(await until(() => ready && calls.some((c) => c.method === 'setMyCommands'), 90_000))) throw new Error(`server did not start: ${log.join('').slice(-600)}`);

  const menu = calls.find((c) => c.method === 'setMyCommands')?.body.commands?.map((c) => c.command) ?? [];
  const want = ['desk', 'carry', 'book', 'journal', 'proof', 'pilot', 'brief', 'recap', 'last', 'note', 'notes', 'mute', 'forget', 'help'];
  check("Telegram's command menu lists every command, in order", JSON.stringify(menu) === JSON.stringify(want), menu.join(' '));

  // Linking and help.
  const start = await ask('/start');
  check('/start links this chat and lists the commands', /EYELINE is linked/.test(texts(start)) && /\/note SOL hold above 230 - /.test(texts(start)) && /\/brief - /.test(texts(start)), texts(start));
  const help = await ask('/help');
  check('/help says what EYELINE does and lists every command', /keeps your book honest/.test(texts(help)) && want.every((c) => texts(help).includes(`/${c}`)), texts(help));

  // Notes (TG-05): a coin and a person.
  const n1 = await ask('/note SOL hold above 230');
  check('/note SOL hold above 230 is saved', texts(n1) === 'Saved for <b>SOL</b>: hold above 230', texts(n1));
  const n2 = await ask('/note Rahul send him the funding deck');
  check('/note for a person is saved', texts(n2) === 'Saved for <b>RAHUL</b>: send him the funding deck', texts(n2));
  const notes = await ask('/notes');
  check('/notes lists both', /<b>SOL<\/b>: hold above 230/.test(texts(notes)) && /<b>RAHUL<\/b>: send him the funding deck/.test(texts(notes)), texts(notes));

  // The brief and the book.
  const brief = await ask('/brief');
  check('/brief is the lens brief, as text', /^<pre>(NO MEETING SOON|NEXT: |NOW: )[\s\S]*book: [\s\S]*<\/pre>$/.test(texts(brief)), texts(brief));
  const book = await ask('/book');
  check('/book: every position with size, entry, mark, PnL and liq', /^<b>Book<\/b> \(Demo book/.test(texts(book)) && /• SOL LONG 3x 12 @ [\d,.]+ \| mark [\d,.]+ \| [+-][\d.]+% \| liq [\d,.]+/.test(texts(book)), texts(book));

  // A conversation on the glasses (the café replay): the notes on the lens, then its recap in Telegram.
  const lens = { msgs: [] };
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  ws.on('message', (d, bin) => !bin && lens.msgs.push(JSON.parse(String(d))));
  await new Promise((r, j) => {
    ws.on('open', r);
    ws.on('error', j);
  });
  const sendWs = (m) => ws.send(JSON.stringify(m));
  sendWs({ t: 'hello', deviceId: 'tg-e2e', code });
  await until(() => lens.msgs.some((m) => m.t === 'paired'), 5000);
  const frames = () => lens.msgs.filter((m) => m.t === 'frame' && m.frame).map((m) => m.frame);
  const recapMessage = (i) => calls.slice(i).find((c) => c.method === 'sendMessage' && !c.refused && keyboard(c).some((b) => /^(fd|sk):/.test(b.callback_data ?? '')));

  let i = calls.length;
  sendWs({ t: 'demo', speed: 10, autotap: true });
  await until(() => frames().some((f) => f.title.startsWith('RECAP')) && Boolean(recapMessage(i)), 120_000);
  const lines = frames().flatMap((f) => [f.title, ...f.body]);
  check("the person's note is on the lens: the meeting brief", frames().some((f) => /^NEXT: Rahul/.test(f.title) && f.body.includes('note: send him the funding deck')), frames().filter((f) => /^NEXT/.test(f.title)).map((f) => f.body.join(' / ')).join(' | '));
  check("the coin's note is on the lens: SOL's card", frames().some((f) => /^SOL /.test(f.title) && f.body.includes('note: hold above 230')), frames().filter((f) => /^SOL /.test(f.title)).map((f) => f.body.join(' / ')).join(' | '));
  const r1 = recapMessage(i);
  const b1 = keyboard(r1);
  const done1 = b1.find((b) => b.text === '✅ Follow-ups done');
  const skip1 = b1.find((b) => b.text === '🔕 Skip 24h check');
  check('the recap lands in Telegram with ✅ Follow-ups done and 🔕 Skip 24h check', Boolean(r1 && done1 && skip1 && /^<b>/.test(r1.body.text)), JSON.stringify(b1));
  const recapId = done1?.callback_data?.slice(3);
  const recapAt = r1?.at ?? Date.now();

  const rc = await ask('/recap', { until: (m) => keyboard(m).length > 0 });
  check('/recap: the last recap in full, with its buttons', rc.some((m) => m.body.text === r1?.body.text && keyboard(m).some((b) => b.callback_data === `fd:${recapId}`)), texts(rc).slice(0, 300));
  const last = await ask('/last');
  check("/last: the last recap's title and gist", /^<b>[^<]+<\/b>\n• /.test(texts(last)), texts(last));

  // ✅ Follow-ups done: the buttons are redrawn without it, and the 24 h message leaves out "Still open".
  i = calls.length;
  const cb1 = press(`fd:${recapId}`, r1?.result?.message_id ?? 0);
  await until(() => calls.slice(i).some((c) => c.method === 'editMessageReplyMarkup'), 10_000);
  const toast1 = calls.slice(i).find((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === cb1);
  const redraw1 = calls.slice(i).find((c) => c.method === 'editMessageReplyMarkup');
  const left1 = (redraw1?.body.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.text);
  check('✅ Follow-ups done: answered, and redrawn without itself', Boolean(toast1) && /done/i.test(toast1.body.text ?? '') && !left1.includes('✅ Follow-ups done') && left1.includes('🔕 Skip 24h check'), `${toast1?.body.text} | ${left1.join(', ')}`);
  await until(() => calls.some((c) => c.method === 'sendMessage' && c.at > recapAt && /^<b>Since: /.test(c.body.text ?? '')), NUDGE_MS + 15_000);
  const nudge = calls.find((c) => c.method === 'sendMessage' && c.at > recapAt && /^<b>Since: /.test(c.body.text ?? ''));
  check('the 24 h check arrives, without "Still open" once follow-ups are done', Boolean(nudge) && !/Still open/.test(nudge.body.text), nudge?.body.text ?? 'no 24 h message');

  // 🔕 Skip 24h check, on a second conversation: no 24 h message at all.
  i = calls.length;
  sendWs({ t: 'demo', speed: 10, autotap: true });
  await until(() => Boolean(recapMessage(i)), 120_000);
  const r2 = recapMessage(i);
  const skip2 = keyboard(r2).find((b) => b.text === '🔕 Skip 24h check');
  const r2At = r2?.at ?? Date.now();
  const j = calls.length;
  const cb2 = press(skip2?.callback_data ?? 'sk:none', r2?.result?.message_id ?? 0);
  await until(() => calls.slice(j).some((c) => c.method === 'editMessageReplyMarkup'), 10_000);
  const toast2 = calls.slice(j).find((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === cb2);
  const left2 = (calls.slice(j).find((c) => c.method === 'editMessageReplyMarkup')?.body.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.text);
  check('🔕 Skip 24h check: answered, and redrawn without itself', Boolean(skip2) && toast2?.body.text === 'No 24h check for this one' && !left2.includes('🔕 Skip 24h check'), `${toast2?.body.text} | ${left2.join(', ')}`);
  await wait(Math.max(0, r2At + NUDGE_MS + 4000 - Date.now()));
  check('…and its 24 h message never comes', !calls.some((c) => c.method === 'sendMessage' && c.at > r2At && /^<b>Since: /.test(c.body.text ?? '')));
  ws.close();

  // The Desk's commands.
  const desk = await ask('/desk');
  check('/desk: open pairs, funding, net', /^<b>Desk<\/b> \| \d+ open pairs? \| funding booked today /.test(texts(desk)), texts(desk));
  const carry = await ask('/carry', { ms: 30_000 });
  check('/carry: the best carries, or why there are none', carry.length > 0 && carry.every((m) => m.body.text.trim().length > 0), texts(carry));
  i = calls.length;
  say('/journal');
  await until(() => calls.slice(i).some((c) => (c.method === 'sendDocument' || c.method === 'sendMessage') && String(c.body.chat_id) === String(ME)), 15_000);
  const doc = calls.slice(i).find((c) => c.method === 'sendDocument');
  check("/journal: today's decisions as a CSV, its hash chain intact, with its pin line", Boolean(doc) && /^eyeline-journal-\d{4}-\d{2}-\d{2}\.csv$/.test(doc.body.filename ?? '') && doc.body.document.split('\n').length > 2 && /hash chain intact/.test(doc.body.caption ?? '') && /Not pinned on Base/.test(doc.body.caption ?? ''), doc ? `${doc.body.filename} | ${doc.body.caption}` : texts(sentAfter(i)));
  const proof = await ask('/proof', { until: (m) => !/^Checking/.test(m.body.text), ms: 45_000 });
  check('/proof answers at once, then with the check', /^Checking the journal against Base Sepolia/.test(proof[0]?.body.text ?? '') && proof.length >= 2, texts(proof));
  i = calls.length;
  const pilot = await ask('/pilot');
  const invoice = calls.slice(i).find((c) => c.method === 'createInvoiceLink');
  check('/pilot: a 30-day Telegram Stars subscription link', invoice?.body.currency === 'XTR' && invoice.body.subscription_period === 2_592_000 && keyboard(pilot[0]).some((b) => b.url === 'https://t.me/$e2e-invoice'), JSON.stringify(invoice?.body ?? {}));
  const mute = await ask('/mute 30');
  check('/mute 30 quiets the cues', texts(mute) === 'Cues muted for 30 min.', texts(mute));

  // The owner lock (TG-02), an unknown command, clearing a note, /forget.
  i = calls.length;
  say('/book', OTHER);
  await wait(2500);
  const lock1 = sentAfter(i, OTHER);
  const lock2 = await ask('/start', { chat: OTHER });
  check('another chat: /book gets nothing, /start is refused', lock1.length === 0 && texts(lock2) === 'This EYELINE server is linked to another chat.', `${texts(lock1)} | ${texts(lock2)}`);
  const unknown = await ask('/foo');
  check('an unknown command says so', texts(unknown) === 'Unknown command /foo', texts(unknown));
  const cleared = await ask('/note SOL');
  const after = await ask('/notes');
  check('/note SOL with no text clears it', texts(cleared) === 'Cleared the note for <b>SOL</b>.' && !/<b>SOL<\/b>/.test(texts(after)) && /<b>RAHUL<\/b>/.test(texts(after)), `${texts(cleared)} | ${texts(after)}`);
  const forget = await ask('/forget');
  const none = await ask('/recap');
  check('/forget deletes the stored recaps', /^Deleted every stored recap/.test(texts(forget)) && texts(none) === 'No recaps yet.', `${texts(forget)} | ${texts(none)}`);

  // Across the whole run.
  const bad = calls.filter((c) => c.refused);
  check('every reply is valid Telegram HTML (none was refused)', bad.length === 0, bad.map((c) => `${c.refused}: ${String(c.body.text).slice(0, 80)}`).join(' | '));
  const out = log.join('');
  check('the server log names commands, never what was typed', /telegram: \/note answered/.test(out) && !/hold above 230|funding deck/.test(out), out.split('\n').filter((l) => /telegram/.test(l)).slice(0, 8).join(' / '));
  check('every Bot API call went to the double, with the right token', badToken === 0 && !/TELEGRAM_API_BASE ignored/.test(out) && exitCode === null, `bad token ${badToken}, exit ${exitCode}`);
} catch (e) {
  check('telegram e2e ran to the end', false, e?.stack ?? e);
} finally {
  if (server?.pid) {
    try {
      process.kill(-server.pid, 'SIGTERM');
    } catch {}
  }
  api.close();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
