import { fmtPct, statusCard, type Card, type NotesProvider, type PositionProvider } from '@eyeline/conversation-kit';
import type { CalendarEvent, GoogleWorkspace } from './integrations/google.js';

/**
 * The 20 seconds before a meeting: who, your notes on them, and your book,
 * in five lines.
 */
export async function buildBrief(
  deps: { google: GoogleWorkspace | null; notes: NotesProvider; positions: PositionProvider },
  nowMs: number,
  override?: CalendarEvent,
): Promise<{ card: Card; meeting: CalendarEvent | null }> {
  const meeting = override ?? (deps.google ? await deps.google.nextMeeting().catch(() => null) : null);
  const positions = await deps.positions.getPositions().catch(() => []);

  const lines: string[] = [];
  let title = 'NO MEETING SOON';
  if (meeting) {
    const inMin = Math.round((meeting.start.getTime() - Date.now()) / 60_000);
    const who = meeting.attendees[0] ?? meeting.summary;
    title = `NEXT: ${who} ${inMin >= 0 ? `in ${inMin}m` : 'now'}`;
    const firstName = who.split(/[\s@]/)[0] ?? who;
    const note = (await deps.notes.lookup(firstName).catch(() => null)) ?? (await deps.notes.lookup(who).catch(() => null));
    if (note) lines.push(`note: ${note}`);
    else if (meeting.summary && meeting.summary !== who) lines.push(meeting.summary);
  }
  if (positions.length === 0) {
    lines.push('book: flat');
  } else {
    const top = [...positions].sort((a, b) => b.size * b.mark - a.size * a.mark).slice(0, 2);
    lines.push(`book: ${top.map((p) => `${p.symbol} ${p.side === 'long' ? 'L' : 'S'}${p.leverage ?? ''} ${fmtPct(p.pnlPct, 0)}`).join(' | ')}`);
  }
  lines.push('tap temple: start session');
  return { card: statusCard(title, lines, nowMs, 60), meeting };
}
