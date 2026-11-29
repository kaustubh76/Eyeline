/**
 * The meeting half of EYELINE's Telegram desk (TG-03…07):
 *   /note SOL hold above 230   a note the lens shows next time SOL comes up (and the brief, for a person)
 *   /notes                     your saved notes
 *   /brief                     the brief card, as the lens would show it now
 *   /recap                     the last recap in full, with its buttons
 *   /last                      the last recap's title and gist
 *   /book                      your positions, size and liq included
 * plus the recap's "✅ Follow-ups done" and "🔕 Skip 24h check" buttons.
 * Everything only ever reaches the one linked chat (the bot's owner lock).
 */
import { fmtPct, fmtPrice, fmtQty } from '@eyeline/conversation-kit';
import { buildBrief, type BriefDeps } from './brief.js';
import { openFollowups, recapButtons, saveRecap, type Nudges } from './delivery.js';
import type { Exchange } from './exchange/types.js';
import type { NotesSource } from './integrations/notion.js';
import { escapeHtml, type MenuCommand, type TelegramBot } from './integrations/telegram-bot.js';
import { recapTelegramHtml, type Recap } from './recap.js';
import type { Store } from './store.js';

/** The command menu, the /start text and /help: Desk commands first, then the meeting ones. */
export const MENU: MenuCommand[] = [
  { command: 'desk', description: 'your carry pairs: funding, PnL, distance to liquidation' },
  { command: 'carry', description: 'the best funding carries across Binance, Bybit, OKX, Hyperliquid, Deribit' },
  { command: 'book', description: 'your positions (size, liq)' },
  { command: 'journal', description: "today's decision record (CSV, hash-chained, pinned on Base)" },
  { command: 'proof', description: "check the journal's newest pin on Base Sepolia" },
  { command: 'pilot', description: 'join the $5/month pilot (Telegram Stars)' },
  { command: 'brief', description: 'your next meeting: who, your note, your book' },
  { command: 'recap', description: 'the last recap in full, with its buttons' },
  { command: 'last', description: "the last recap's title and gist" },
  { command: 'note', description: 'a note the lens shows (empty text clears it)', usage: 'note SOL hold above 230' },
  { command: 'notes', description: 'your saved notes' },
  { command: 'mute', description: 'quiet cues for N min', usage: 'mute 30' },
  { command: 'forget', description: 'delete stored recaps (/forget voice: your voiceprint, /forget all: both)' },
  { command: 'help', description: 'what EYELINE does, and these commands' },
];

export interface MeetingBotDeps {
  /** The venue the lens trades on (read at each command: it may be swapped at boot). */
  exchange: () => Exchange;
  notes: NotesSource;
  recaps: Recap[];
  store: Store;
  nudges: Nudges;
  brief: () => BriefDeps;
  /** Can a follow-up go from your own Telegram account (the recap's first button)? */
  canSendFollowup: (r: Recap) => boolean;
}

/** `• SOL LONG 3x 12 @ 231.00 | mark 241.30 | +13.4% | liq 168.20` */
export function bookLine(p: { symbol: string; side: string; size: number; entry: number; mark: number; leverage?: number; pnlPct?: number; liqPrice?: number }): string {
  return `• ${p.symbol} ${p.side.toUpperCase()}${p.leverage ? ` ${p.leverage}x` : ''} ${fmtQty(p.size)} @ ${fmtPrice(p.entry)} | mark ${fmtPrice(p.mark)} | ${fmtPct(p.pnlPct)}${p.liqPrice ? ` | liq ${fmtPrice(p.liqPrice)}` : ''}`;
}

export function registerMeetingBot(bot: TelegramBot, d: MeetingBotDeps): void {
  const recap = (id: string): Recap | null => d.recaps.find((r) => r.id === id) ?? d.store.read<Recap | null>(`recaps/${id}.json`, null);
  const buttons = (r: Recap) => recapButtons(r, d.canSendFollowup(r), { nudgeScheduled: d.nudges.isScheduled(r.id) });

  bot.onCommand('book', async () => {
    const ex = d.exchange();
    const ps = await ex.getPositions();
    const head = `<b>Book</b> (${escapeHtml(ex.venue)})`;
    return ps.length ? [head, ...ps.map((p) => escapeHtml(bookLine(p)))].join('\n') : `${head}\nflat`;
  });

  bot.onCommand('last', async () => {
    const r = d.recaps[d.recaps.length - 1];
    if (!r) return 'No recaps yet.';
    return [`<b>${escapeHtml(r.title)}</b>`, ...r.gist.map((g) => `• ${escapeHtml(g)}`)].join('\n');
  });

  bot.onCommand('recap', async () => {
    const r = d.recaps[d.recaps.length - 1];
    if (!r) return 'No recaps yet.';
    await bot.send(recapTelegramHtml(r), buttons(r));
  });

  bot.onCommand('note', async (args) => {
    const [key = '', ...rest] = args.trim().split(/\s+/);
    if (!key) return 'Usage: /note SOL hold above 230 (a coin or a person; /note SOL alone clears it)';
    const text = rest.join(' ');
    d.notes.setNote(key, text);
    return text ? `Saved for <b>${escapeHtml(key.toUpperCase())}</b>: ${escapeHtml(text)}` : `Cleared the note for <b>${escapeHtml(key.toUpperCase())}</b>.`;
  });

  bot.onCommand('notes', async () => {
    const all = d.notes.list();
    if (!all.length) return 'No notes yet. /note SOL hold above 230 saves one; it shows on the lens next time SOL comes up.';
    return ['<b>Your notes</b>', ...all.map((n) => `• <b>${escapeHtml(n.key.toUpperCase())}</b>: ${escapeHtml(n.note)}${n.from === 'file' ? ' <i>(data/notes.json)</i>' : ''}`)].join('\n');
  });

  bot.onCommand('brief', async () => {
    const { card } = await buildBrief(d.brief(), Date.now());
    return `<pre>${escapeHtml([card.title, ...card.lines].join('\n'))}</pre>`;
  });

  bot.onCallback('fd', async (data, messageId) => {
    const r = recap(data.slice(3));
    if (!r) return 'That recap is gone';
    r.followupsDone = true;
    saveRecap(d.store, r);
    const kept = d.recaps.find((x) => x.id === r.id);
    if (kept) kept.followupsDone = true;
    if (messageId) await bot.editButtons(messageId, buttons(r));
    return openFollowups(r).length === 0 ? 'Follow-ups marked done' : 'Done';
  });

  bot.onCallback('sk', async (data, messageId) => {
    const id = data.slice(3);
    d.nudges.cancel(id);
    const r = recap(id);
    if (messageId && r) await bot.editButtons(messageId, buttons(r));
    return 'No 24h check for this one';
  });
}
