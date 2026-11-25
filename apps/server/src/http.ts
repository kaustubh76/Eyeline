/** fetch with a hard timeout and JSON parsing; every outbound call goes through this. */
export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

export interface FetchJsonOptions extends RequestInit {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function fetchJson<T>(url: string, o: FetchJsonOptions = {}): Promise<T> {
  const { timeoutMs = 5000, fetchImpl = fetch, ...init } = o;
  const res = await fetchImpl(url, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body: unknown = undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const msg = typeof body === 'object' && body && 'msg' in body ? String((body as { msg: unknown }).msg) : `${res.status}`;
    throw new HttpError(`${new URL(url).host}${new URL(url).pathname}: ${msg}`, res.status, body);
  }
  return body as T;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Resolve within `ms` or reject; for bridging calls that may hang. */
export function withTimeout<T>(p: Promise<T>, ms: number, label = 'operation'): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, reject) => {
      t = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    }),
  ]);
}
