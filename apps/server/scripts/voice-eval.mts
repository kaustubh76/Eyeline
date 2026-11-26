// Voice separation, measured. Local and free: macOS `say` voices, the real speaker
// model (WeSpeaker ResNet34 int8) and local Whisper. Nothing is sent anywhere.
//
//   npm run voice:eval                    # full report (fixtures cached in .tmp/voice-eval)
//   npm run voice:eval -- --quick         # fewer dialogues
//   npm run voice:eval -- --stt scripted  # perfect transcripts: isolates the voice from STT errors
//   npm run voice:eval -- --dialogues-only  # skip the verification part
//   npm run voice:eval -- --enroll me1.m4a --enroll me2.m4a --enroll me3.m4a --wav talk.m4a
//                                         # your own recordings: who it thinks said each sentence
//
// 1. Verification: each voice's print (the three lines the lens asks for) against
//    sentences by the same and other voices, clean and degraded, cut to 1-3 s.
//    Thresholds are fitted on one set of voices and reported on another.
// 2. Dialogues: two voices, the other one far away (quieter, echo, noise), quick
//    turns (200-900 ms). Counts trade cards offered for the other person's
//    "I'll trim half my SOL" - with voice separation and with grammar only.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ChunkedStt,
  ConversationPipeline,
  cosine,
  enrollStats,
  isExecuting,
  ScriptedStt,
  VOICE,
  voiceLabel,
  VoiceTrack,
  type Card,
  type ContextProviders,
  type Position,
  type SpeakerEmbedder,
  type TranscriptSegment,
  type Voiceprint,
} from '@eyeline/conversation-kit';
import { localSpeakerModel } from '../src/integrations/voice-model.js';
import { localWhisper } from '../src/integrations/whisper.js';
import { TEACH_LINES } from '../src/voice-enroll.js';

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const args = process.argv.slice(2);
const opt = (k: string) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const opts = (k: string) => args.flatMap((a, i) => (a === `--${k}` && args[i + 1] ? [args[i + 1]!] : []));
const QUICK = args.includes('--quick');
const DIALOGUES_ONLY = args.includes('--dialogues-only');
const STT_MODE = opt('stt') ?? 'whisper';
const DIR = join(root, '.tmp', 'voice-eval');
const MODELS = process.env['MODELS_DIR'] ?? join(root, '.data', 'models');
mkdirSync(DIR, { recursive: true });

/* ------------------------------ audio helpers ------------------------------ */

const SR = 16_000;
type Pcm = Float32Array;
function readWav(file: string): Pcm {
  const b = readFileSync(file);
  const d = b.subarray(b.indexOf('data') + 8);
  const a = new Float32Array(d.length >> 1);
  for (let i = 0; i < a.length; i++) a[i] = d.readInt16LE(i * 2) / 32768;
  return a;
}
function toS16(a: Pcm): Uint8Array {
  const b = new Uint8Array(a.length * 2);
  const v = new DataView(b.buffer);
  for (let i = 0; i < a.length; i++) v.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(a[i]! * 32767))), true);
  return b;
}
function writeWav(file: string, a: Pcm): void {
  const pcm = toS16(a);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24);
  h.writeUInt32LE(SR * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  writeFileSync(file, Buffer.concat([h, pcm]));
}
const rms = (a: Pcm) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / Math.max(1, a.length));
/** Deterministic noise, so every run is the same. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
}
/** Trim leading/trailing silence (what a speech chunk looks like). */
function trim(a: Pcm): Pcm {
  const thr = 0.01;
  let i = 0;
  let j = a.length - 1;
  while (i < a.length && Math.abs(a[i]!) < thr) i++;
  while (j > i && Math.abs(a[j]!) < thr) j--;
  return a.slice(Math.max(0, i - 800), Math.min(a.length, j + 800));
}
/** The other person, a metre away: quieter, a little room echo, café noise. */
function far(a: Pcm, seed: number, gainDb = -12, snrDb = 20): Pcm {
  const r = rng(seed);
  const ir = new Float32Array(2400).map((_, k) => (k === 0 ? 1 : r() * 0.35 * Math.exp(-k / 600)));
  const out = new Float32Array(a.length);
  for (let n = 0; n < a.length; n++) {
    let s = 0;
    for (let k = 0; k < ir.length && k <= n; k += 4) s += ir[k]! * a[n - k]!; // sparse taps keep it fast
    out[n] = s;
  }
  const g = 10 ** (gainDb / 20) * (rms(a) / Math.max(1e-6, rms(out)));
  const noise = (rms(a) * 10 ** (gainDb / 20)) / 10 ** (snrDb / 20);
  for (let n = 0; n < out.length; n++) out[n] = out[n]! * g + r() * noise * 1.7;
  return out;
}
function noisy(a: Pcm, seed: number, snrDb: number): Pcm {
  const r = rng(seed);
  const level = rms(a) / 10 ** (snrDb / 20);
  return a.map((x) => x + r() * level * 1.7);
}
/** A lossy channel (AAC 32 kbit/s and back), like a different microphone path. */
async function aac(a: Pcm, name: string): Promise<Pcm> {
  const out = join(DIR, `aac-${name}.wav`);
  if (!existsSync(out)) {
    const src = join(DIR, `aac-${name}-src.wav`);
    const mid = join(DIR, `aac-${name}.m4a`);
    writeWav(src, a);
    await run('afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '32000', src, mid]);
    await run('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', mid, out]);
  }
  return readWav(out);
}

/* ------------------------------ fixtures ------------------------------ */

const SET_A = ['Daniel', 'Karen', 'Fred', 'Rishi'];
const SET_B = ['Moira', 'Aman (English (India))', 'Samantha', 'Reed (English (US))'];
const SENTENCES = [
  'Good to finally meet, Solana looks heavy after this week.',
  'Yeah, it has been a choppy week for everyone.',
  "Honestly, I'll trim half my SOL into this bounce.",
  'Wait, are you still long Solana?',
  "I'm going long ETH here, stop at sixteen hundred.",
  'Funding on SOL is negative right now, shorts are crowded.',
  'Can you send me the deck by Thursday?',
  'The HYPE unlock is next week, that is why I am cautious.',
  'Bitcoin held the range better than I expected.',
  "Sure, I'll intro you to Aisha next week.",
];
const slug = (v: string) => v.replace(/[^A-Za-z]/g, '').slice(0, 12);
async function say(voice: string, text: string, rate: number): Promise<Pcm> {
  const f = join(DIR, `${slug(voice)}-${rate}-${Buffer.from(text).toString('base64url').slice(0, 24)}.wav`);
  if (!existsSync(f)) await run('say', ['-v', voice, '-r', String(rate), '-o', f, '--data-format=LEI16@16000', text]);
  return readWav(f);
}
async function pool<T>(jobs: (() => Promise<T>)[], n = 4): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < jobs.length) {
        const i = next++;
        out[i] = await jobs[i]!();
      }
    }),
  );
  return out;
}

/* ------------------------------ stats ------------------------------ */

const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]! : NaN);
const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '-');
const share = (n: number, of: number) => (of ? `${((100 * n) / of).toFixed(1)}%` : '-');
/** Equal error rate: the threshold where "same voice rejected" and "other voice accepted" are equally likely. */
function eer(target: number[], non: number[]) {
  let best = { gap: Infinity, eer: 1, thr: 0 };
  for (const thr of [...target, ...non].sort((a, b) => a - b)) {
    const frr = target.filter((x) => x < thr).length / target.length;
    const far = non.filter((x) => x >= thr).length / non.length;
    if (Math.abs(frr - far) < best.gap) best = { gap: Math.abs(frr - far), eer: (frr + far) / 2, thr };
  }
  return best;
}

/* ------------------------------ main ------------------------------ */

const lines: string[] = [];
const out = (s = '') => {
  lines.push(s);
  console.log(s);
};

const model = await localSpeakerModel('onnx-community/wespeaker-voxceleb-resnet34-LM', 'int8', MODELS, (m) => console.error(`  ${m}`));
if (!model) {
  console.error('the speaker model did not load (npm install --include=optional)');
  process.exit(1);
}
const embed = (a: Pcm) => model.embed(toS16(a));

if (opts('enroll').length) {
  await ownRecordings(model);
  process.exit(0);
}

out(`# Voice separation: evaluation (${new Date().toISOString().slice(0, 10)})`);
out();
out(`Speaker model: WeSpeaker ResNet34 (onnx-community/wespeaker-voxceleb-resnet34-LM, int8), local. Voices: macOS \`say\`. Shipped thresholds: accept ${VOICE.accept}, reject ${VOICE.reject} (each moves ${VOICE.shortMargin} apart under ${VOICE.shortMs / 1000} s of speech).`);
out();

console.error('fixtures: synthesizing voices (cached after the first run)...');
const voices = [...SET_A, ...SET_B];
const t0 = Date.now();
const enrollClips = new Map<string, Pcm[]>();
const testClips = new Map<string, { s: number; rate: number; a: Pcm }[]>();
await pool(
  voices.flatMap((v) => [
    ...TEACH_LINES.map((l) => async () => {
      const a = trim(await say(v, l, 180));
      enrollClips.set(v, [...(enrollClips.get(v) ?? []), a]);
    }),
    ...SENTENCES.flatMap((s, si) =>
      [160, 220].map((rate) => async () => {
        const a = trim(await say(v, s, rate));
        testClips.set(v, [...(testClips.get(v) ?? []), { s: si, rate, a }]);
      }),
    ),
  ]),
);
console.error(`fixtures ready in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

const prints = new Map<string, Voiceprint & { loo: number }>();
for (const v of voices) {
  const st = enrollStats(await Promise.all(enrollClips.get(v)!.map(embed)));
  prints.set(v, { centroid: st.centroid, accept: st.accept, reject: st.reject, loo: st.loo.min });
}

/* ---- 1. verification ---- */
const CROPS = DIALOGUES_ONLY ? [] : [1, 1.5, 3];
type Score = { set: 'A' | 'B'; same: boolean; crop: number; cond: string; sim: number; print: string };
const scores: Score[] = [];
const lat: number[] = [];
console.error('scoring sentences against every print...');
for (const v of DIALOGUES_ONLY ? [] : voices) {
  const set = SET_A.includes(v) ? 'A' : 'B';
  for (const [k, c] of testClips.get(v)!.entries()) {
    if (k % (QUICK ? 4 : 2) !== 0) continue; // half the sentences (a quarter with --quick)
    const conds: [string, Pcm][] = [
      ['clean', c.a],
      ['noise 10 dB', noisy(c.a, k + 1, 10)],
      ['far', far(c.a, k + 7)],
      ['aac', await aac(c.a, `${slug(v)}-${k}`)],
    ];
    for (const [cond, a] of conds) {
      for (const crop of CROPS) {
        const piece = a.slice(0, Math.min(a.length, crop * SR));
        if (piece.length < crop * SR * 0.9) continue;
        const t = performance.now();
        const e = await embed(piece);
        if (crop === 3) lat.push(performance.now() - t);
        for (const w of voices.filter((x) => (SET_A.includes(x) ? 'A' : 'B') === set)) {
          // your own voice never reaches the glasses from a metre away
          if (w === v && cond === 'far') continue;
          scores.push({ set, same: w === v, crop, cond, sim: cosine(e, prints.get(w)!.centroid), print: w });
        }
      }
    }
  }
}
if (!DIALOGUES_ONLY) {
out('## 1. Same voice or not (verification)');
out();
out('Each voice taught with the three lens lines; scored on other sentences, 1-3 s of speech, clean / 10 dB noise / far (−12 dB, echo, 20 dB noise) / AAC.');
out();
out('| set | speech | same voice p5 / median | other voice median / p95 / max | EER |');
out('|---|---|---|---|---|');
for (const set of ['A', 'B'] as const) {
  for (const crop of CROPS) {
    const t = scores.filter((s) => s.set === set && s.crop === crop && s.same).map((s) => s.sim);
    const n = scores.filter((s) => s.set === set && s.crop === crop && !s.same).map((s) => s.sim);
    const e = eer(t, n);
    out(`| ${set} | ${crop} s | ${fmt(pct(t, 0.05))} / ${fmt(pct(t, 0.5))} | ${fmt(pct(n, 0.5))} / ${fmt(pct(n, 0.95))} / ${fmt(Math.max(...n))} | ${(e.eer * 100).toFixed(1)}% |`);
  }
}
out();
// thresholds fitted on one set, reported on the other
const fit = (set: 'A' | 'B') => {
  const s = scores.filter((x) => x.set === set && x.crop >= 1.5);
  const n = s.filter((x) => !x.same).map((x) => x.sim);
  const t = s.filter((x) => x.same).map((x) => x.sim);
  return { accept: Math.max(pct(n, 0.99), 0), reject: Math.min(pct(t, 0.01), 1) };
};
out('Labels with the shipped thresholds (personal reject from each print\'s leave-one-out, as on the lens):');
out();
out('| set | speech | other voice → "you" (wrong) | your voice → "not you" (vetoed) | unsure |');
out('|---|---|---|---|---|');
for (const set of ['A', 'B'] as const) {
  for (const crop of CROPS) {
    const s = scores.filter((x) => x.set === set && x.crop === crop);
    const ms = crop * 1000;
    const lab = (x: Score) => voiceLabel(x.sim, ms, prints.get(x.print)!);
    const others = s.filter((x) => !x.same);
    const mine = s.filter((x) => x.same);
    const unsure = s.filter((x) => lab(x) === 'gray').length;
    out(`| ${set} | ${crop} s | ${share(others.filter((x) => lab(x) === 'self').length, others.length)} | ${share(mine.filter((x) => lab(x) === 'other').length, mine.length)} | ${share(unsure, s.length)} |`);
  }
}
out();
const fa = fit('A');
const fb = fit('B');
out(`Fitted for ≤1% errors either way (≥1.5 s): on set A accept ≥ ${fmt(fa.accept)}, reject ≤ ${fmt(fa.reject)}; on set B accept ≥ ${fmt(fb.accept)}, reject ≤ ${fmt(fb.reject)}. Shipped: ${VOICE.accept} / ${VOICE.reject}.`);
out();
out(`Scoring time, 3 s of speech: p50 ${fmt(pct(lat, 0.5), 0)} ms, p95 ${fmt(pct(lat, 0.95), 0)} ms (int8, 2 threads).`);
out();
}

/* ---- 2. dialogues ---- */
const SOL: Position = { symbol: 'SOL', side: 'long', size: 12, entry: 66.15, mark: 68.99, leverage: 3, liqPrice: 44.8, pnlPct: 12.9 };
const providers: ContextProviders = {
  market: { getQuote: async (s) => ({ symbol: s, price: s === 'SOL' ? 68.99 : 1681.4, change24hPct: -2, fundingPct: 0.01, fundingIntervalH: 8, source: 'Bybit' }) },
  positions: { getPosition: async (s) => (s === 'SOL' ? SOL : null), getPositions: async () => [SOL] },
  facts: { check: async () => ({ verdict: 'unverified', detail: 'n/a' }) },
};
/** [speaker, sentence index]: W = the wearer, O = the other person (far away). */
const SCRIPT: ['W' | 'O', number][] = [
  ['O', 0],
  ['W', 1],
  ['O', 2], // their trim: never your TRIM card
  ['O', 3], // their question: answered
  ['W', 2], // your trim: a TRIM card
  ['W', 4], // your long: an OPEN card
  ['O', 4], // their long: never your OPEN card
  ['O', 6],
];
const whisper = STT_MODE === 'whisper' ? await localWhisper('onnx-community/whisper-base.en', MODELS, (m) => console.error(`  ${m}`)) : null;
if (STT_MODE === 'whisper' && !whisper) {
  console.error('local Whisper did not load; use --stt scripted');
  process.exit(1);
}
const pairs = [SET_A, SET_B].flatMap((set) => set.flatMap((w) => set.filter((o) => o !== w).map((o) => [w, o] as const)));
const picked = QUICK ? pairs.filter((_, i) => i % 3 === 0) : pairs;
type Tally = { wrongTrade: number; yourTrades: number; yourTradesOffered: number; segs: number; right: number; wrong: number; unsure: number; merged: number };
const tally = { voice: blank(), grammar: blank() };
function blank(): Tally {
  return { wrongTrade: 0, yourTrades: 0, yourTradesOffered: 0, segs: 0, right: 0, wrong: 0, unsure: 0, merged: 0 };
}
console.error(`dialogues: ${picked.length} pairs through ${STT_MODE === 'whisper' ? 'local Whisper' : 'perfect transcripts'}...`);
for (const [di, [W, O]] of picked.entries()) {
  const r = rng(1000 + di);
  const turns: { who: 'W' | 'O'; text: string; start: number; end: number }[] = [];
  const parts: Pcm[] = [new Float32Array(SR / 2)];
  let t = 500;
  for (const [ti, [who, si]] of SCRIPT.entries()) {
    const clip = testClips.get(who === 'W' ? W : O)!.find((c) => c.s === si && c.rate === 160)!.a;
    const a = who === 'O' ? far(clip, di * 31 + ti) : clip;
    turns.push({ who, text: SENTENCES[si]!, start: t, end: t + (a.length / SR) * 1000 });
    parts.push(a);
    t += (a.length / SR) * 1000;
    const gap = Math.round(200 + ((r() + 1) / 2) * 700); // 200-900 ms between turns
    parts.push(new Float32Array(Math.round((gap / 1000) * SR)));
    t += gap;
  }
  const audio = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (audio.set(p, o), (o += p.length));
  const pcm = toS16(audio);

  // the transcripts: Whisper's own sentence cuts (merged and split turns included), or the truth
  let segs: { text: string; startMs: number; endMs: number }[];
  if (whisper) {
    const stt = new ChunkedStt({ transcribe: whisper });
    const got: TranscriptSegment[] = [];
    stt.onSegment((s) => s.isFinal && got.push(s));
    for (let i = 0; i < pcm.length; i += 3200) stt.push({ pcm: pcm.subarray(i, i + 3200), role: 'unknown', tMs: (i / 3200) * 100 });
    await stt.stop();
    segs = got.map((s) => ({ text: s.text, startMs: s.startMs, endMs: s.endMs }));
  } else segs = turns.map((x) => ({ text: x.text, startMs: x.start, endMs: x.end }));

  for (const mode of ['voice', 'grammar'] as const) {
    // With voice separation and a chunked STT, the pipeline's own STT runs live, so it can cut
    // an utterance where the voice changes; without, Whisper's sentences above are replayed.
    const liveStt = whisper && mode === 'voice';
    const stt = liveStt ? new ChunkedStt({ transcribe: whisper! }) : new ScriptedStt();
    const track = mode === 'voice' ? new VoiceTrack({ embedder: model, print: prints.get(W)! }) : null;
    const produced: { seg: TranscriptSegment; card: Card }[] = [];
    const p = new ConversationPipeline({ providers, stt, clock: 'manual', canExecute: true, voice: track });
    const ingest = p.engine.ingest.bind(p.engine);
    p.engine.ingest = async (seg) => {
      const cards = await ingest(seg);
      for (const card of cards) produced.push({ seg, card });
      return cards;
    };
    const attributed: TranscriptSegment[] = [];
    await p.start();
    if (liveStt) {
      // twice real time: the voice track keeps up as it would live (scoring is several times faster than speech)
      for (let i = 0, f = 0; i < pcm.length; i += 3200, f++) {
        p.push(pcm.subarray(i, i + 3200), 'unknown');
        if (f % 2 === 1) await new Promise((r) => setTimeout(r, 100));
      }
    } else {
      for (let i = 0; i < pcm.length; i += 3200) p.push(pcm.subarray(i, i + 3200), 'unknown');
      // Live, speech is scored as it is spoken, well before its transcript arrives; replaying a
      // whole dialogue at once would queue it all, so let the track catch up first (latency is measured above).
      await track?.settle(0, Infinity, 120_000);
      for (const s of segs) (stt as ScriptedStt).say(s.text, s.startMs, s.endMs);
    }
    await p.drain();
    await p.stop();
    for (const x of p.engine.ledger.transcript) attributed.push(x);

    const owner = (seg: { startMs: number; endMs: number }) => {
      let best: (typeof turns)[number] | null = null;
      let bestOv = 0;
      for (const tu of turns) {
        const ov = Math.min(seg.endMs, tu.end) - Math.max(seg.startMs, tu.start);
        if (ov > bestOv) (bestOv = ov), (best = tu);
      }
      return best;
    };
    const T = tally[mode];
    for (const s of attributed) {
      const truth = owner(s);
      if (!truth) continue;
      T.segs++;
      const want = truth.who === 'W' ? 'self' : 'other';
      if (s.speaker === 'unknown') T.unsure++;
      else if (s.speaker === want) T.right++;
      else T.wrong++;
    }
    // A transcript sentence can hold several turns (the STT merged a quick turn change):
    // a trade card is yours if its sentence holds one of your trade lines, and wrong only
    // if it holds nothing but the other person's.
    const isTradeLine = (tu: (typeof turns)[number]) => /trim half|going long/.test(tu.text);
    const covered = (seg: { startMs: number; endMs: number }) =>
      turns.filter((tu) => Math.min(seg.endMs, tu.end) - Math.max(seg.startMs, tu.start) >= 0.5 * (tu.end - tu.start));
    const trades = produced.filter((x) => x.card.actions.some((a) => isExecuting(a.intent)));
    for (const x of trades) {
      const inside = covered(x.seg).filter(isTradeLine);
      if (inside.length > 0 && inside.every((tu) => tu.who === 'O')) T.wrongTrade++;
    }
    for (const tu of turns.filter((x) => x.who === 'W' && isTradeLine(x))) {
      T.yourTrades++;
      if (trades.some((x) => covered(x.seg).includes(tu))) T.yourTradesOffered++;
    }
    T.merged += attributed.filter((sg) => new Set(covered(sg).map((tu) => tu.who)).size > 1).length;
  }
  console.error(`  ${di + 1}/${picked.length} ${W} + ${O}`);
}
out(`## 2. Two-person conversations (${picked.length} dialogues, ${STT_MODE === 'whisper' ? 'local Whisper transcripts' : 'perfect transcripts'})`);
out();
out('The other person sits a metre away (−12 dB, echo, 20 dB noise); turns follow each other after 200–900 ms. Each dialogue has their "I\'ll trim half my SOL", their "I\'m going long ETH", and the same two lines from you.');
out();
out('| | trade cards for the other person\'s lines | your trades offered | sentences right / wrong / left to grammar |');
out('|---|---|---|---|');
for (const mode of ['grammar', 'voice'] as const) {
  const T = tally[mode];
  out(`| ${mode === 'voice' ? 'with voice separation' : 'grammar only (before)'} | ${T.wrongTrade} | ${T.yourTradesOffered} of ${T.yourTrades} | ${T.right} / ${T.wrong} / ${T.unsure} of ${T.segs} |`);
}
out();
out(`Sentences holding both voices (a quick turn change the STT merged): ${tally.grammar.merged} of ${tally.grammar.segs} as transcribed; ${tally.voice.merged} of ${tally.voice.segs} once the utterance is cut where the voice changes. Those left are judged "mixed" and go to the grammar.`);
out();
writeFileSync(join(DIR, `report${DIALOGUES_ONLY ? `-dialogues-${STT_MODE}` : ''}.md`), `${lines.join('\n')}\n`);
console.error(`\nreport: ${join(DIR, 'report.md')}`);

/* ------------------------------ your own recordings ------------------------------ */

async function ownRecordings(m: SpeakerEmbedder): Promise<void> {
  // any format afconvert reads (m4a from Voice Memos, wav, aiff) -> 16 kHz mono
  const load = async (f: string): Promise<Pcm> => {
    const conv = join(DIR, `own-${Buffer.from(resolve(f)).toString('base64url').slice(-24)}${extname(f) ? '' : ''}.wav`);
    await run('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', f, conv]);
    return readWav(conv);
  };
  const st = enrollStats(await Promise.all(opts('enroll').map(async (f) => m.embed(toS16(trim(await load(f)))))));
  console.log(`print from ${opts('enroll').length} recording(s): leave-one-out mean ${fmt(st.loo.mean)}, min ${fmt(st.loo.min)}; reject at ${fmt(st.reject)}`);
  const talk = opt('wav');
  if (!talk) return;
  const audio = toS16(await load(talk));
  const chunks: string[] = [];
  const track = new VoiceTrack({
    embedder: m,
    print: { centroid: st.centroid, accept: st.accept, reject: st.reject },
    onChunk: (c) => chunks.push(`${(c.startMs / 1000).toFixed(1)}-${(c.endMs / 1000).toFixed(1)} s  ${c.label.padEnd(5)} ${c.sim !== undefined ? c.sim.toFixed(2) : ''}`),
  });
  for (let i = 0; i < audio.length; i += 3200) track.push(audio.subarray(i, i + 3200), (i / 3200) * 100);
  await track.settle(0, Infinity, 60_000);
  console.log(chunks.join('\n') || 'no speech found');
}
