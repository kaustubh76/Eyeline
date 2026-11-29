import type { MarketProvider, Quote } from '@eyeline/conversation-kit';
import { withTimeout } from './http.js';
import type { GoogleWorkspace } from './integrations/google.js';
import type { Notion } from './integrations/notion.js';
import type { InlineButton, TelegramBot } from './integrations/telegram-bot.js';
import { followupHtml, recapMarkdown, recapPlainText, recapSections, recapTelegramHtml, shortTask, type Recap } from './recap.js';
import type { Store } from './store.js';

export function saveRecap(store: Store, r: Recap): void {
  store.write(`recaps/${r.id}.json`, r);
  store.writeText(`recaps/${r.id}.md`, recapMarkdown(r));
}

export function loadRecaps(store: Store): Recap[] {
  return store
    .list('recaps')
    .filter((f) => f.endsWith('.json'))
    .map((f) => store.read<Recap | null>(`recaps/${f}`, null))
    .filter((r): r is Recap => r !== null);
}

export interface DeliveryDeps {
  store: Store;
  bot: TelegramBot | null;
  notion: Notion | null;
  google: GoogleWorkspace | null;
  /** Can a follow-up be sent from your own Telegram account? */
  canSendFollowup: boolean;
  /** Is the 24 h price check scheduled for this recap (so it can be skipped)? */
  nudgeScheduled?: boolean;
  log: (m: string) => void;
}

/** Follow-ups that are yours to do (or unassigned): what "Follow-ups done" closes. */
export const openFollowups = (r: Recap) => (r.followupsDone ? [] : r.followups.filter((f) => f.owner !== 'them'));

/**
 * The recap message's buttons (TG-07). Each disappears once pressed:
 * - Send follow-up to <them>, when it can go from your own Telegram;
 * - ✅ Follow-ups done, while yours are open (the 24 h check then leaves them out);
 * - 🔕 Skip 24h check, while it is scheduled.
 */
export function recapButtons(r: Recap, canSendFollowup: boolean, o: { nudgeScheduled?: boolean } = {}): InlineButton[][] {
  const rows: InlineButton[][] = [];
  if (canSendFollowup && r.counterpart?.telegram) rows.push([{ text: `Send follow-up to ${r.counterpart.name.split(' ')[0]}`, data: `fu:${r.id}` }]);
  const row: InlineButton[] = [];
  if (openFollowups(r).length > 0) row.push({ text: '✅ Follow-ups done', data: `fd:${r.id}` });
  if (o.nudgeScheduled) row.push({ text: '🔕 Skip 24h check', data: `sk:${r.id}` });
  if (row.length) rows.push(row);
  return rows;
}

/**
 * Save first (always), then deliver everywhere that is configured, each
 * channel with its own timeout. Returns where the recap actually went.
 */
export async function deliverRecap(r: Recap, d: DeliveryDeps): Promise<string[]> {
  const sentTo: string[] = [];
  try {
    saveRecap(d.store, r);
    sentTo.push('saved');
  } catch (e) {
    d.log(`recap save failed: ${(e as Error).message}`);
  }
  const tasks: Promise<void>[] = [];
  const attempt = (label: string, p: () => Promise<unknown>) =>
    tasks.push(
      withTimeout(p(), 10_000, label)
        .then((ok) => void (ok ? sentTo.push(label) : undefined))
        .catch((e) => d.log(`${label}: ${(e as Error).message}`)),
    );
  if (d.bot?.linked) attempt('Telegram', () => d.bot!.send(recapTelegramHtml(r), recapButtons(r, d.canSendFollowup, { nudgeScheduled: d.nudgeScheduled })));
  if (d.notion) attempt('Notion', () => d.notion!.createRecap(r.title, recapSections(r)));
  if (d.google) {
    const g = d.google;
    attempt('Gmail draft', () => g.createDraft(r.counterpart?.email, `Following up: ${r.title.split(' | ')[0]}`, `${r.followupMessage}\n\n---\n${recapPlainText(r)}`));
    const mine = r.followups.filter((f) => f.owner === 'you' && f.dueIso);
    if (mine.length) {
      attempt('Calendar', async () => {
        for (const f of mine) await g.reminder(`${shortTask(f.text, f.speaker)} -> ${r.counterpart?.name ?? 'follow-up'}`, new Date(f.dueIso!), f.text);
        return true;
      });
    }
  }
  await Promise.all(tasks);
  return sentTo;
}

interface NudgeRow {
  recapId: string;
  dueAt: number;
}

/** "Price since you discussed it" a day later - persisted, re-armed on boot. */
export class Nudges {
  private rows: NudgeRow[];
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly store: Store,
    private readonly bot: TelegramBot | null,
    private readonly market: MarketProvider,
    private readonly log: (m: string) => void = () => {},
  ) {
    this.rows = store.read<NudgeRow[]>('nudges.json', []);
    for (const r of this.rows) this.arm(r);
  }

  schedule(recap: Recap, delayMs: number): void {
    if (!this.bot) return;
    const row = { recapId: recap.id, dueAt: Date.now() + delayMs };
    this.rows = [...this.rows.filter((r) => r.recapId !== recap.id), row];
    this.store.write('nudges.json', this.rows);
    this.arm(row);
  }

  /** Is the 24 h check still to come for this recap? */
  isScheduled(recapId: string): boolean {
    return this.rows.some((r) => r.recapId === recapId);
  }

  /** "🔕 Skip 24h check": no message for this recap. */
  cancel(recapId: string): boolean {
    const had = this.isScheduled(recapId);
    this.rows = this.rows.filter((r) => r.recapId !== recapId);
    this.store.write('nudges.json', this.rows);
    const t = this.timers.get(recapId);
    if (t) clearTimeout(t);
    this.timers.delete(recapId);
    return had;
  }

  private arm(row: NudgeRow): void {
    const delay = Math.max(1000, row.dueAt - Date.now());
    if (delay > 2_147_000_000) return;
    const t = setTimeout(() => void this.fire(row), delay);
    t.unref?.();
    this.timers.set(row.recapId, t);
  }

  private async fire(row: NudgeRow): Promise<void> {
    this.rows = this.rows.filter((r) => r.recapId !== row.recapId);
    this.store.write('nudges.json', this.rows);
    const recap = this.store.read<Recap | null>(`recaps/${row.recapId}.json`, null);
    if (!recap || !this.bot?.linked) return;
    const quotes = new Map<string, Quote | null>();
    await Promise.all(Object.keys(recap.mentionPrices).map(async (s) => quotes.set(s, await this.market.getQuote(s).catch(() => null))));
    const html = followupHtml(recap, quotes);
    if (html) await this.bot.send(html).catch((e) => this.log(`nudge: ${(e as Error).message}`));
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
  }
}
