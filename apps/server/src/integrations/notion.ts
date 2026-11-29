import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { NotesProvider } from '@eyeline/conversation-kit';
import { fetchJson } from '../http.js';

const NOTION_VERSION = '2022-06-28';

export interface NotionOptions {
  token: string;
  recapDatabaseId?: string;
  notesDatabaseId?: string;
  fetchImpl?: typeof fetch;
}

type RichText = { plain_text?: string }[];

export interface PersonInfo {
  note?: string;
  telegram?: string;
  email?: string;
}

/**
 * Notion: one-line notes per coin/person (Name, Note, optional Telegram and
 * Email columns), and recap pages (Name title + body blocks).
 */
export class Notion {
  constructor(private readonly o: NotionOptions) {}

  private api<T>(path: string, body: unknown): Promise<T> {
    return fetchJson<T>(`https://api.notion.com/v1${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.o.token}`, 'Notion-Version': NOTION_VERSION, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 6000,
      fetchImpl: this.o.fetchImpl,
    });
  }

  async person(query: string): Promise<PersonInfo | null> {
    if (!this.o.notesDatabaseId) return null;
    const j = await this.api<{ results: { properties: Record<string, { rich_text?: RichText; email?: string }> }[] }>(
      `/databases/${this.o.notesDatabaseId}/query`,
      { filter: { property: 'Name', title: { equals: query } }, page_size: 1 },
    );
    const p = j.results[0]?.properties;
    if (!p) return null;
    const text = (k: string) => p[k]?.rich_text?.map((t) => t.plain_text ?? '').join('').trim() || undefined;
    return { note: text('Note'), telegram: text('Telegram'), email: p['Email']?.email ?? text('Email') };
  }

  /** Create a recap page. Returns its URL. */
  async createRecap(title: string, sections: { heading: string; bullets: string[] }[]): Promise<string | null> {
    if (!this.o.recapDatabaseId) return null;
    const children: unknown[] = [];
    for (const s of sections) {
      if (s.bullets.length === 0) continue;
      children.push({ object: 'block', type: 'heading_3', heading_3: { rich_text: [{ type: 'text', text: { content: s.heading } }] } });
      for (const b of s.bullets) {
        children.push({ object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: [{ type: 'text', text: { content: b.slice(0, 1900) } }] } });
      }
    }
    const j = await this.api<{ url?: string }>('/pages', {
      parent: { database_id: this.o.recapDatabaseId },
      properties: { Name: { title: [{ type: 'text', text: { content: title } }] } },
      children: children.slice(0, 95),
    });
    return j.url ?? null;
  }
}

/**
 * Your notes, in this order:
 * 1. Telegram (`/note SOL hold above 230`): kept in the server's data folder
 *    (`<DATA_DIR>/notes.json`), and they win (TG-04);
 * 2. Notion when connected;
 * 3. data/notes.json. Its entries are either a line ("SOL": "your thesis...")
 *    or a person ("Rahul": { "note": "...", "telegram": "@rahul_fund", "email": "..." }).
 * A Telegram note replaces only the note: a person's handle and email stay.
 */
export class NotesSource implements NotesProvider {
  private local: Record<string, PersonInfo> = {};
  private cache = new Map<string, { at: number; v: PersonInfo | null }>();

  constructor(
    private readonly notion: Notion | null,
    localPath: string,
    /** Where Telegram notes live (the server's data folder, not the repo). */
    private readonly telegramPath?: string,
  ) {
    if (existsSync(localPath)) {
      const raw = JSON.parse(readFileSync(localPath, 'utf8')) as Record<string, string | PersonInfo>;
      for (const [k, v] of Object.entries(raw)) {
        if (k.startsWith('_')) continue;
        this.local[k.toLowerCase()] = typeof v === 'string' ? { note: v } : v;
      }
    }
  }

  /** Notes saved from Telegram, keyed by lowercase name. */
  telegramNotes(): Record<string, string> {
    if (!this.telegramPath || !existsSync(this.telegramPath)) return {};
    try {
      const raw = JSON.parse(readFileSync(this.telegramPath, 'utf8')) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].length > 0));
    } catch {
      return {};
    }
  }

  /** `/note <key> <text>`: save (case-insensitive key), or clear with empty text. */
  setNote(key: string, text: string): void {
    if (!this.telegramPath) throw new Error('notes are read-only here');
    const k = key.trim().toLowerCase();
    if (!k) throw new Error('a note needs a name: /note SOL hold above 230');
    const all = this.telegramNotes();
    if (text.trim()) all[k] = text.trim();
    else delete all[k];
    mkdirSync(dirname(this.telegramPath), { recursive: true });
    writeFileSync(this.telegramPath, `${JSON.stringify(all, null, 2)}\n`);
    this.cache.delete(k);
  }

  /** Every note this server can list: Telegram's, then data/notes.json's (Notion is not listed). */
  list(): { key: string; note: string; from: 'Telegram' | 'file' }[] {
    const tg = this.telegramNotes();
    const out: { key: string; note: string; from: 'Telegram' | 'file' }[] = Object.entries(tg).map(([key, note]) => ({ key, note, from: 'Telegram' }));
    for (const [key, p] of Object.entries(this.local)) if (p.note && !(key in tg)) out.push({ key, note: p.note, from: 'file' });
    return out;
  }

  async person(query: string): Promise<PersonInfo | null> {
    const key = query.toLowerCase();
    const tg = this.telegramNotes()[key];
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < 300_000) return tg ? { ...(hit.v ?? {}), note: tg } : hit.v;
    let v: PersonInfo | null = null;
    if (this.notion) v = await this.notion.person(query).catch(() => null);
    v ??= this.local[key] ?? null;
    this.cache.set(key, { at: Date.now(), v });
    return tg ? { ...(v ?? {}), note: tg } : v;
  }

  async lookup(query: string): Promise<string | null> {
    return (await this.person(query))?.note ?? null;
  }
}
