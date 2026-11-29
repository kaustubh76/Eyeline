/**
 * Spoken time hints ("by Thursday", "next week", "in 3 days") -> dates.
 * Used for fact-check windows ("the unlock is next week") and follow-up
 * reminders ("I'll send the deck by Thursday").
 */

const DAY = 86_400_000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Matches the time hints we understand; shared with detection. */
export const WHEN_RE =
  /\b(today|tonight|tomorrow|this week|next week|this month|next month|end of (the )?(day|week|month)|eod|eow|(on |by |next |this )?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)|in \d+ (days?|weeks?))\b/;

/** Translate a spoken time hint into a [from, to] window (epoch ms) around `now`. */
export function windowFor(when: string | undefined, now: Date): [number, number] {
  const t = now.getTime();
  const w = (when ?? '').toLowerCase().replace(/\bend of the\b/, 'end of');
  if (!w) return [t, t + 30 * DAY];
  if (w.includes('today') || w.includes('tonight') || w.includes('eod') || w.includes('end of day')) return [t, t + DAY];
  if (w.includes('tomorrow')) return [t + 0.5 * DAY, t + 2 * DAY];
  if (w.includes('next week')) return [t + 4 * DAY, t + 15 * DAY];
  if (w.includes('this week') || w.includes('eow') || w.includes('end of week')) return [t, t + 8 * DAY];
  if (w.includes('next month')) return [t + 25 * DAY, t + 65 * DAY];
  if (w.includes('this month') || w.includes('end of month')) return [t, t + 31 * DAY];
  const inN = /in (\d+) (day|week)/.exec(w);
  if (inN) {
    const n = Number(inN[1]) * (inN[2] === 'week' ? 7 : 1);
    return [t + (n - 1.5) * DAY, t + (n + 1.5) * DAY];
  }
  const wd = WEEKDAYS.findIndex((d) => w.includes(d));
  if (wd >= 0) {
    const diff = (wd - now.getDay() + 7) % 7 || 7;
    return [t + (diff - 1) * DAY, t + (diff + 1) * DAY];
  }
  return [t, t + 30 * DAY];
}

function at9(d: Date): Date {
  const out = new Date(d);
  out.setHours(9, 0, 0, 0);
  return out;
}

/**
 * The day a follow-up is due, at 09:00 local time, or null when the hint
 * names no day we can resolve. "by Thursday" said on a Thursday means next
 * Thursday; "this Thursday" said on a Thursday means today.
 */
export function resolveDue(when: string | undefined, now: Date): Date | null {
  const w = (when ?? '').toLowerCase().trim().replace(/\bend of the\b/, 'end of');
  if (!w) return null;
  const plus = (days: number) => at9(new Date(now.getTime() + days * DAY));
  if (w.includes('today') || w.includes('tonight') || w.includes('eod') || w.includes('end of day')) return plus(0);
  if (w.includes('tomorrow')) return plus(1);
  if (w.includes('this week') || w.includes('eow') || w.includes('end of week')) {
    return plus((5 - now.getDay() + 7) % 7); // Friday
  }
  if (w.includes('next week')) return plus(((1 - now.getDay() + 7) % 7 || 7)); // next Monday
  if (w.includes('end of month') || w.includes('this month')) {
    return at9(new Date(now.getFullYear(), now.getMonth() + 1, 0));
  }
  if (w.includes('next month')) return at9(new Date(now.getFullYear(), now.getMonth() + 1, 1));
  const inN = /in (\d+) (day|week)/.exec(w);
  if (inN) return plus(Number(inN[1]) * (inN[2] === 'week' ? 7 : 1));
  const wd = WEEKDAYS.findIndex((d) => w.includes(d));
  if (wd >= 0) {
    const thisWeek = /\bthis\b/.test(w);
    let diff = (wd - now.getDay() + 7) % 7;
    if (diff === 0 && !thisWeek) diff = 7;
    if (/\bnext\b/.test(w) && diff < 7) diff += diff <= 2 ? 7 : 0;
    return plus(diff);
  }
  return null;
}

/** "Thu 27 Nov" style label for a due date. */
export function shortDate(d: Date): string {
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}
