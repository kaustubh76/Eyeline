import { waitForEvenAppBridge, type EvenAppBridge } from '@evenrealities/even_hub_sdk';

/**
 * True inside the Even App WebView and the Even Hub simulator, which both
 * inject flutter_inappwebview. In a plain browser `waitForEvenAppBridge()`
 * still resolves (it only waits for page load) and every native call then
 * resolves `undefined` - so we must not trust it there.
 */
export function inEvenHost(): boolean {
  const w = globalThis as unknown as { flutter_inappwebview?: { callHandler?: unknown } };
  return typeof w.flutter_inappwebview?.callHandler === 'function';
}

export async function getBridge(timeoutMs = 8000): Promise<EvenAppBridge | null> {
  if (!inEvenHost()) {
    // Give a late-injected host one beat before deciding this is a browser.
    await new Promise((r) => setTimeout(r, 300));
    if (!inEvenHost()) return null;
  }
  const timeout = new Promise<null>((r) => setTimeout(() => r(null), timeoutMs));
  try {
    return await Promise.race([waitForEvenAppBridge(), timeout]);
  } catch {
    return null;
  }
}

/**
 * Every native call goes through one queue: one call in flight, a hard
 * timeout (a single call can hang ~30 s on BLE), and a small gap between
 * display writes so the glasses' queue keeps up.
 */
export class CallQueue {
  private chain: Promise<unknown> = Promise.resolve();
  private last = 0;

  constructor(
    private readonly gapMs = 110,
    private readonly timeoutMs = 3000,
  ) {}

  run<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
    const job = this.chain.then(async () => {
      const wait = this.last + this.gapMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          fn(),
          new Promise<undefined>((r) => {
            timer = setTimeout(() => {
              console.warn(`EYELINE: ${label} timed out`);
              r(undefined);
            }, this.timeoutMs);
          }),
        ]);
      } catch (e) {
        console.warn(`EYELINE: ${label} failed`, e);
        return undefined;
      } finally {
        if (timer) clearTimeout(timer);
        this.last = Date.now();
      }
    });
    this.chain = job.catch(() => undefined);
    return job;
  }
}

/** Key-value storage that survives app restarts: bridge storage on G2, localStorage in a browser. */
export interface KeyValue {
  get(k: string): Promise<string>;
  set(k: string, v: string): Promise<void>;
}

export function storageFor(bridge: EvenAppBridge | null, queue: CallQueue): KeyValue {
  const local: KeyValue = {
    async get(k) {
      try {
        return localStorage.getItem(`eyeline.${k}`) ?? '';
      } catch {
        return '';
      }
    },
    async set(k, v) {
      try {
        localStorage.setItem(`eyeline.${k}`, v);
      } catch {
        /* storage may be unavailable */
      }
    },
  };
  if (!bridge) return local;
  return {
    async get(k) {
      const v = await queue.run('getLocalStorage', () => bridge.getLocalStorage(`eyeline.${k}`));
      return typeof v === 'string' && v ? v : local.get(k);
    },
    async set(k, v) {
      await local.set(k, v);
      await queue.run('setLocalStorage', () => bridge.setLocalStorage(`eyeline.${k}`, v));
    },
  };
}
