import type { ToGlasses } from '@eyeline/conversation-kit';
import type { Services } from './services.js';
import { Wearer } from './wearer.js';

interface Entry {
  wearer: Wearer;
  /** The socket currently attached (identity only). */
  socket: object | null;
  grace: ReturnType<typeof setTimeout> | null;
}

/**
 * Wearers by device id. A socket that drops (Wi-Fi blip, phone backgrounded,
 * WebView reloaded) leaves its Wearer running for `graceMs`; the device that
 * reconnects with the same id gets its live session, card and mic back. Only
 * when nobody comes back is the conversation ended - with its recap.
 */
export class Registry {
  private entries = new Map<string, Entry>();

  constructor(
    private readonly s: Services,
    private readonly graceMs = 120_000,
  ) {}

  attach(deviceId: string, socket: object, sink: (m: ToGlasses) => void, o: { fresh?: boolean } = {}): Wearer {
    let e = this.entries.get(deviceId);
    if (!e) {
      e = { wearer: new Wearer(deviceId, this.s), socket: null, grace: null };
      this.entries.set(deviceId, e);
    }
    if (e.grace) {
      clearTimeout(e.grace);
      e.grace = null;
      this.s.log(`[${deviceId.slice(0, 6)}] reconnected${e.wearer.live ? ' - session resumed' : ''}`);
    }
    e.socket = socket;
    e.wearer.attach(sink, o);
    return e.wearer;
  }

  detach(deviceId: string, socket: object): void {
    const e = this.entries.get(deviceId);
    if (!e || e.socket !== socket) return; // a newer socket already took over
    e.socket = null;
    e.wearer.detach();
    e.grace = setTimeout(() => void this.expire(deviceId, e), this.graceMs);
    e.grace.unref?.();
  }

  private async expire(deviceId: string, e: Entry): Promise<void> {
    if (e.socket) return;
    if (e.wearer.live) await e.wearer.stop('glasses disconnected').catch(() => undefined);
    e.wearer.dispose();
    if (this.entries.get(deviceId) === e) this.entries.delete(deviceId);
  }

  all(): Wearer[] {
    return [...this.entries.values()].map((e) => e.wearer);
  }

  /** The most recently attached wearer (for Telegram button actions). */
  primary(): Wearer | undefined {
    const live = [...this.entries.values()].filter((e) => e.socket);
    return (live[live.length - 1] ?? [...this.entries.values()].pop())?.wearer;
  }
}
