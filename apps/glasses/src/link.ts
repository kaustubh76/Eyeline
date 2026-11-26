import type { FromGlasses, ToGlasses } from '@eyeline/conversation-kit/protocol';

export type LinkState = 'offline' | 'connecting' | 'paired' | 'wrong code' | 'locked out';

export interface LinkCreds {
  url: string;
  deviceId: string;
  token?: string;
  code?: string;
  host?: 'g2' | 'browser';
}

/** The subset of WebSocket we use, so tests can inject a fake. */
export interface SocketLike {
  readyState: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(d: string | ArrayBufferLike | ArrayBufferView): void;
  close(code?: number): void;
}
export type SocketCtor = new (url: string) => SocketLike;

const OPEN = 1;

/**
 * The glasses' line to the server. Events from a socket that has already been
 * replaced are ignored (the old onclose can no longer tear down the new
 * connection - the reconnect loop this replaces), reconnects back off with
 * jitter, and the device token is tried before the pairing code.
 */
export class Link {
  private ws: SocketLike | null = null;
  private want = false;
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private creds: LinkCreds | null = null;
  private usedToken = false;
  /** Paired at least once since this page loaded: later hellos are reconnects, not a reopened app. */
  private pairedOnce = false;
  paired = false;

  constructor(
    private readonly on: {
      message: (m: ToGlasses) => void;
      state: (s: LinkState) => void;
      /** Persist a token issued at pairing (or clear it when refused). */
      token: (token: string | undefined) => void;
    },
    private readonly Socket: SocketCtor = WebSocket as unknown as SocketCtor,
  ) {}

  connect(creds: LinkCreds): void {
    this.creds = creds;
    this.want = true;
    this.retry = 0;
    this.open();
  }

  disconnect(): void {
    this.want = false;
    this.dropSocket();
    this.on.state('offline');
  }

  private dropSocket(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    const old = this.ws;
    this.ws = null; // first: its events are now stale
    this.paired = false;
    try {
      old?.close();
    } catch {
      /* ignore */
    }
  }

  private open(): void {
    const creds = this.creds;
    if (!creds) return;
    this.dropSocket();
    this.on.state('connecting');
    let ws: SocketLike;
    try {
      ws = new this.Socket(creds.url);
    } catch {
      this.schedule();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      if (ws !== this.ws) return;
      this.usedToken = Boolean(creds.token);
      this.sendRaw(ws, {
        t: 'hello',
        deviceId: creds.deviceId,
        token: creds.token,
        code: creds.token ? undefined : creds.code,
        app: { version: '0.2.0', host: creds.host ?? 'browser' },
        fresh: !this.pairedOnce,
      });
      this.heartbeat = setInterval(() => this.send({ t: 'ping' }), 20_000);
    };
    ws.onmessage = (ev) => {
      if (ws !== this.ws || typeof ev.data !== 'string') return;
      let m: ToGlasses;
      try {
        m = JSON.parse(ev.data) as ToGlasses;
      } catch {
        return;
      }
      if (m.t === 'paired') {
        this.paired = true;
        this.pairedOnce = true;
        this.retry = 0;
        this.on.token(m.token);
        this.on.state('paired');
      }
      this.on.message(m);
    };
    ws.onerror = () => undefined;
    ws.onclose = (ev) => {
      if (ws !== this.ws) return; // stale socket: ignore
      this.ws = null;
      this.paired = false;
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = null;
      if (ev.code === 4003 && this.usedToken && creds.code) {
        // the token was refused (server reset): fall back to the pairing code once
        creds.token = undefined;
        this.on.token(undefined);
        this.open();
        return;
      }
      if (ev.code === 4003) {
        creds.token = undefined;
        this.on.token(undefined);
        this.on.state('wrong code');
        return;
      }
      if (ev.code === 4029) {
        this.on.state('locked out');
        return;
      }
      this.on.state('offline');
      this.schedule();
    };
  }

  private schedule(): void {
    if (!this.want || this.timer) return;
    const delay = Math.min(15_000, 500 * 2 ** this.retry++) * (0.75 + Math.random() * 0.5);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.want) this.open();
    }, delay);
  }

  private sendRaw(ws: SocketLike, m: FromGlasses): void {
    if (ws.readyState === OPEN) ws.send(JSON.stringify(m));
  }

  send(m: FromGlasses): void {
    if (this.ws && this.paired) this.sendRaw(this.ws, m);
  }

  sendBinary(bytes: Uint8Array): void {
    if (this.ws && this.paired && this.ws.readyState === OPEN) this.ws.send(bytes);
  }
}
