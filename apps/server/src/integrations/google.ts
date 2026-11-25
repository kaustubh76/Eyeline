import { fetchJson } from '../http.js';
import { pickNext, type AgendaSource, type Meeting } from './agenda.js';

/**
 * Google Workspace (Calendar + Gmail) over REST with an OAuth refresh token.
 * Scopes: calendar.events, gmail.compose. Drafts are never sent.
 */
export interface GoogleOptions {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
}

export class GoogleWorkspace implements AgendaSource {
  private token: { value: string; exp: number } | null = null;

  constructor(private readonly o: GoogleOptions) {}

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.exp - 60_000) return this.token.value;
    const j = await fetchJson<{ access_token: string; expires_in: number }>('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.o.clientId, client_secret: this.o.clientSecret, refresh_token: this.o.refreshToken, grant_type: 'refresh_token' }),
      timeoutMs: 6000,
      fetchImpl: this.o.fetchImpl,
    });
    this.token = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
    return j.access_token;
  }

  private async api<T>(url: string, init: RequestInit = {}): Promise<T> {
    const token = await this.accessToken();
    return fetchJson<T>(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
      timeoutMs: 8000,
      fetchImpl: this.o.fetchImpl,
    });
  }

  /** The meeting in progress or starting within 3 h, with the first other attendee. */
  async nextMeeting(): Promise<Meeting | null> {
    const now = new Date();
    const params = new URLSearchParams({
      timeMin: new Date(now.getTime() - 30 * 60_000).toISOString(),
      timeMax: new Date(now.getTime() + 180 * 60_000).toISOString(),
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '5',
    });
    const j = await this.api<{
      items?: { id: string; summary?: string; start?: { dateTime?: string }; end?: { dateTime?: string }; attendees?: { email: string; displayName?: string; self?: boolean }[] }[];
    }>(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`);
    const meetings: Meeting[] = (j.items ?? [])
      .filter((e) => e.start?.dateTime)
      .map((e) => {
        const other = (e.attendees ?? []).find((a) => !a.self);
        return {
          id: e.id,
          title: e.summary ?? 'Meeting',
          with: other?.displayName ?? other?.email?.split('@')[0] ?? e.summary ?? 'them',
          start: new Date(e.start!.dateTime!),
          end: e.end?.dateTime ? new Date(e.end.dateTime) : undefined,
          email: other?.email,
        };
      });
    return pickNext(meetings, now);
  }

  /** A 15-minute reminder on the due day (09:00 local), for something you owe. */
  async reminder(title: string, at: Date, details: string): Promise<string | null> {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const end = new Date(at.getTime() + 15 * 60_000);
    const j = await this.api<{ htmlLink?: string }>('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
      method: 'POST',
      body: JSON.stringify({
        summary: title,
        description: details,
        start: { dateTime: at.toISOString(), timeZone: tz },
        end: { dateTime: end.toISOString(), timeZone: tz },
        reminders: { useDefault: true },
      }),
    });
    return j.htmlLink ?? null;
  }

  /** Save a Gmail draft (never sends). */
  async createDraft(to: string | undefined, subject: string, body: string): Promise<string | null> {
    const encodedSubject = `=?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`;
    const mime = [...(to ? [`To: ${to}`] : []), `Subject: ${encodedSubject}`, 'Content-Type: text/plain; charset="UTF-8"', '', body].join('\r\n');
    const j = await this.api<{ id?: string }>('https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
      method: 'POST',
      body: JSON.stringify({ message: { raw: Buffer.from(mime).toString('base64url') } }),
    });
    return j.id ?? null;
  }
}
