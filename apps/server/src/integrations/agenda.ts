import { existsSync, readFileSync } from 'node:fs';

/** The meeting EYELINE prepares you for: who, when, and how to reach them. */
export interface Meeting {
  id: string;
  title: string;
  /** The person you are meeting (first attendee who isn't you). */
  with: string;
  start: Date;
  end?: Date;
  email?: string;
  telegram?: string;
}

export interface AgendaSource {
  nextMeeting(): Promise<Meeting | null>;
}

interface AgendaRow {
  title: string;
  with: string;
  start: string;
  end?: string;
  email?: string;
  telegram?: string;
}

/** Pick the meeting in progress, or the next one starting within `withinMin`. */
export function pickNext(meetings: Meeting[], now: Date, withinMin = 180): Meeting | null {
  const t = now.getTime();
  return (
    meetings
      .filter((m) => {
        const start = m.start.getTime();
        const end = m.end?.getTime() ?? start + 60 * 60_000;
        return end >= t && start <= t + withinMin * 60_000 && start >= t - 30 * 60_000;
      })
      .sort((a, b) => a.start.getTime() - b.start.getTime())[0] ?? null
  );
}

/** data/agenda.json - for when Google Calendar isn't connected. */
export class LocalAgenda implements AgendaSource {
  constructor(
    private readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async nextMeeting(): Promise<Meeting | null> {
    if (!existsSync(this.path)) return null;
    const rows = JSON.parse(readFileSync(this.path, 'utf8')) as AgendaRow[] | { meetings: AgendaRow[] };
    const list = Array.isArray(rows) ? rows : rows.meetings;
    const meetings = list.map((r, i) => ({
      id: `local-${i}`,
      title: r.title,
      with: r.with,
      start: new Date(r.start),
      end: r.end ? new Date(r.end) : undefined,
      email: r.email,
      telegram: r.telegram,
    }));
    return pickNext(meetings, this.now());
  }
}

/** First source that has a meeting wins (Google, then the local file). */
export class AgendaChain implements AgendaSource {
  constructor(private readonly sources: AgendaSource[]) {}
  async nextMeeting(): Promise<Meeting | null> {
    for (const s of this.sources) {
      const m = await s.nextMeeting().catch(() => null);
      if (m) return m;
    }
    return null;
  }
}
