import { fetchJson, HttpError } from '../http.js';

export interface KeyCheck {
  ok: boolean;
  detail: string;
}

/**
 * Read-only check of a Deepgram API key: lists the key's projects. Sends no
 * audio and costs nothing, so `npm run doctor` can run it freely.
 */
export async function checkDeepgramKey(apiKey: string, o: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<KeyCheck> {
  try {
    const r = await fetchJson<{ projects?: unknown[] }>('https://api.deepgram.com/v1/projects', {
      headers: { Authorization: `Token ${apiKey}` },
      timeoutMs: o.timeoutMs ?? 8000,
      fetchImpl: o.fetchImpl,
    });
    const n = r.projects?.length ?? 0;
    return { ok: true, detail: `key OK (${n} project${n === 1 ? '' : 's'})` };
  } catch (e) {
    if (e instanceof HttpError) {
      if (e.status === 401) return { ok: false, detail: 'key rejected (401): check DEEPGRAM_API_KEY' };
      if (e.status === 403) return { ok: false, detail: 'key lacks permission (403)' };
      return { ok: false, detail: `Deepgram answered ${e.status}` };
    }
    return { ok: false, detail: `unreachable: ${(e as Error).message}` };
  }
}
