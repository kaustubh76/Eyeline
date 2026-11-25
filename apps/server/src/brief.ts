import { fmtPct, fmtPrice, nextCardId, shortDate, type Card, type Position, type PositionProvider } from '@eyeline/conversation-kit';
import type { AgendaSource, Meeting } from './integrations/agenda.js';
import type { NotesSource } from './integrations/notion.js';
import type { TelegramUser } from './integrations/telegram-user.js';
import { shortTask, type Counterpart, type Recap } from './recap.js';

export interface BriefDeps {
  agenda: AgendaSource | null;
  notes: NotesSource;
  positions: PositionProvider;
  recaps: () => Recap[];
  telegram?: TelegramUser | null;
}

const first = (n: string) => n.split(/[\s@]/)[0] ?? n;

export function bookLine(positions: Position[]): string {
  if (positions.length === 0) return 'book: flat';
  const top = [...positions].sort((a, b) => b.size * b.mark - a.size * a.mark).slice(0, 2);
  return `book: ${top.map((p) => `${p.symbol} ${p.side === 'long' ? 'L' : 'S'}${p.leverage ?? ''} ${fmtPct(p.pnlPct, 0)}`).join(' | ')}`;
}

/** Who you are meeting, with what your notes and Telegram know about them. */
export async function resolveCounterpart(m: Meeting | null, deps: Pick<BriefDeps, 'notes' | 'telegram'>): Promise<Counterpart | undefined> {
  if (!m) return undefined;
  const info = (await deps.notes.person(first(m.with)).catch(() => null)) ?? (await deps.notes.person(m.with).catch(() => null));
  return { name: m.with, email: m.email ?? info?.email, telegram: m.telegram ?? info?.telegram };
}

/** Open follow-ups you owe this person, from the last recap with them. */
export function owedFromLastMeeting(recaps: Recap[], name: string): { tasks: string[]; when: string } | null {
  const want = first(name).toLowerCase();
  const last = [...recaps].reverse().find((r) => r.counterpart && first(r.counterpart.name).toLowerCase() === want);
  if (!last) return null;
  const tasks = last.followups.filter((f) => f.owner === 'you').map((f) => shortTask(f.text, f.speaker ?? 'self'));
  return tasks.length ? { tasks, when: shortDate(new Date(last.startedAt)) } : null;
}

/**
 * The 20 seconds before a meeting: who, your note on them, what you still
 * owe them from last time, their last DM, and your book - in five lines.
 */
export async function buildBrief(deps: BriefDeps, nowMs: number, override?: Meeting): Promise<{ card: Card; meeting: Meeting | null; counterpart?: Counterpart }> {
  const meeting = override ?? (deps.agenda ? await deps.agenda.nextMeeting().catch(() => null) : null);
  const [positions, counterpart] = await Promise.all([deps.positions.getPositions().catch(() => []), resolveCounterpart(meeting, deps)]);

  const lines: string[] = [];
  let title = 'NO MEETING SOON';
  if (meeting && counterpart) {
    const inMin = Math.round((meeting.start.getTime() - Date.now()) / 60_000);
    title = inMin > 0 ? `NEXT: ${first(counterpart.name)} in ${inMin}m` : `NOW: ${first(counterpart.name)}`;
    const note = (await deps.notes.lookup(first(counterpart.name)).catch(() => null)) ?? (await deps.notes.lookup(counterpart.name).catch(() => null));
    if (note) lines.push(`note: ${note}`);
    const owed = owedFromLastMeeting(deps.recaps(), counterpart.name);
    if (owed) lines.push(`you owe: ${owed.tasks.join(', ')} (${owed.when})`);
    if (deps.telegram?.ready && counterpart.telegram) {
      const peer = await deps.telegram.resolvePeer(counterpart.telegram);
      const last = peer ? await deps.telegram.lastFrom(peer.id) : null;
      if (last) lines.push(`TG: "${last.text.replace(/\s+/g, ' ').slice(0, 40)}"`);
    }
    if (!note && meeting.title && meeting.title !== counterpart.name) lines.unshift(meeting.title);
  }
  lines.push(bookLine(positions));

  const card: Card = {
    id: nextCardId('brief'),
    rev: 0,
    kind: 'brief',
    tone: 'attention',
    priority: 60,
    entityKey: 'brief',
    title,
    lines: lines.slice(-3).length === lines.length ? lines : [...lines.slice(0, 2), lines[lines.length - 1]!],
    actions: [
      { gesture: 'click', label: 'start', intent: { type: 'custom', name: 'start' } },
      { gesture: 'double_click', label: 'close', intent: { type: 'dismiss' } },
    ],
    createdAtMs: nowMs,
    sticky: true,
    expiresAtMs: nowMs + 45_000,
  };
  return { card, meeting, counterpart };
}

/** Swipe view: your positions with live PnL. */
export function bookCard(positions: Position[], venueLabel: string, nowMs: number): Card {
  const total = positions.reduce((a, p) => a + (p.unrealizedPnl ?? 0), 0);
  const lines = positions.length
    ? [...positions]
        .sort((a, b) => b.size * b.mark - a.size * a.mark)
        .slice(0, 2)
        .map((p) => `${p.symbol} ${p.side === 'long' ? 'L' : 'S'}${p.leverage ?? ''}x ${fmtPct(p.pnlPct)}${p.liqPrice ? ` | liq ${fmtPrice(p.liqPrice)}` : ''}`)
    : ['no open positions'];
  if (positions.length) lines.push(`uPnL ${total >= 0 ? '+' : '-'}$${Math.abs(total).toFixed(0)}${positions.length > 2 ? ` | +${positions.length - 2} more` : ''}`);
  return {
    id: nextCardId('book'),
    rev: 0,
    kind: 'view',
    tone: 'ambient',
    priority: 50,
    entityKey: 'view:book',
    title: `BOOK | ${venueLabel}`,
    lines,
    actions: [{ gesture: 'double_click', label: 'close', intent: { type: 'dismiss' } }],
    createdAtMs: nowMs,
  };
}
