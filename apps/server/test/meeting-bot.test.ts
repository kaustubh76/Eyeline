import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MarketProvider } from '@eyeline/conversation-kit';
import { describe, expect, it } from 'vitest';
import { Nudges, recapButtons } from '../src/delivery.js';
import type { Exchange } from '../src/exchange/types.js';
import { NotesSource, type Notion } from '../src/integrations/notion.js';
import { TelegramBot } from '../src/integrations/telegram-bot.js';
import { bookLine, MENU, registerMeetingBot } from '../src/meeting-bot.js';
import { followupHtml, type Recap } from '../src/recap.js';
import { Store } from '../src/store.js';

const OWNER = 111;
const STRANGER = 222;

/** The Bot API, faked: records every call; no network. */
function world(o: { notion?: Partial<Notion>; fileNotes?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eyeline-tg-'));
  const store = new Store(dir);
  store.write('telegram-bot.json', { chatId: String(OWNER), offset: 0 });
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const method = String(url).split('/').pop()!;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: method === 'sendMessage' ? { message_id: 7 } : true }));
  }) as typeof fetch;
  const bot = new TelegramBot({ botToken: 'test', store, fetchImpl });
  const filePath = join(dir, 'repo-notes.json');
  if (o.fileNotes) writeFileSync(filePath, JSON.stringify(o.fileNotes));
  const notes = new NotesSource((o.notion as Notion) ?? null, filePath, store.path('notes.json'));
  const market: MarketProvider = { getQuote: async (s) => ({ symbol: s, price: 252.1 }) };
  const nudges = new Nudges(store, bot, market);
  const recaps: Recap[] = [];
  const exchange = {
    venue: 'Demo book',
    getPositions: async () => [{ symbol: 'SOL', side: 'long' as const, size: 12, entry: 231, mark: 241.3, leverage: 3, pnlPct: 13.4, liqPrice: 168.2 }],
  } as unknown as Exchange;
  registerMeetingBot(bot, {
    exchange: () => exchange,
    notes,
    recaps,
    store,
    nudges,
    brief: () => ({ agenda: null, notes, positions: exchange, recaps: () => recaps, telegram: null }),
    canSendFollowup: () => false,
  });
  bot.onCommand('desk', async () => 'desk'); // the Desk session's commands are registered by its own module
  let updateId = 0;
  const handle = (u: Record<string, unknown>) => (bot as unknown as { handle(u: unknown): Promise<void> }).handle({ update_id: ++updateId, ...u });
  const say = (text: string, chat = OWNER) => handle({ message: { message_id: updateId, chat: { id: chat, type: 'private' }, text } });
  const press = (data: string) => handle({ callback_query: { id: `q${updateId}`, data, message: { message_id: 7, chat: { id: OWNER } } } });
  const sent = () => calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.body['text']));
  return { bot, store, notes, nudges, recaps, calls, say, press, sent, nudgesFile: () => JSON.parse(readFileSync(store.path('nudges.json'), 'utf8')) as unknown[] };
}

const recap = (o: Partial<Recap> = {}): Recap =>
  ({
    id: 'r1',
    title: 'Coffee w/ Rahul | 2026-11-29 08:00 UTC | 12 min',
    gist: ['You sold 6 SOL on HL paper.'],
    coins: [],
    actions: [],
    claims: [],
    yourCalls: [],
    theirCalls: [],
    questions: [],
    followups: [{ text: "I'll send you the deck by Thursday.", owner: 'you', speaker: 'self', dueText: 'by thursday' }],
    unconfirmed: [],
    bookmarks: [],
    followupMessage: 'Hi Rahul',
    mentionPrices: { SOL: 241.3 },
    venue: 'HL paper',
    stats: { coins: 1, trades: 1, calls: 0, contradicted: 0, youOwe: 1 },
    ...o,
  }) as Recap;

describe('/note (TG-04/05)', () => {
  it('saves case-insensitively, wins over Notion and data/notes.json, and an empty note clears it', async () => {
    const w = world({ notion: { person: async () => ({ note: 'from Notion' }) }, fileNotes: { SOL: 'from the file' } });
    expect(await w.notes.lookup('sol')).toBe('from Notion');
    await w.say('/note SOL hold above 230');
    expect(w.sent().at(-1)).toBe('Saved for <b>SOL</b>: hold above 230');
    expect(await w.notes.lookup('Sol')).toBe('hold above 230');
    expect(JSON.parse(readFileSync(w.store.path('notes.json'), 'utf8'))).toEqual({ sol: 'hold above 230' });
    await w.say('/note sol');
    expect(w.sent().at(-1)).toBe('Cleared the note for <b>SOL</b>.');
    expect(await w.notes.lookup('SOL')).toBe('from Notion');
  });

  it('keeps a person\'s handle and email when a Telegram note replaces their note', async () => {
    const w = world({ fileNotes: { Rahul: { note: 'runs a SOL fund', telegram: '@rahul_fund' } } });
    await w.say('/note Rahul wants the deck');
    expect(await w.notes.person('rahul')).toEqual({ note: 'wants the deck', telegram: '@rahul_fund' });
  });

  it('/notes lists Telegram notes, then the file\'s; another chat is never served', async () => {
    const w = world({ fileNotes: { ETH: 'add under 1,600' } });
    await w.say('/note SOL hold above 230');
    await w.say('/notes');
    expect(w.sent().at(-1)).toBe('<b>Your notes</b>\n• <b>SOL</b>: hold above 230\n• <b>ETH</b>: add under 1,600 <i>(data/notes.json)</i>');
    const before = w.calls.length;
    await w.say('/note SOL sell everything', STRANGER);
    expect(w.calls.length).toBe(before);
    expect(await w.notes.lookup('SOL')).toBe('hold above 230');
  });
});

describe('the command menu, /start and /help (TG-01/03)', () => {
  it('lists only commands with a handler, in one order, Desk first; /start and /help show the same lines', async () => {
    const w = world();
    await w.bot.setMenu(MENU);
    const menu = w.calls.find((c) => c.method === 'setMyCommands')!.body['commands'] as { command: string }[];
    expect(menu.map((c) => c.command)).toEqual(['desk', 'book', 'brief', 'recap', 'last', 'note', 'notes', 'help']);
    await w.say('/help');
    const help = w.sent().at(-1)!;
    expect(help).toContain('/note SOL hold above 230 - a note the lens shows');
    const lines = help.split('\n').filter((l) => l.startsWith('/'));
    expect(lines.map((l) => l.slice(1).split(/[ -]/)[0])).toEqual(menu.map((c) => c.command));
    await w.say('/start');
    expect(w.sent().at(-1)).toContain(lines.join('\n'));
  });
});

describe('/book, /brief, /recap (TG-06)', () => {
  it('/book shows size, entry, mark, PnL and liq', async () => {
    expect(bookLine({ symbol: 'SOL', side: 'long', size: 12, entry: 231, mark: 241.3, leverage: 3, pnlPct: 13.4, liqPrice: 168.2 })).toBe('• SOL LONG 3x 12 @ 231.00 | mark 241.30 | +13.4% | liq 168.20');
    const w = world();
    await w.say('/book');
    expect(w.sent().at(-1)).toBe('<b>Book</b> (Demo book)\n• SOL LONG 3x 12 @ 231.00 | mark 241.30 | +13.4% | liq 168.20');
  });

  it('/brief is the brief card in <pre>; /recap is the last recap with its buttons', async () => {
    const w = world();
    await w.say('/brief');
    expect(w.sent().at(-1)).toMatch(/^<pre>NO MEETING SOON\nbook: SOL L3 \+13%/);
    w.recaps.push(recap());
    await w.say('/recap');
    const msg = w.calls.filter((c) => c.method === 'sendMessage').at(-1)!.body;
    expect(String(msg['text'])).toContain('Coffee w/ Rahul');
    expect(JSON.stringify(msg['reply_markup'])).toContain('fd:r1');
  });
});

describe('recap buttons: Follow-ups done, Skip 24h check (TG-07, RCP-06)', () => {
  it('Follow-ups done shows only while yours are open; Skip only while the 24 h check is scheduled', () => {
    expect(recapButtons(recap(), false, { nudgeScheduled: true }).flat().map((b) => b.text)).toEqual(['✅ Follow-ups done', '🔕 Skip 24h check']);
    expect(recapButtons(recap({ followups: [] }), false, { nudgeScheduled: false })).toEqual([]);
    expect(recapButtons(recap({ followupsDone: true }), false, { nudgeScheduled: true }).flat().map((b) => b.text)).toEqual(['🔕 Skip 24h check']);
  });

  it('Follow-ups done is saved and drops "Still open" from the 24 h message; the button redraws without itself', async () => {
    const w = world();
    const r = recap();
    w.recaps.push(r);
    w.store.write(`recaps/${r.id}.json`, r);
    w.nudges.schedule(r, 60_000);
    await w.press('fd:r1');
    expect(w.calls.find((c) => c.method === 'answerCallbackQuery')?.body['text']).toBe('Follow-ups marked done');
    const redraw = w.calls.find((c) => c.method === 'editMessageReplyMarkup')!.body;
    expect(JSON.stringify(redraw['reply_markup'])).not.toContain('fd:');
    expect(JSON.stringify(redraw['reply_markup'])).toContain('sk:r1');
    const saved = w.store.read<Recap | null>('recaps/r1.json', null)!;
    expect(saved.followupsDone).toBe(true);
    expect(followupHtml(saved, new Map([['SOL', { symbol: 'SOL', price: 252.1 }]]))).not.toContain('Still open');
    expect(followupHtml(recap(), new Map([['SOL', { symbol: 'SOL', price: 252.1 }]]))).toContain('Still open');
    w.nudges.stop();
  });

  it('Skip 24h check cancels the check (persisted) and redraws without itself', async () => {
    const w = world();
    const r = recap();
    w.recaps.push(r);
    w.nudges.schedule(r, 60_000);
    expect(w.nudges.isScheduled('r1')).toBe(true);
    await w.press('sk:r1');
    expect(w.nudges.isScheduled('r1')).toBe(false);
    expect(w.nudgesFile()).toEqual([]);
    const redraw = w.calls.find((c) => c.method === 'editMessageReplyMarkup')!.body;
    expect(JSON.stringify(redraw['reply_markup'])).not.toContain('sk:');
    expect(w.calls.find((c) => c.method === 'answerCallbackQuery')?.body['text']).toBe('No 24h check for this one');
    w.nudges.stop();
  });
});
