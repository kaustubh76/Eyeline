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

/**
 * Offset of a server's clock from ours (server minus local, ms), from the
 * fastest of up to `samples` round trips. The midpoint estimate is only as good
 * as the round trip is symmetric, and the first request of a process pays the
 * TLS handshake on the way out: on a cold start that alone skewed it by 1.5 s,
 * enough for exchanges to reject signed requests as "from the future".
 */
export async function clockOffset(serverMs: () => Promise<number>, o: { samples?: number; goodRttMs?: number; now?: () => number } = {}): Promise<number> {
  const { samples = 3, goodRttMs = 150, now = Date.now } = o;
  let best: { rtt: number; offset: number } | undefined;
  for (let i = 0; i < samples && !(best && best.rtt <= goodRttMs); i++) {
    const t0 = now();
    const server = await serverMs();
    const t1 = now();
    if (Number.isFinite(server) && server > 0 && (!best || t1 - t0 < best.rtt)) best = { rtt: t1 - t0, offset: Math.round(server - (t0 + t1) / 2) };
  }
  return best?.offset ?? 0;
}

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
