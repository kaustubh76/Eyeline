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
  log: (m: string) => void;
}

export function recapButtons(r: Recap, canSendFollowup: boolean): InlineButton[][] {
  const rows: InlineButton[][] = [];
  if (canSendFollowup && r.counterpart?.telegram) rows.push([{ text: `Send follow-up to ${r.counterpart.name.split(' ')[0]}`, data: `fu:${r.id}` }]);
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
  if (d.bot?.linked) attempt('Telegram', () => d.bot!.send(recapTelegramHtml(r), recapButtons(r, d.canSendFollowup)));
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
