import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ScriptedStt, type LensFrame, type ToGlasses } from '@eyeline/conversation-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Registry } from '../src/registry.js';
import { buildServices, type Services } from '../src/services.js';
import type { Wearer } from '../src/wearer.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
let s: Services;

beforeAll(async () => {
  const base = loadConfig();
  s = await buildServices(
    {
      ...base,
      dataDir: mkdtempSync(join(tmpdir(), 'eyeline-session-')),
      forceMock: true,
      market: { ...base.market, offline: true },
      stt: { deepgramKey: undefined, openaiKey: undefined, whisper: false, whisperModel: '' },
      telegram: { ...base.telegram, botToken: undefined, session: undefined },
      google: { clientId: undefined, clientSecret: undefined, refreshToken: undefined },
      notion: { token: undefined, recapDatabaseId: undefined, notesDatabaseId: undefined },
      binance: { ...base.binance, key: undefined, secret: undefined, cooldownMs: 0 },
    },
    root,
    () => {},
  );
  await s.ready;
});
afterAll(() => s.nudges.stop());

function glasses() {
  const msgs: ToGlasses[] = [];
  const frames = () => msgs.filter((m): m is { t: 'frame'; frame: LensFrame | null } => m.t === 'frame').map((m) => m.frame);
  return { msgs, send: (m: ToGlasses) => msgs.push(m), frames, last: () => frames()[frames().length - 1] ?? null };
}

async function liveSession(w: Wearer) {
  const stt = new ScriptedStt();
  expect(await w.start({ scripted: stt, clock: 'manual', demo: true })).toBe(true);
  return stt;
}

describe('Wearer + Registry', () => {
  it('a dropped socket keeps the conversation; the same device gets it back', async () => {
    const reg = new Registry(s, 60_000);
    const a = glasses();
    const sockA = {};
    const w = reg.attach('device-1', sockA, a.send);
    const stt = await liveSession(w);
    stt.say("I'll trim half my SOL into this bounce.", 0, 2000, 'self');
    await w.drain();
    const card = a.last()!;
    expect(card.title).toBe('▶ TRIM 50% SOL?');

    reg.detach('device-1', sockA); // Wi-Fi blip
    const b = glasses();
    const again = reg.attach('device-1', {}, b.send);
    expect(again).toBe(w);
    expect(w.live).toBe(true);
    expect(b.last()?.id).toBe(card.id); // the same decision is back on the lens
    expect(b.msgs.some((m) => m.t === 'state' && m.session === 'live')).toBe(true);
    await w.stop();
    w.dispose();
  });

  it('a stale or too-fast tap never executes; the right tap does, after the cancel window', async () => {
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('device-2', {}, g.send);
    const stt = await liveSession(w);
    stt.say("I'll trim half my SOL.", 0, 1500, 'self');
    await w.drain();
    const card = g.last()!;
    await w.input('click', { cardId: 'some-older-card', rev: 0, shownForMs: 2000 });
    expect(g.last()?.id).toBe(card.id);
    await w.input('click', { cardId: card.id, rev: card.rev, shownForMs: 100 });
    expect(g.last()?.id).toBe(card.id);
    await w.input('click', { cardId: card.id, rev: card.rev, shownForMs: 1200 });
    expect(g.last()?.title).toMatch(/^DONE: SOLD 6 SOL @/);
    const recap = await w.stop();
    expect(recap?.actions).toHaveLength(1);
    w.dispose();
  });

  it('a double tap inside the cancel window sends nothing', async () => {
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('device-3', {}, g.send);
    const stt = await liveSession(w);
    stt.say("I'm going long ETH here, stop at 1,500.", 0, 2000, 'self');
    await w.drain();
    const card = g.last()!;
    const pending = w.input('click', { cardId: card.id, rev: card.rev, shownForMs: 1500 });
    await new Promise((r) => setTimeout(r, 200));
    expect(g.last()?.title).toMatch(/^SENDING LONG ETH/);
    await w.input('double_click', {});
    await pending;
    expect(g.last()?.title).toBe('CANCELLED');
    const recap = await w.stop();
    expect(recap?.actions).toHaveLength(0);
    w.dispose();
  });

  it('nobody coming back ends the conversation once, with its recap saved', async () => {
    const reg = new Registry(s, 50);
    const g = glasses();
    const sock = {};
    const w = reg.attach('device-4', sock, g.send);
    const stt = await liveSession(w);
    stt.say('Are you still long Solana?', 0, 1500, 'other');
    await w.drain();
    const before = s.recaps.length;
    reg.detach('device-4', sock);
    await new Promise((r) => setTimeout(r, 400));
    expect(w.live).toBe(false);
    expect(s.recaps.length).toBe(before + 1);
    const recap = s.recaps[s.recaps.length - 1]!;
    expect(s.store.list('recaps')).toEqual(expect.arrayContaining([`${recap.id}.json`, `${recap.id}.md`]));
    expect(reg.all()).not.toContain(w);
  });

  it('reopening EYELINE on the glasses shows the brief again; a reconnect does not', async () => {
    const reg = new Registry(s, 60_000);
    const first = glasses();
    const sock = {};
    const w = reg.attach('device-6', sock, first.send, { fresh: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(first.last()?.kind).toBe('brief');
    w.engine.dismiss(); // the brief went away; the lens is empty

    reg.detach('device-6', sock); // Wi-Fi blip: same page, reconnecting
    const blip = glasses();
    const blipSock = {};
    reg.attach('device-6', blipSock, blip.send, { fresh: false });
    await new Promise((r) => setTimeout(r, 50));
    expect(blip.frames().every((f) => f === null)).toBe(true);

    reg.detach('device-6', blipSock); // the wearer closes EYELINE and opens it again
    const reopened = glasses();
    reg.attach('device-6', {}, reopened.send, { fresh: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(reopened.last()?.kind).toBe('brief');
    w.dispose();
  });

  it('a slow brief on connect never covers a conversation that started meanwhile', async () => {
    const agenda = s.agenda;
    const original = agenda.nextMeeting;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    agenda.nextMeeting = async () => {
      if (++calls === 1) await held; // only the greeting's brief is slow (venue positions, calendar...)
      return original.call(agenda);
    };
    try {
      const reg = new Registry(s, 60_000);
      const g = glasses();
      const w = reg.attach('device-slow-brief', {}, g.send, { fresh: true });
      await liveSession(w); // the wearer starts talking before the brief is ready
      const during = g.last()?.title;
      expect(during).toBeTruthy();
      release();
      await new Promise((r) => setTimeout(r, 50));
      expect(g.last()?.title).toBe(during);
      expect(g.frames().some((f) => f?.kind === 'brief')).toBe(false);
      await w.stop();
      w.dispose();
    } finally {
      agenda.nextMeeting = original;
    }
  });

  it('every gesture gets visible feedback, even with nothing on the lens', async () => {
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('device-5', {}, g.send);
    await liveSession(w);
    w.engine.dismiss();
    const n = g.msgs.length;
    await w.input('click', {});
    expect(g.msgs.slice(n).some((m) => m.t === 'status' && m.text.startsWith('● LIVE'))).toBe(true);
    await w.stop();
    w.dispose();
  });
});
