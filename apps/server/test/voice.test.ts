import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { l2normalize, ScriptedStt, type LensFrame, type SpeakerEmbedder, type ToGlasses } from '@eyeline/conversation-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Registry } from '../src/registry.js';
import { buildServices, type Services, type VoiceService } from '../src/services.js';
import { parseClient } from '../src/validate.js';
import { TEACH_LINES } from '../src/voice-enroll.js';
import { VoicePrints, type StoredVoiceprint } from '../src/voice-store.js';
import type { Wearer } from '../src/wearer.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WEARER_HZ = 150;
const OTHER_HZ = 350;

function tone(hz: number, ms: number, amp = 0.3): Uint8Array {
  const n = Math.round((16_000 * ms) / 1000);
  const b = new Uint8Array(n * 2);
  const v = new DataView(b.buffer);
  for (let i = 0; i < n; i++) v.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * hz * i) / 16_000) * amp * 32767), true);
  return b;
}
const silence = (ms: number) => new Uint8Array(Math.round((16_000 * ms) / 1000) * 2);
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.byteLength, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.byteLength));
  return out;
};

/** Fake speaker model: pitch -> angle (150 Hz and 350 Hz are orthogonal). */
const pitchEmbedder = (): SpeakerEmbedder => ({
  id: 'fake-pitch@test',
  dim: 4,
  async embed(pcm) {
    const n = Math.floor(pcm.byteLength / 2);
    const v = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
    let crossings = 0;
    for (let i = 1; i < n; i++) if (v.getInt16((i - 1) * 2, true) < 0 !== v.getInt16(i * 2, true) < 0) crossings++;
    const theta = ((crossings / 2 / (n / 16_000) - 100) / 400) * Math.PI;
    return l2normalize(Float32Array.from([Math.cos(theta), Math.sin(theta), 0, 0]));
  },
});

let s: Services;
let prints: VoicePrints;

beforeAll(async () => {
  const base = loadConfig();
  s = await buildServices(
    {
      ...base,
      dataDir: mkdtempSync(join(tmpdir(), 'eyeline-voice-')),
      forceMock: true,
      market: { ...base.market, offline: true },
      stt: { deepgramKey: undefined, openaiKey: undefined, whisper: false, whisperModel: '' },
      voice: { ...base.voice, enabled: false }, // never the real model in unit tests
      telegram: { ...base.telegram, botToken: undefined, session: undefined },
      google: { clientId: undefined, clientSecret: undefined, refreshToken: undefined },
      notion: { token: undefined, recapDatabaseId: undefined, notesDatabaseId: undefined },
      binance: { ...base.binance, key: undefined, secret: undefined, cooldownMs: 0 },
    },
    root,
    () => {},
  );
  await s.ready;
  prints = new VoicePrints(s.store);
  const model = pitchEmbedder();
  const fake: VoiceService = { enabled: true, modelId: model.id, prints, load: async () => model, status: () => 'fake model' };
  s.voice = fake;
});
afterAll(() => s.nudges.stop());

function glasses() {
  const msgs: ToGlasses[] = [];
  const frames = () => msgs.filter((m): m is { t: 'frame'; frame: LensFrame | null } => m.t === 'frame').map((m) => m.frame);
  return { msgs, send: (m: ToGlasses) => msgs.push(m), frames, last: () => frames()[frames().length - 1] ?? null, titles: () => frames().map((f) => f?.title ?? '') };
}
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** The wearer's audio, in 100 ms frames, as the glasses send it. */
async function speak(w: Wearer, pcm: Uint8Array) {
  for (let o = 0; o < pcm.byteLength; o += 3200) w.pushAudio(pcm.subarray(o, o + 3200), 'unknown');
  await settle();
}
/** A tap on what is on the lens, after reading it (the dwell and card checks apply). */
async function tap(w: Wearer, g: ReturnType<typeof glasses>) {
  const f = g.last()!;
  await w.input('click', { cardId: f.id, rev: f.rev, shownForMs: 1000 });
  await settle();
}
const line = (hz: number) => cat(silence(600), tone(hz, 3000), silence(1200));

describe('teaching EYELINE your voice', () => {
  it('menu > My voice, tap teach, read three lines: a voiceprint of numbers only, yours alone to read', async () => {
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('voice-1', {}, g.send);
    await settle();
    await w.menu('voice');
    expect(g.last()).toMatchObject({ title: '▶ YOUR VOICE: not set', decision: true });
    expect(g.last()!.hint).toBe('tap teach | 2x close');
    await tap(w, g);
    expect(g.last()!.title).toBe('VOICE 1/3: read aloud');
    expect(g.msgs.some((m) => m.t === 'state' && m.mic === 'enroll')).toBe(true);
    for (let i = 0; i < TEACH_LINES.length; i++) await speak(w, line(WEARER_HZ));
    expect(g.last()!.title).toBe('VOICE SAVED');
    expect(g.last()!.body[0]).toBe('3 lines, 9 s | match 1.00');

    const file = join(s.store.dir, 'voice', 'voice-1.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const rec = JSON.parse(readFileSync(file, 'utf8')) as StoredVoiceprint;
    expect(Object.keys(rec).sort()).toEqual(['accept', 'centroid', 'consentAt', 'createdAt', 'dim', 'lines', 'loo', 'model', 'reject', 'speechMs', 'v'].sort());
    expect(rec.model).toBe('fake-pitch@test');
    expect(rec.lines).toHaveLength(3);
    expect(rec.lines.every((l) => l.length === 4)).toBe(true); // vectors, not audio
    expect(Date.parse(rec.consentAt)).toBeLessThanOrEqual(Date.parse(rec.createdAt));
    expect(g.msgs.filter((m) => m.t === 'state').at(-1)).toMatchObject({ mic: 'off' });
    w.dispose();
  });

  it('a line that is too short, two voices, or a different voice is asked again; three failures store nothing', async () => {
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('voice-2', {}, g.send);
    await settle();
    await w.menu('voice');
    await tap(w, g);
    await speak(w, cat(silence(600), tone(WEARER_HZ, 900), silence(1200)));
    expect(g.last()!.title).toBe('TOO SHORT: line 1 again');
    await speak(w, cat(silence(600), tone(OTHER_HZ, 1500), tone(WEARER_HZ, 1500), silence(1200)));
    expect(g.last()!.title).toBe('ANOTHER VOICE?: line 1 again');
    await speak(w, line(WEARER_HZ)); // line 1 is fine now
    expect(g.last()!.title).toBe('VOICE 2/3: read aloud');
    await speak(w, line(OTHER_HZ)); // someone else reads line 2
    expect(g.last()).toMatchObject({ title: 'VOICE NOT SAVED', body: ["didn't match: was that you? read it again", 'nothing was stored', 'menu > My voice to try again'] });
    expect(prints.record('voice-2')).toBeNull();
    w.dispose();
  });

  it('a double tap cancels: nothing stored, the mic goes off', async () => {
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('voice-3', {}, g.send);
    await settle();
    await w.menu('voice');
    await tap(w, g);
    await speak(w, line(WEARER_HZ));
    await w.input('double_click', {});
    await settle();
    expect(g.last()).toMatchObject({ title: 'VOICE NOT SAVED', body: ['cancelled', 'nothing was stored'] });
    expect(prints.record('voice-3')).toBeNull();
    expect(g.msgs.filter((m) => m.t === 'state').at(-1)).toMatchObject({ mic: 'off' });
    w.dispose();
  });
});

describe('a conversation with your voiceprint', () => {
  async function enrolled(deviceId: string) {
    const model = pitchEmbedder();
    const v = await model.embed(tone(WEARER_HZ, 2000));
    prints.save(deviceId, { v: 1, model: model.id, dim: 4, consentAt: new Date().toISOString(), createdAt: new Date().toISOString(), lines: [Array.from(v)], centroid: Array.from(v), speechMs: 9000, loo: { mean: 1, min: 1 }, accept: 0.6, reject: 0.4 });
  }

  it("their trim is their trade; yours is a decision 'by your voice'; the phone shows who said what", async () => {
    await enrolled('voice-4');
    const stt = new ScriptedStt();
    const makeStt = s.makeStt;
    s.makeStt = async () => stt; // a live (not scripted) session: the voice track runs
    try {
      const reg = new Registry(s, 60_000);
      const g = glasses();
      const w = reg.attach('voice-4', {}, g.send);
      expect(await w.start()).toBe(true);
      expect(g.frames().some((f) => f?.title === 'LISTENING' && f.body.includes('knows your voice'))).toBe(true);

      await speak(w, cat(tone(OTHER_HZ, 2000), silence(600)));
      stt.say("I'll trim half my SOL", 0, 2000);
      await w.drain();
      expect(g.last()).toMatchObject({ title: 'THEM: TRIM 50% SOL', decision: false });
      expect(g.last()!.body[0]).toBe('their trade, nothing to confirm');

      await speak(w, cat(tone(WEARER_HZ, 2000), silence(600)));
      stt.say("I'll trim half my SOL", 2600, 4600);
      await w.drain();
      expect(g.last()).toMatchObject({ title: '▶ TRIM 50% SOL?', decision: true });
      expect(g.last()!.body[1]).toBe('reduce-only | your voice');

      const said = g.msgs.filter((m): m is Extract<ToGlasses, { t: 'transcript' }> => m.t === 'transcript' && m.final);
      expect(said.map((m) => m.label)).toEqual(['Them', 'You']);
      await w.stop();
      w.dispose();
    } finally {
      s.makeStt = makeStt;
    }
  });

  it('menu > My voice when set: TEST shows who it hears; swipe to DELETE, tap deletes', async () => {
    await enrolled('voice-5');
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('voice-5', {}, g.send);
    await settle();
    await w.menu('voice');
    expect(g.last()!.title).toMatch(/^YOUR VOICE: set /);
    expect(g.last()!.hint).toBe('tap test | 2x close | swipe more');
    await tap(w, g); // TEST
    expect(g.last()!.title).toBe('VOICE TEST');
    await speak(w, cat(silence(300), tone(WEARER_HZ, 1500), silence(500)));
    expect(g.last()!.title).toBe('YOU 1.00');
    await speak(w, cat(tone(OTHER_HZ, 1500), silence(500)));
    expect(g.last()).toMatchObject({ title: expect.stringMatching(/^NOT YOU /), body: ['someone else: never your trade', '1.5 s of speech'] });
    await w.input('double_click', {});
    await settle();
    expect(g.last()).toMatchObject({ title: 'VOICE TEST DONE', body: ['1 you | 1 not you | 0 unsure', 'nothing was stored'] });

    await w.menu('voice');
    await w.input('down', {});
    await w.input('down', {});
    expect(g.last()!.title).toBe('DELETE YOUR VOICE?');
    await tap(w, g);
    expect(g.last()!.title).toBe('VOICE DELETED');
    expect(prints.record('voice-5')).toBeNull();
    w.dispose();
  });

  it('a voiceprint from another model is not used; the lens asks to teach it again', async () => {
    prints.save('voice-6', { v: 1, model: 'some-other-model@fp32', dim: 4, consentAt: '', createdAt: new Date().toISOString(), lines: [[1, 0, 0, 0]], centroid: [1, 0, 0, 0], speechMs: 9000, loo: { mean: 1, min: 1 }, accept: 0.6, reject: 0.4 });
    const reg = new Registry(s, 60_000);
    const g = glasses();
    const w = reg.attach('voice-6', {}, g.send);
    await settle();
    await w.menu('voice');
    expect(g.last()).toMatchObject({ title: '▶ YOUR VOICE: teach it again', body: ['the voice model changed', 'numbers only, on your server', '3 lines to read, about 15 s'] });
    w.dispose();
  });

  it('forgetting: every voiceprint on the server goes', () => {
    prints.save('voice-7', { v: 1, model: 'm', dim: 1, consentAt: '', createdAt: '', lines: [[1]], centroid: [1], speechMs: 1, loo: { mean: 1, min: 1 }, accept: 0.6, reject: 0.4 });
    expect(prints.count()).toBeGreaterThan(0);
    const n = prints.removeAll();
    expect(n).toBeGreaterThan(0);
    expect(prints.count()).toBe(0);
  });

  it('the glasses may open My voice from the menu or the phone', () => {
    expect(parseClient('{"t":"menu","item":"voice"}')).toEqual({ t: 'menu', item: 'voice' });
  });
});
