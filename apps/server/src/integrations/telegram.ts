/**
 * Telegram Bot API: delivers the recap and the follow-up nudges.
 * If TELEGRAM_CHAT_ID isn't set, send `/start` to the bot once and the chat
 * is picked up automatically (printed to the console so you can pin it).
 */
export interface TelegramOptions {
  botToken: string;
  chatId?: string;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export class TelegramBot {
  private chatId: string | undefined;
  private readonly f: typeof fetch;
  private offset = 0;
  private polling = false;

  constructor(private readonly o: TelegramOptions) {
    this.chatId = o.chatId;
    this.f = o.fetchImpl ?? fetch;
  }

  get linked(): boolean {
    return Boolean(this.chatId);
  }

  private async call<T>(method: string, body: unknown): Promise<T> {
    const res = await this.f(`https://api.telegram.org/bot${this.o.botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = (await res.json()) as { ok: boolean; result: T; description?: string };
    if (!j.ok) throw new Error(`Telegram ${method}: ${j.description ?? res.status}`);
    return j.result;
  }

  /** Long-poll for `/start` until a chat is linked. */
  startLinking(): void {
    if (this.chatId || this.polling) return;
    this.polling = true;
    const loop = async () => {
      while (!this.chatId && this.polling) {
        try {
          const updates = await this.call<{ update_id: number; message?: { chat: { id: number }; text?: string } }[]>('getUpdates', {
            offset: this.offset,
            timeout: 25,
            allowed_updates: ['message'],
          });
          for (const u of updates) {
            this.offset = u.update_id + 1;
            if (u.message?.text?.startsWith('/start')) {
              this.chatId = String(u.message.chat.id);
              this.o.log?.(`Telegram linked to chat ${this.chatId} (set TELEGRAM_CHAT_ID to pin it)`);
              await this.send('EYELINE is linked. Recaps and follow-ups from your conversations will land here.');
            }
          }
        } catch {
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    };
    void loop();
  }

  stop(): void {
    this.polling = false;
  }

  async send(html: string): Promise<boolean> {
    if (!this.chatId) return false;
    await this.call('sendMessage', {
      chat_id: this.chatId,
      text: html.slice(0, 4000),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
    return true;
  }
}
