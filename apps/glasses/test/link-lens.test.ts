import type { LensFrame } from '@eyeline/conversation-kit';
import { describe, expect, it } from 'vitest';
import { IDS, Lens, pageFor, type HubLike, type PageSpec } from '../src/lens.js';
import { Link, type SocketLike } from '../src/link.js';

class FakeSocket implements SocketLike {
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = 'blob';
  sent: unknown[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  send(d: unknown) {
    this.sent.push(d);
  }
  close() {
    this.readyState = 3;
    setTimeout(() => this.onclose?.({ code: 1000 }), 0); // like a browser: close fires later
  }
  serverSays(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
}

describe('Link (regression: reconnect loop)', () => {
  it("a replaced socket's late close never tears down the new connection", async () => {
    FakeSocket.all = [];
    const states: string[] = [];
    const link = new Link({ message: () => {}, state: (s) => states.push(s), token: () => {} }, FakeSocket as never);
    link.connect({ url: 'ws://x/ws', deviceId: 'd1', code: '123456' });
    FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.serverSays({ t: 'paired', token: 'tok', deviceId: 'd1', serverVersion: '0.2.0' });
    link.connect({ url: 'ws://x/ws', deviceId: 'd1', token: 'tok' }); // user taps Connect again
    const second = FakeSocket.all[1]!;
    second.open();
    second.serverSays({ t: 'paired', token: 'tok', deviceId: 'd1', serverVersion: '0.2.0' });
    await new Promise((r) => setTimeout(r, 30)); // the first socket's onclose fires now
    expect(link.paired).toBe(true);
    expect(FakeSocket.all).toHaveLength(2); // no third connection scheduled
    const hello = JSON.parse(String(second.sent[0]));
    expect(hello).toMatchObject({ t: 'hello', token: 'tok' });
    expect(hello.code).toBeUndefined(); // the token is tried first
  });

  it('says "fresh" only in the first hello after EYELINE opens, not when reconnecting', () => {
    FakeSocket.all = [];
    const link = new Link({ message: () => {}, state: () => {}, token: () => {} }, FakeSocket as never);
    link.connect({ url: 'ws://x/ws', deviceId: 'd1', code: '123456' });
    const first = FakeSocket.all[0]!;
    first.open();
    expect(JSON.parse(String(first.sent[0]))).toMatchObject({ t: 'hello', fresh: true });
    first.serverSays({ t: 'paired', token: 'tok', deviceId: 'd1', serverVersion: '0.2.0' });
    link.connect({ url: 'ws://x/ws', deviceId: 'd1', token: 'tok' }); // same page, new socket
    const second = FakeSocket.all[1]!;
    second.open();
    expect(JSON.parse(String(second.sent[0]))).toMatchObject({ t: 'hello', fresh: false });
  });

  it('falls back from a refused token to the pairing code once', () => {
    FakeSocket.all = [];
    const tokens: (string | undefined)[] = [];
    const link = new Link({ message: () => {}, state: () => {}, token: (t) => tokens.push(t) }, FakeSocket as never);
    link.connect({ url: 'ws://x/ws', deviceId: 'd1', token: 'old', code: '123456' });
    const first = FakeSocket.all[0]!;
    first.open();
    first.onclose?.({ code: 4003 });
    const retry = FakeSocket.all[1]!;
    retry.open();
    expect(JSON.parse(String(retry.sent[0]))).toMatchObject({ t: 'hello', code: '123456' });
    expect(tokens).toEqual([undefined]);
  });
});

const frame = (over: Partial<LensFrame> = {}): LensFrame => ({ id: 'c1', rev: 0, kind: 'manage', tone: 'decision', title: '▶ TRIM 50% SOL?', body: ['LONG 3x +12.9% | 12 -> 6'], hint: 'tap trim 50% | 2x no', decision: true, ...over });

function fakeHub(delayMs = 5) {
  const ops: { op: string; page?: PageSpec; content?: string }[] = [];
  const hub: HubLike = {
    create: async (page) => (await new Promise((r) => setTimeout(r, delayMs)), ops.push({ op: 'create', page }), true),
    rebuild: async (page) => (await new Promise((r) => setTimeout(r, delayMs)), ops.push({ op: 'rebuild', page }), true),
    upgrade: async (_id, _name, content) => (await new Promise((r) => setTimeout(r, delayMs)), ops.push({ op: 'upgrade', content }), true),
  };
  return { hub, ops };
}

describe('Lens', () => {
  it('draws a decision framed and bright, ambient context dim', () => {
    const decision = pageFor({ status: '● LIVE 2m', frame: frame() }, []);
    const byId = (p: PageSpec, id: number) => p.texts.find((t) => t.id === id)!;
    expect(byId(decision, IDS.frame).border?.width).toBe(2);
    expect(byId(decision, IDS.title).color).toBe(4);
    const ambient = pageFor({ status: '● LIVE 2m', frame: frame({ tone: 'ambient', decision: false }) }, []);
    expect(byId(ambient, IDS.frame).border?.width).toBe(0);
    expect(byId(ambient, IDS.body).color).toBe(2);
    expect(decision.texts.filter((t) => t.capture)).toHaveLength(1);
  });

  it('one rebuild per card, one upgrade per status, latest wins while busy', async () => {
    const { hub, ops } = fakeHub();
    const lens = new Lens(hub, [], () => {});
    await lens.setStatus('EYELINE');
    expect(ops.map((o) => o.op)).toEqual(['create']);
    void lens.setFrame(frame({ id: 'a' }));
    void lens.setFrame(frame({ id: 'b' }));
    await lens.setFrame(frame({ id: 'c' }));
    expect(ops.filter((o) => o.op === 'rebuild').length).toBeLessThanOrEqual(2);
    expect(ops[ops.length - 1]?.page?.texts.find((t) => t.id === IDS.title)?.content).toBe('▶ TRIM 50% SOL?');
    await lens.setStatus('● LIVE 3m');
    expect(ops[ops.length - 1]).toEqual({ op: 'upgrade', content: '● LIVE 3m' });
  });

  it('reports the card on the glasses and how long it has been there', async () => {
    let t = 1000;
    const { hub } = fakeHub(0);
    const lens = new Lens(hub, [], () => {}, () => t);
    await lens.setFrame(frame({ id: 'x', rev: 2 }));
    t = 1900;
    expect(lens.visible()).toEqual({ cardId: 'x', rev: 2, shownForMs: 900 });
    await lens.setFrame(null);
    expect(lens.visible()).toEqual({});
  });

  it('a card write the glasses refused is never reported as shown, even after a status update', async () => {
    // The audit's repro: card e fails to reach the glasses, then the status line changes.
    let t = 1000;
    let failRebuilds = 3;
    const ops: string[] = [];
    const hub: HubLike = {
      create: async () => (ops.push('create'), true),
      rebuild: async (page) => {
        const title = page.texts.find((x) => x.id === IDS.title)?.content;
        if (failRebuilds > 0) return (failRebuilds--, ops.push(`rebuild FAILED ${title}`), false);
        return (ops.push(`rebuild ${title}`), true);
      },
      upgrade: async (_id, _name, content) => (ops.push(`upgrade ${content}`), true),
    };
    const lens = new Lens(hub, [], () => {}, () => t);
    await lens.setFrame(frame({ id: 'd', title: '▶ TRIM 50% SOL?' }));
    expect(lens.visible()).toMatchObject({ cardId: 'd' });
    failRebuilds = Infinity; // the glasses keep refusing card e
    await lens.setFrame(frame({ id: 'e', title: '▶ TRIM 25% SOL?' }));
    await lens.setStatus('● LIVE 3m');
    t = 3000;
    // the glasses still show d: a tap now names d, and the server refuses it as stale for e
    expect(lens.visible()).toMatchObject({ cardId: 'd' });
    expect(ops.filter((o) => o.startsWith('rebuild FAILED')).length).toBe(6); // 3 tries per change
    expect(ops.some((o) => o.startsWith('upgrade'))).toBe(false); // no status-only write while e is pending
    // once the glasses accept it, e is on the lens, timed from that write
    failRebuilds = 0;
    await lens.setStatus('● LIVE 4m');
    t = 3400;
    expect(ops.at(-1)).toBe('rebuild ▶ TRIM 25% SOL?');
    expect(lens.visible()).toEqual({ cardId: 'e', rev: 0, shownForMs: 400 });
  });
});
