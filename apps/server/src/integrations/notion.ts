import { existsSync, readFileSync } from 'node:fs';
import type { NotesProvider } from '@eyeline/conversation-kit';

const NOTION_VERSION = '2022-06-28';

export interface NotionOptions {
  token: string;
  recapDatabaseId?: string;
  notesDatabaseId?: string;
  fetchImpl?: typeof fetch;
}

type RichText = { plain_text?: string }[];

/**
 * Notion: reads one-line notes (your own prep notes per coin/person) and
 * writes the post-conversation recap as a page.
 *
 * Notes DB shape:  Name (title) = "SOL" / "Rahul",  Note (rich text) = one line.
 * Recap DB shape:  Name (title). Body is written as blocks.
 */
export class Notion {
  private readonly f: typeof fetch;
  constructor(private readonly o: NotionOptions) {
    this.f = o.fetchImpl ?? fetch;
  }

  private async api<T>(path: string, body: unknown): Promise<T> {
    const res = await this.f(`https://api.notion.com/v1${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.o.token}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Notion ${path} ${res.status}`);
    return (await res.json()) as T;
  }

  async lookup(query: string): Promise<string | null> {
    if (!this.o.notesDatabaseId) return null;
    const j = await this.api<{ results: { properties: Record<string, { rich_text?: RichText }> }[] }>(
      `/databases/${this.o.notesDatabaseId}/query`,
      { filter: { property: 'Name', title: { equals: query } }, page_size: 1 },
    );
    const note = j.results[0]?.properties['Note']?.rich_text?.map((t) => t.plain_text ?? '').join('');
    return note && note.trim() ? note.trim() : null;
  }

  /** Create a recap page. Returns its URL. */
  async createRecap(title: string, sections: { heading: string; bullets: string[] }[]): Promise<string | null> {
    if (!this.o.recapDatabaseId) return null;
    const children: unknown[] = [];
    for (const s of sections) {
      if (s.bullets.length === 0) continue;
      children.push({ object: 'block', type: 'heading_3', heading_3: { rich_text: [{ type: 'text', text: { content: s.heading } }] } });
      for (const b of s.bullets) {
        children.push({
          object: 'block',
          type: 'bulleted_list_item',
          bulleted_list_item: { rich_text: [{ type: 'text', text: { content: b.slice(0, 1900) } }] },
        });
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

/** Notes from Notion when connected, otherwise from data/notes.json. */
export class NotesSource implements NotesProvider {
  private local: Record<string, string> = {};
  constructor(private readonly notion: Notion | null, localPath: string) {
    if (existsSync(localPath)) {
      const raw = JSON.parse(readFileSync(localPath, 'utf8')) as Record<string, string>;
      for (const [k, v] of Object.entries(raw)) if (!k.startsWith('_')) this.local[k.toLowerCase()] = v;
    }
  }

  async lookup(query: string): Promise<string | null> {
    if (this.notion) {
      const hit = await this.notion.lookup(query).catch(() => null);
      if (hit) return hit;
    }
    return this.local[query.toLowerCase()] ?? null;
  }
}
