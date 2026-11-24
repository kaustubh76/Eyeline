/**
 * Google Workspace (Calendar + Gmail) over plain REST with an OAuth refresh
 * token. Scopes needed: calendar.events, gmail.compose.
 */
export interface GoogleOptions {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
}

export interface CalendarEvent {
  id: string;
  summary: string;
  start: Date;
  attendees: string[];
  description?: string;
  location?: string;
}

export class GoogleWorkspace {
  private token: { value: string; exp: number } | null = null;
  private readonly f: typeof fetch;

  constructor(private readonly o: GoogleOptions) {
    this.f = o.fetchImpl ?? fetch;
  }

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.exp - 60_000) return this.token.value;
    const res = await this.f('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.o.clientId,
        client_secret: this.o.clientSecret,
        refresh_token: this.o.refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    if (!res.ok) throw new Error(`Google token ${res.status}`);
    const j = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
    return j.access_token;
  }

  private async api<T>(url: string, init: RequestInit = {}): Promise<T> {
    const token = await this.accessToken();
    const res = await this.f(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`Google ${new URL(url).pathname} ${res.status}`);
    return (await res.json()) as T;
  }

  /** Next meeting starting within `withinMin` minutes (or in progress). */
  async nextMeeting(withinMin = 180): Promise<CalendarEvent | null> {
    const now = new Date();
    const params = new URLSearchParams({
      timeMin: new Date(now.getTime() - 30 * 60_000).toISOString(),
      timeMax: new Date(now.getTime() + withinMin * 60_000).toISOString(),
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '5',
    });
    const j = await this.api<{
      items?: { id: string; summary?: string; start?: { dateTime?: string; date?: string }; attendees?: { email: string; displayName?: string; self?: boolean }[]; description?: string; location?: string }[];
    }>(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`);
    const ev = (j.items ?? []).find((e) => e.start?.dateTime);
    if (!ev) return null;
    return {
      id: ev.id,
      summary: ev.summary ?? 'Meeting',
      start: new Date(ev.start!.dateTime!),
      attendees: (ev.attendees ?? []).filter((a) => !a.self).map((a) => a.displayName ?? a.email),
      description: ev.description,
      location: ev.location,
    };
  }

  /** Create a calendar entry from natural language ("Send deck to Rahul Thursday"). */
  async quickAdd(text: string): Promise<string | null> {
    const j = await this.api<{ htmlLink?: string }>(
      `https://www.googleapis.com/calendar/v3/calendars/primary/events/quickAdd?text=${encodeURIComponent(text)}`,
      { method: 'POST' },
    );
    return j.htmlLink ?? null;
  }

  /** Save a Gmail draft (never sends). */
  async createDraft(to: string | undefined, subject: string, body: string): Promise<string | null> {
    const mime = [
      to ? `To: ${to}` : '',
      `Subject: ${subject}`,
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      body,
    ]
      .filter((l, i) => l !== '' || i > 1)
      .join('\r\n');
    const raw = Buffer.from(mime).toString('base64url');
    const j = await this.api<{ id?: string }>('https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
      method: 'POST',
      body: JSON.stringify({ message: { raw } }),
    });
    return j.id ?? null;
  }
}
