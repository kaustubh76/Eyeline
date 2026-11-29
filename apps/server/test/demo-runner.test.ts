import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ScriptedStt, type ToGlasses } from '@eyeline/conversation-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { runDemo, type DemoScript } from '../src/demo.js';
import { Registry } from '../src/registry.js';
import { buildServices, type Services } from '../src/services.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
let s: Services;

beforeAll(async () => {
  const base = loadConfig();
  s = await buildServices(
    {
      ...base,
      dataDir: mkdtempSync(join(tmpdir(), 'eyeline-demo-runner-')),
      forceMock: true,
      market: { ...base.market, offline: true },
      stt: { deepgramKey: undefined, openaiKey: undefined, whisper: false, whisperModel: '' },
      telegram: { ...base.telegram, botToken: undefined, session: undefined },
      google: { clientId: undefined, clientSecret: undefined, refreshToken: undefined },
      notion: { token: undefined, recapDatabaseId: undefined, notesDatabaseId: undefined },
    },
    root,
    () => {},
  );
  await s.ready;
});
afterAll(() => s.nudges.stop());

async function until(fn: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return fn();
}

const script: DemoScript = {
  title: 'test',
  meeting: { with: 'Rahul Mehta', title: 'Coffee w/ Rahul', inMinutes: 2 },
  steps: [
    { at: 1000, speaker: 'other', text: 'Funding on SOL is crazy right now.' },
    { at: 4000, speaker: 'self', text: "I'll trim half my SOL." },
    { at: 8000, end: true },
  ],
};

describe("a meeting in the server's own data folder", () => {
  it('<DATA_DIR>/agenda.json reaches the brief, ahead of the shared data/agenda.json', async () => {
    const start = new Date(Date.now() + 5 * 60_000).toISOString();
    const end = new Date(Date.now() + 65 * 60_000).toISOString();
    s.store.writeText('agenda.json', JSON.stringify({ meetings: [{ title: 'Coffee w/ Rahul', with: 'Rahul Mehta', start, end }] }));
    try {
      expect((await s.agenda.nextMeeting())?.with).toBe('Rahul Mehta');
    } finally {
      s.store.remove('agenda.json');
    }
  });
});

describe('a live conversation says when the mic really starts', () => {
  it('the first real sound puts "mic on: talk now" on the status row, once; silence does not', async () => {
    const msgs: ToGlasses[] = [];
    const w = new Registry(s, 60_000).attach('mic-on', {}, (m) => msgs.push(m));
    expect(await w.start({ scripted: new ScriptedStt(), clock: 'manual' })).toBe(true);
    const said = () => msgs.filter((m) => m.t === 'status' && m.text === 'mic on: talk now').length;
    w.pushAudio(new Uint8Array(3200), 'unknown');
    expect(said()).toBe(0);
    const sound = new Uint8Array(3200);
    new DataView(sound.buffer).setInt16(100, 2000, true);
    w.pushAudio(sound, 'unknown');
    w.pushAudio(sound, 'unknown');
    expect(said()).toBe(1);
    await w.stop();
  });
});

describe('the café replay owns only its own conversation', () => {
  it('ended early, it never feeds or ends the live conversation that follows', async () => {
    const w = new Registry(s, 60_000).attach('demo-runner', {}, () => {});
    const replay = runDemo(w, script, s.market, { realtime: true, speed: 10, autotap: true });
    expect(await until(() => w.live)).toBe(true);
    await w.stop('the wearer closed it');
    // The wearer starts talking for real (a scripted engine here: no speech service in tests).
    expect(await w.start({ scripted: new ScriptedStt(), clock: 'manual' })).toBe(true);
    const live = w.conversation;
    expect(await replay).toBeNull();
    expect(w.live).toBe(true);
    expect(w.conversation).toBe(live);
    expect(w.engine.ledger.transcript).toEqual([]);
    await w.stop();
  });

  it('left alone, it plays to the end and closes its own conversation', async () => {
    const w = new Registry(s, 60_000).attach('demo-runner-2', {}, () => {});
    const recap = await runDemo(w, script, s.market, { realtime: true, speed: 10, autotap: true });
    expect(recap).not.toBeNull();
    expect(w.live).toBe(false);
  });
});
