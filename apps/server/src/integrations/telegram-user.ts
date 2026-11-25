/**
 * Your own Telegram account over MTProto (GramJS), registered as
 * "EYELINE (Unofficial)". Within the Telegram API terms:
 *  - only chats you pick (TELEGRAM_WATCH) and the DM of the person you are
 *    meeting reach the lens;
 *  - nothing is sent without a tap on the glasses (or a button you press);
 *  - read state is never touched, and message text is never sent to an AI.
 */
import type { TelegramClient } from 'telegram';

export interface InboxMessage {
  /** `${chatId}:${msgId}` */
  key: string;
  chatId: string;
  msgId: number;
  /** Group title, or the sender's name for a DM. */
  chatTitle: string;
  sender: string;
  senderUsername?: string;
  text: string;
  /** epoch ms */
  date: number;
  isPrivate: boolean;
  /** Telegram flagged it as mentioning you, or it contains one of your names. */
  mentionsMe: boolean;
}

export interface PeerInfo {
  id: string;
  name: string;
  username?: string;
}

export interface TelegramUserOptions {
  apiId: number;
  apiHash: string;
  session: string;
  watch: string[];
  myNames: string[];
  log?: (msg: string) => void;
}

type Listener = (m: InboxMessage) => void;

const nameOf = (e: unknown): string => {
  const x = e as { title?: string; firstName?: string; lastName?: string; username?: string } | undefined;
  if (!x) return 'unknown';
  return x.title ?? ([x.firstName, x.lastName].filter(Boolean).join(' ') || (x.username ? `@${x.username}` : 'unknown'));
};

export class TelegramUser {
  private client: TelegramClient | null = null;
  private watched = new Set<string>();
  /** Temporarily watched DMs (the person you are meeting). */
  private extra = new Set<string>();
  private entities = new Map<string, unknown>();
  private listeners = new Set<Listener>();
  private me: PeerInfo | null = null;
  ready = false;

  constructor(private readonly o: TelegramUserOptions) {}

  get self(): PeerInfo | null {
    return this.me;
  }

  onMessage(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  async start(): Promise<boolean> {
    const { TelegramClient } = await import('telegram');
    const { StringSession } = await import('telegram/sessions/index.js');
    const { NewMessage } = await import('telegram/events/index.js');
    const client = new TelegramClient(new StringSession(this.o.session), this.o.apiId, this.o.apiHash, {
      connectionRetries: 5,
      deviceModel: 'EYELINE (Unofficial)',
      appVersion: '0.2.0',
    });
    client.setLogLevel('error' as never);
    await client.connect();
    if (!(await client.checkAuthorization())) {
      this.o.log?.('telegram account: session not authorised - run `npm run telegram:login`');
      await client.disconnect().catch(() => undefined);
      return false;
    }
    this.client = client;
    const me = await client.getMe();
    this.me = { id: String(me.id), name: nameOf(me), username: me.username ?? undefined };
    await this.resolveWatchList();
    client.addEventHandler((event) => void this.onEvent(event).catch(() => undefined), new NewMessage({ incoming: true }));
    this.ready = true;
    this.o.log?.(`telegram account: ${this.me.name} | watching ${this.watched.size} chat${this.watched.size === 1 ? '' : 's'}`);
    return true;
  }

  private async resolveWatchList(): Promise<void> {
    const client = this.client!;
    const byTitle = this.o.watch.filter((w) => !w.startsWith('@') && !/^-?\d+$/.test(w)).map((w) => w.toLowerCase());
    for (const w of this.o.watch) {
      if (w.startsWith('@') || /^-?\d+$/.test(w)) {
        try {
          const e = await client.getEntity(w);
          const id = String((e as { id: unknown }).id);
          this.watched.add(id);
          this.entities.set(id, e);
        } catch {
          this.o.log?.(`telegram account: could not resolve ${w}`);
        }
      }
    }
    if (byTitle.length) {
      const dialogs = await client.getDialogs({ limit: 300 });
      for (const d of dialogs) {
        const title = (d.title ?? d.name ?? '').toLowerCase();
        if (byTitle.includes(title) && d.entity) {
          const id = String((d.entity as { id: unknown }).id);
          this.watched.add(id);
          this.entities.set(id, d.entity);
        }
      }
    }
  }

  /** Resolve "@handle", a numeric id, or an exact contact/chat name to a peer. */
  async resolvePeer(handleOrName: string): Promise<PeerInfo | null> {
    const client = this.client;
    if (!client || !handleOrName) return null;
    try {
      if (handleOrName.startsWith('@') || /^-?\d+$/.test(handleOrName)) {
        const e = await client.getEntity(handleOrName);
        const id = String((e as { id: unknown }).id);
        this.entities.set(id, e);
        return { id, name: nameOf(e), username: (e as { username?: string }).username };
      }
      const want = handleOrName.toLowerCase();
      const dialogs = await client.getDialogs({ limit: 300 });
      const hit = dialogs.find((d) => d.isUser && (d.name ?? '').toLowerCase() === want) ?? dialogs.find((d) => d.isUser && (d.name ?? '').toLowerCase().split(' ')[0] === want);
      if (!hit?.entity) return null;
      const id = String((hit.entity as { id: unknown }).id);
      this.entities.set(id, hit.entity);
      return { id, name: hit.name ?? handleOrName, username: (hit.entity as { username?: string }).username };
    } catch {
      return null;
    }
  }

  /** Let this DM reach the lens for the rest of the meeting. */
  watchPeer(id: string): void {
    this.extra.add(id);
  }

  unwatchExtras(): void {
    this.extra.clear();
  }

  private async onEvent(event: { message: unknown; isPrivate?: boolean }): Promise<void> {
    const m = event.message as {
      id: number;
      text?: string;
      message?: string;
      date: number;
      mentioned?: boolean;
      chatId?: { toString(): string };
      getSender(): Promise<unknown>;
      getChat(): Promise<unknown>;
    };
    const chatId = m.chatId?.toString();
    if (!chatId) return;
    if (!this.watched.has(chatId) && !this.extra.has(chatId)) return;
    const text = (m.text ?? m.message ?? '').trim();
    if (!text) return;
    const [sender, chat] = await Promise.all([m.getSender().catch(() => undefined), m.getChat().catch(() => undefined)]);
    if (chat) this.entities.set(chatId, chat);
    const lower = text.toLowerCase();
    const mine = this.o.myNames.map((n) => n.toLowerCase()).filter(Boolean);
    if (this.me?.username) mine.push(`@${this.me.username.toLowerCase()}`);
    const msg: InboxMessage = {
      key: `${chatId}:${m.id}`,
      chatId,
      msgId: m.id,
      chatTitle: event.isPrivate ? nameOf(sender) : nameOf(chat),
      sender: nameOf(sender),
      senderUsername: (sender as { username?: string } | undefined)?.username,
      text,
      date: m.date * 1000,
      isPrivate: Boolean(event.isPrivate),
      mentionsMe: Boolean(m.mentioned) || mine.some((n) => lower.includes(n)),
    };
    for (const l of this.listeners) l(msg);
  }

  /** Send as you. Only ever called after a tap. */
  async send(chatId: string, text: string, replyTo?: number): Promise<{ ok: boolean; id?: number; error?: string }> {
    const client = this.client;
    if (!client) return { ok: false, error: 'Telegram account not connected' };
    try {
      const peer = this.entities.get(chatId) ?? (await client.getEntity(chatId));
      const sent = await client.sendMessage(peer as never, { message: text, replyTo, formattingEntities: [] });
      return { ok: true, id: sent.id };
    } catch (e) {
      return { ok: false, error: ((e as { errorMessage?: string }).errorMessage ?? (e as Error).message).slice(0, 60) };
    }
  }

  /** The last message this person sent you (for the pre-meeting brief). */
  async lastFrom(peerId: string): Promise<{ text: string; date: number } | null> {
    const client = this.client;
    if (!client) return null;
    try {
      const peer = this.entities.get(peerId) ?? (await client.getEntity(peerId));
      const msgs = await client.getMessages(peer as never, { limit: 10 });
      const last = msgs.find((x) => !x.out && (x.message ?? '').trim());
      return last ? { text: last.message, date: last.date * 1000 } : null;
    } catch {
      return null;
    }
  }

  async stop(): Promise<void> {
    this.ready = false;
    await this.client?.disconnect().catch(() => undefined);
    this.client = null;
  }
}
