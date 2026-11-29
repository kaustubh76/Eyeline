import { sleep } from '../http.js';
import type { Store } from '../store.js';

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Split an HTML message into Telegram-sized chunks at line boundaries. Lines
 * longer than `max` are cut between words, never inside an entity or tag.
 */
export function chunkHtml(html: string, max = 3900): string[] {
  const out: string[] = [];
  let cur = '';
  const pushLine = (line: string) => {
    const candidate = cur ? `${cur}\n${line}` : line;
    if (candidate.length <= max) {
      cur = candidate;
      return;
    }
    if (cur) out.push(cur);
    cur = line;
  };
  for (const line of html.split('\n')) {
    if (line.length <= max) {
      pushLine(line);
      continue;
    }
    let rest = line;
    while (rest.length > max) {
      let cut = rest.lastIndexOf(' ', max);
      if (cut <= 0) cut = max;
      // never end a chunk inside "&amp;" or "<b>"
      const amp = rest.lastIndexOf('&', cut);
      if (amp > cut - 8 && rest.indexOf(';', amp) >= cut) cut = amp;
      const lt = rest.lastIndexOf('<', cut);
      if (lt > rest.lastIndexOf('>', cut)) cut = lt;
      pushLine(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
    }
    if (rest) pushLine(rest);
  }
  if (cur) out.push(cur);
  return out;
}

export interface InlineButton {
  text: string;
  /** callback_data, at most 64 bytes. */
  data?: string;
  url?: string;
}

/** A Telegram Stars payment (one-off or a subscription period). */
export interface StarsPayment {
  currency: string;
  total_amount: number;
  invoice_payload: string;
  telegram_payment_charge_id: string;
  subscription_expiration_date?: number;
  is_recurring?: boolean;
  is_first_recurring?: boolean;
}

interface Update {
  update_id: number;
  message?: { message_id: number; chat: { id: number; type: string }; text?: string; from?: { id?: number; first_name?: string }; successful_payment?: StarsPayment };
  callback_query?: { id: string; data?: string; message?: { message_id: number; chat: { id: number } } };
  pre_checkout_query?: { id: string; from: { id: number; first_name?: string }; currency: string; total_amount: number; invoice_payload: string };
}

export type PaymentHandler = (p: StarsPayment, from: { id?: number; name?: string }) => Promise<string | void>;
/** Return an error message to refuse the checkout; nothing to accept it. */
export type PreCheckoutHandler = (q: { currency: string; total: number; payload: string; fromId: number }) => string | void;

export type CommandHandler = (args: string) => Promise<string | void>;

/** One line of the command menu, the /start text and /help (all three from one list, one order). */
export interface MenuCommand {
  command: string;
  description: string;
  /** How /start and /help show it, e.g. "mute 30"; defaults to the command. */
  usage?: string;
}

/** Until the server sets the full list (setMenu), /start and /help show these. */
const DEFAULT_MENU: MenuCommand[] = [
  { command: 'book', description: 'your positions' },
  { command: 'desk', description: 'your carry pairs: funding, PnL, distance to liquidation' },
  { command: 'carry', description: 'the best funding carries across Binance, Bybit, OKX, Hyperliquid, Deribit' },
  { command: 'journal', description: "today's decision record (CSV, hash-chained, pinned on Base)" },
  { command: 'proof', description: "check the journal's newest pin on Base Sepolia" },
  { command: 'pilot', description: 'join the $5/month pilot (Telegram Stars)' },
  { command: 'last', description: 'the last recap' },
  { command: 'mute', description: 'quiet cues for 30 min', usage: 'mute 30' },
  { command: 'forget', description: 'delete stored recaps (/forget voice: your voiceprint, /forget all: both)' },
];
export type CallbackHandler = (data: string, messageId: number | undefined) => Promise<string | void>;

export interface TelegramBotOptions {
  botToken: string;
  chatId?: string;
  store: Store;
  log?: (msg: string) => void;
  fetchImpl?: typeof fetch;
  /** The Bot API's origin: https://api.telegram.org, or a local double (TELEGRAM_API_BASE, loopback only). */
  apiBase?: string;
  /** Wait after a failed poll (ms). */
  pollRetryMs?: number;
  /** Wait before the one retry of a call the network dropped (ms). */
  netRetryMs?: number;
}

/**
 * Telegram Bot API: the always-on half of EYELINE's Telegram integration.
 * Delivers recaps with one-tap buttons, answers a few commands, and only
 * ever talks to the one chat that sent /start (or TELEGRAM_CHAT_ID).
 */
export class TelegramBot {
  private chatId: string | undefined;
  private offset: number;
  private polling = false;
  private lastSent = 0;
  private readonly f: typeof fetch;
  private readonly base: string;
  private commands = new Map<string, CommandHandler>();
  private callbacks = new Map<string, CallbackHandler>();
  /** The last polling failure, logged once until polling works again. */
  private pollError: string | null = null;

  constructor(private readonly o: TelegramBotOptions) {
    const saved = o.store.read<{ chatId?: string; offset?: number }>('telegram-bot.json', {});
    this.chatId = o.chatId ?? saved.chatId;
    this.offset = saved.offset ?? 0;
    this.f = o.fetchImpl ?? fetch;
    this.base = (o.apiBase ?? 'https://api.telegram.org').replace(/\/+$/, '');
  }

  get linked(): boolean {
    return Boolean(this.chatId);
  }

  /** The bot's own identity (checks the token). */
  async me(): Promise<{ username?: string; first_name?: string }> {
    return this.call<{ username?: string; first_name?: string }>('getMe', {});
  }

  /** A webhook set by another app means long polling never sees an update. */
  async webhookUrl(): Promise<string | null> {
    const info = await this.call<{ url?: string }>('getWebhookInfo', {});
    return info.url ? info.url : null;
  }

  /**
   * Who is waiting to be linked: the sender of an unanswered /start. Peeks
   * without consuming (an update is only confirmed by a later, higher offset)
   * and without changing allowed_updates.
   */
  async pendingStart(): Promise<{ from: string } | null> {
    const updates = await this.call<Update[]>('getUpdates', { offset: this.offset, timeout: 0, limit: 50 });
    const m = updates.map((u) => u.message).find((x) => /^\/start(@\w+)?(\s|$)/i.test(x?.text?.trim() ?? ''));
    return m ? { from: m.from?.first_name ?? 'someone' } : null;
  }

  onCommand(name: string, h: CommandHandler): void {
    this.commands.set(name, h);
  }

  private menu: MenuCommand[] = DEFAULT_MENU;

  /**
   * The command menu Telegram shows (setMyCommands), and the /start and /help
   * text, from one list in one order. Only commands with a handler (and help)
   * are listed; /start isn't (Telegram shows it anyway).
   */
  async setMenu(list: MenuCommand[]): Promise<void> {
    this.menu = list.filter((c) => c.command === 'help' || this.commands.has(c.command));
    await this.call('setMyCommands', { commands: this.menu.map((c) => ({ command: c.command, description: c.description.slice(0, 256) })) }).catch((e: unknown) =>
      this.o.log?.(`telegram: setMyCommands: ${(e as Error).message}`),
    );
  }

  /** The command list as /start and /help show it. */
  helpText(): string {
    return this.menu.map((c) => `/${c.usage ?? c.command} - ${escapeHtml(c.description)}`).join('\n');
  }

  /** Redraw a message's buttons only (e.g. after one was pressed). */
  async editButtons(messageId: number, buttons: InlineButton[][]): Promise<void> {
    if (!this.chatId) return;
    await this.call('editMessageReplyMarkup', {
      chat_id: this.chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: buttons.map((row) => row.map((b) => (b.url ? { text: b.text, url: b.url } : { text: b.text, callback_data: (b.data ?? '').slice(0, 64) }))) },
    }).catch((e: unknown) => this.o.log?.(`telegram: editMessageReplyMarkup: ${(e as Error).message}`));
  }

  /** Handle callback_data starting with `prefix:`. */
  onCallback(prefix: string, h: CallbackHandler): void {
    this.callbacks.set(prefix, h);
  }

  private paymentHandler: PaymentHandler | null = null;
  private preCheckout: PreCheckoutHandler | null = null;

  /** Telegram Stars: check a checkout before Telegram charges, and record the payment after. */
  onPayment(pre: PreCheckoutHandler, paid: PaymentHandler): void {
    this.preCheckout = pre;
    this.paymentHandler = paid;
  }

  /**
   * A Telegram Stars invoice link; with `subscription`, one that renews every
   * 30 days (the only period Telegram offers for Stars subscriptions).
   */
  invoiceLink(o: { title: string; description: string; payload: string; stars: number; subscription?: boolean }): Promise<string> {
    return this.call<string>('createInvoiceLink', {
      title: o.title.slice(0, 32),
      description: o.description.slice(0, 255),
      payload: o.payload,
      currency: 'XTR',
      prices: [{ label: o.title.slice(0, 32), amount: o.stars }],
      ...(o.subscription ? { subscription_period: 2_592_000 } : {}),
    });
  }

  /** Send a text file (e.g. the journal CSV) to the linked chat. */
  async sendDocument(filename: string, content: string, caption?: string): Promise<void> {
    if (!this.chatId) return;
    const form = new FormData();
    form.set('chat_id', this.chatId);
    form.set('document', new Blob([content], { type: 'text/csv' }), filename);
    if (caption) {
      form.set('caption', caption.slice(0, 1000));
      form.set('parse_mode', 'HTML');
    }
    const res = await this.f(`${this.base}/bot${this.o.botToken}/sendDocument`, { method: 'POST', body: form, signal: AbortSignal.timeout(20_000) });
    const j = (await res.json()) as { ok: boolean; description?: string };
    if (!j.ok) throw new Error(`Telegram sendDocument: ${j.description ?? res.status}`);
  }

  private persist(): void {
    this.o.store.write('telegram-bot.json', { chatId: this.chatId, offset: this.offset });
  }

  private async call<T>(method: string, body: unknown, timeoutMs = 15_000): Promise<T> {
    let retried = false;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.f(`${this.base}/bot${this.o.botToken}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        // A network blip (timeout, reset) gets one more try, so a recap or a desk alert still
        // arrives; the long poll has its own loop. Telegram's own refusals are answers, not blips.
        if (method === 'getUpdates' || retried) throw e;
        retried = true;
        this.o.log?.(`telegram: ${method} hit the network (${((e as Error)?.message ?? String(e)).slice(0, 80)}); trying once more`);
        await sleep(this.o.netRetryMs ?? 2000);
        continue;
      }
      const j = (await res.json()) as { ok: boolean; result: T; description?: string; parameters?: { retry_after?: number } };
      if (j.ok) return j.result;
      if (res.status === 429 && attempt < 2) {
        await sleep(((j.parameters?.retry_after ?? 1) + 0.2) * 1000);
        continue;
      }
      throw new Error(`Telegram ${method}: ${j.description ?? res.status}`);
    }
  }

  /** Long-poll for updates until stop(). Safe to call more than once. */
  start(): void {
    if (this.polling) return;
    this.polling = true;
    void this.loop();
  }

  stop(): void {
    this.polling = false;
  }

  private async loop(): Promise<void> {
    while (this.polling) {
      let updates: Update[];
      try {
        updates = await this.call<Update[]>('getUpdates', { offset: this.offset, timeout: 25, allowed_updates: ['message', 'callback_query', 'pre_checkout_query'] }, 35_000);
      } catch (e) {
        // Said once, not every 3 s: a webhook set by another app, a second poller (409) or a revoked token
        // would otherwise leave the bot silent with nothing in the log.
        const why = ((e as Error)?.message ?? String(e)).slice(0, 160);
        if (why !== this.pollError) this.o.log?.(`telegram: polling failed (${why}); retrying every ${(this.o.pollRetryMs ?? 3000) / 1000} s`);
        this.pollError = why;
        if (this.polling) await sleep(this.o.pollRetryMs ?? 3000);
        continue;
      }
      if (this.pollError) this.o.log?.('telegram: polling again');
      this.pollError = null;
      for (const u of updates) {
        this.offset = u.update_id + 1;
        await this.handle(u).catch((e) => this.o.log?.(`telegram: ${(e as Error).message}`));
      }
      if (updates.length) this.persist();
    }
  }

  private async handle(u: Update): Promise<void> {
    if (u.pre_checkout_query) {
      // Telegram waits at most 10 s for this answer before failing the payment.
      const q = u.pre_checkout_query;
      const refuse = this.preCheckout ? this.preCheckout({ currency: q.currency, total: q.total_amount, payload: q.invoice_payload, fromId: q.from.id }) : 'payments are not set up';
      await this.call('answerPreCheckoutQuery', { pre_checkout_query_id: q.id, ok: !refuse, ...(refuse ? { error_message: refuse } : {}) });
      return;
    }
    if (u.message?.successful_payment) {
      const reply = await this.paymentHandler?.(u.message.successful_payment, { id: u.message.from?.id, name: u.message.from?.first_name }).catch((e) => `Payment received; recording it failed: ${escapeHtml((e as Error).message)}`);
      if (reply) await this.call('sendMessage', { chat_id: u.message.chat.id, text: reply, parse_mode: 'HTML' }).catch(() => undefined);
      return;
    }
    if (u.callback_query) {
      const q = u.callback_query;
      const prefix = (q.data ?? '').split(':')[0] ?? '';
      if (!this.chatId || String(q.message?.chat.id) !== this.chatId) {
        this.o.log?.(`telegram: a ${prefix} button from another chat ignored (EYELINE answers only the linked chat)`);
        return;
      }
      const data = q.data ?? '';
      const h = this.callbacks.get(prefix);
      const toast = h ? await h(data, q.message?.message_id).catch((e) => `Failed: ${(e as Error).message}`) : 'Unknown action';
      await this.call('answerCallbackQuery', { callback_query_id: q.id, text: (toast ?? 'Done').slice(0, 190) }).catch(() => undefined);
      this.o.log?.(`telegram: ${prefix} button answered`);
      return;
    }
    const m = u.message;
    if (!m?.text?.startsWith('/')) return;
    const chat = String(m.chat.id);
    const [cmdRaw, ...rest] = m.text.trim().split(/\s+/);
    const cmd = (cmdRaw ?? '').slice(1).split('@')[0]!.toLowerCase();
    if (cmd === 'start') {
      if (this.chatId && this.chatId !== chat) {
        await this.call('sendMessage', { chat_id: chat, text: 'This EYELINE server is linked to another chat.' }).catch(() => undefined);
        this.o.log?.('telegram: /start from another chat refused (linked to one chat)');
        return;
      }
      if (!this.chatId) {
        this.chatId = chat;
        this.persist();
        this.o.log?.(`Telegram linked to chat ${chat}`);
      }
      await this.send(['<b>EYELINE is linked.</b>', 'Recaps of your conversations land here, with one-tap follow-ups.', '', this.helpText()].join('\n'));
      this.o.log?.('telegram: /start answered');
      return;
    }
    if (!this.chatId) {
      // Nothing is linked yet: say how, instead of staying silent (no data goes to an unlinked chat).
      await this.call('sendMessage', { chat_id: chat, text: 'Send /start first: EYELINE answers only the chat that sent it.' }).catch(() => undefined);
      this.o.log?.(`telegram: /${cmd} before /start: asked for /start`);
      return;
    }
    if (chat !== this.chatId) {
      this.o.log?.(`telegram: /${cmd} from another chat ignored (EYELINE answers only the linked chat)`);
      return;
    }
    if (cmd === 'help') {
      await this.send(
        [
          '<b>EYELINE</b> keeps your book honest in a conversation: what you say becomes a decision you confirm with a tap, what they say is checked against live data, and the recap lands here.',
          '',
          this.helpText(),
        ].join('\n'),
      );
      this.o.log?.('telegram: /help answered');
      return;
    }
    const h = this.commands.get(cmd);
    const reply = h ? await h(rest.join(' ')).catch((e) => `Failed: ${escapeHtml((e as Error).message)}`) : `Unknown command /${escapeHtml(cmd)}`;
    if (reply) await this.send(reply);
    // The command's name only, never what was typed after it.
    this.o.log?.(`telegram: /${h ? cmd : 'unknown'} answered`);
  }

  /** Send to the linked chat. Buttons go on the last chunk. Returns that message's id. */
  async send(html: string, buttons?: InlineButton[][]): Promise<number | null> {
    if (!this.chatId) return null;
    const chunks = chunkHtml(html);
    let id: number | null = null;
    for (let i = 0; i < chunks.length; i++) {
      const wait = this.lastSent + 1100 - Date.now();
      if (wait > 0) await sleep(wait);
      const last = i === chunks.length - 1;
      const r = await this.htmlCall<{ message_id: number }>('sendMessage', {
        chat_id: this.chatId,
        text: chunks[i],
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...(last && buttons ? { reply_markup: { inline_keyboard: buttons.map((row) => row.map((b) => (b.url ? { text: b.text, url: b.url } : { text: b.text, callback_data: (b.data ?? '').slice(0, 64) }))) } } : {}),
      });
      this.lastSent = Date.now();
      id = r.message_id;
    }
    return id;
  }

  async edit(messageId: number, html: string, buttons?: InlineButton[][]): Promise<void> {
    if (!this.chatId) return;
    await this.htmlCall('editMessageText', {
      chat_id: this.chatId,
      message_id: messageId,
      text: chunkHtml(html)[0],
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: (buttons ?? []).map((row) => row.map((b) => (b.url ? { text: b.text, url: b.url } : { text: b.text, callback_data: (b.data ?? '').slice(0, 64) }))) },
    }).catch(() => undefined);
  }

  /**
   * A call carrying HTML text. Telegram refuses the whole message over one
   * unescaped "<" or "&"; then it goes once more as plain text, so a formatting
   * slip never silences a command (the log says so, to fix the HTML).
   */
  private async htmlCall<T>(method: string, body: { text?: string; parse_mode?: string } & Record<string, unknown>): Promise<T> {
    try {
      return await this.call<T>(method, body);
    } catch (e) {
      const why = (e as Error).message;
      if (!/can't parse entities/i.test(why)) throw e;
      this.o.log?.(`telegram: ${method} refused its HTML (${why.slice(0, 120)}); sent as plain text`);
      return this.call<T>(method, { ...body, text: plainText(body.text ?? ''), parse_mode: undefined });
    }
  }
}

/** Telegram HTML as plain text: its tags dropped, entities decoded. */
export function plainText(html: string): string {
  return html
    .replace(/<\/?(?:b|strong|i|em|u|ins|s|strike|del|a|code|pre|tg-spoiler|span|blockquote)(?:\s[^>]*)?>/gi, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}
