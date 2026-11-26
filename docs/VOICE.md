# Voice separation: is that you talking, or them?

EYELINE reacts to who said something. Your "I'll trim half my SOL" should offer you a trim. Rahul's "I'll trim half my SOL" is about *his* SOL. A question about your book only needs answering when someone else asks it.

The glasses don't say who is talking. G2's `speakerRole` is documented as an *"App algorithm result; this is not a firmware identity assertion"*, and the simulator always sends `unknown`. So EYELINE tells voices apart itself, on your own machine.

## How it works

1. **Teach it once.** On the glasses: OS menu → **My voice** → tap **teach** (that tap is your consent). Then read three trading lines aloud from the lens. Each line is checked, and a failed check shows the reason on the lens and asks again:

   | Check | Failure shown on the lens |
   |---|---|
   | ≥ 1.5 s of speech | TOO SHORT |
   | louder than −40 dBFS | CAN'T HEAR YOU |
   | ≤ 0.5% clipped | TOO LOUD |
   | ≥ 12 dB above the room | TOO NOISY |
   | the two halves sound alike | ANOTHER VOICE? |
   | it sounds like the lines before | DIDN'T MATCH |

   Three failures store nothing.
2. **The voiceprint** is the average of three 256-number vectors from a local speaker model: WeSpeaker ResNet34, the embedding model pyannote uses, run in int8 through transformers.js, the same runtime as local Whisper. It comes with personal thresholds from leave-one-out on your three lines.
3. **During a conversation** a voice track cuts the audio into chunks at short pauses (at most 3 s) and scores each chunk against your voiceprint in the background. By the time a sentence's transcript arrives, its chunks are usually scored already, so attribution adds no delay. A sentence waits at most 0.8 s for its verdict.
4. **Quick turn changes.** A speech-to-text engine that transcribes whole utterances (local Whisper) waits 600 ms of silence before it ends one, so "I'll trim half my SOL" … *(400 ms)* … "me too" can arrive as a single sentence. The voice track marks where the voice changes inside the utterance (a pause between a stretch that is clearly you and one that is clearly them), and the utterance is cut there before it is transcribed. Each person's sentence is then transcribed and attributed on its own. Deepgram decides its own sentence boundaries, so a merged sentence there is judged "mixed" and left to the grammar.
5. **Each sentence gets a verdict:**
   - **you** if the similarity is ≥ 0.60;
   - **them** if it is ≤ 0.40 (or your personal reject threshold);
   - **unsure** in between;
   - **mixed** if it holds ≥ 0.8 s of each voice.

   Under 1.5 s of speech, both thresholds move 0.05 further apart. Unsure, mixed or missing verdicts fall back to the G2 role and then to the grammar rules ("are *you* still long?" is them, "*I'll* trim" is you), exactly as before.

## The safety rule: voice can only remove a trade card

Trade cards stay gated on the old evidence: the G2 role, else the grammar. Voice adds exactly one thing: when the sentence is **clearly someone else's voice**, there is no trade card.

- Instead you see `RAHUL: TRIM 50% SOL / their trade, nothing to confirm / you LONG 3x +12.9%`. It has no button, and it goes into the recap under *their calls*.
- A decision your own voice confirmed says so: `reduce-only | your voice`.
- A missing, failing or slow model changes nothing.
- A truth table in `packages/conversation-kit/test/voice.test.ts` checks every combination of G2 role × voice verdict × sentence kind (75 cases). Under voice separation, a trade card is only ever offered where the old rules would have offered it too.

## Privacy

- **Your voiceprint:** numbers only (three vectors and their centroid, no audio), in `.data/voice/<device>.json` on your own server, readable by your user only (mode 0600).
  - It is written only after the consent tap, which is recorded with it.
  - Delete it from the lens (My voice → swipe → DELETE), or with `/forget voice` to the Telegram bot.
  - A voiceprint from a different model is ignored, and the lens asks you to teach it again.
- **Other people's voices:** scored in memory. A chunk's audio (≤ 3 s) is dropped as soon as it is scored, and the scores are dropped when the conversation ends. Nothing about anyone else is stored or sent anywhere.
- **Credit:** WeSpeaker ResNet34 (pyannote, `onnx-community/wespeaker-voxceleb-resnet34-LM`), licensed CC-BY-4.0.

## Measured

`npm run voice:eval` regenerates everything below on a Mac. It uses synthesized `say` voices, the real speaker model and local Whisper, and costs nothing. Thresholds are fitted on one set of voices and reported on a held-out set.

Synthesized voices vary less from sentence to sentence than people do, so these numbers are an upper bound. That is why there is an "unsure" band that falls back to grammar, why each voiceprint gets a personal reject threshold, and why `npm run voice:eval -- --enroll a.m4a --enroll b.m4a --enroll c.m4a --wav talk.m4a` scores your own recordings.

### 1. Same voice or not

Each voice is taught with the three lens lines, then scored on other sentences cut to 1–3 s of speech:
- clean;
- with 10 dB noise;
- *far*: −12 dB, room echo and 20 dB noise, as a person across the table;
- through an AAC channel.

Set A (Daniel, Karen, Fred, Rishi) and set B (Moira, Aman, Samantha, Reed) never meet. Your own voice is never scored "far": it reaches the glasses' microphones from a few centimetres.

| set | speech | same voice p5 / median | other voice median / p95 / max | equal error rate |
|---|---|---|---|---|
| A | 1 s | 0.40 / 0.66 | 0.13 / 0.28 / 0.38 | 0.2% |
| A | 1.5 s | 0.49 / 0.74 | 0.14 / 0.29 / 0.36 | 0.0% |
| A | 3 s | 0.59 / 0.83 | 0.18 / 0.31 / 0.35 | 0.0% |
| B | 1 s | 0.36 / 0.63 | 0.09 / 0.24 / 0.43 | 1.8% |
| B | 1.5 s | 0.41 / 0.71 | 0.09 / 0.25 / 0.38 | 1.0% |
| B | 3 s | 0.54 / 0.80 | 0.10 / 0.28 / 0.36 | 0.0% |

With the shipped thresholds (0.60 / 0.40, personal reject from each voiceprint's leave-one-out):

| set | speech | another voice called "you" | your voice called "not you" (a vetoed trade) | unsure → grammar |
|---|---|---|---|---|
| A | 1 s | 0.0% | 0.8% | 9.7% |
| A | 1.5 s | 0.0% | 0.0% | 4.2% |
| A | 3 s | 0.0% | 0.0% | 1.5% |
| B | 1 s | 0.0% | 4.4% | 10.5% |
| B | 1.5 s | 0.0% | 3.5% | 4.6% |
| B | 3 s | 0.0% | 0.0% | 2.5% |

Fitted for ≤ 1% errors either way on ≥ 1.5 s, the thresholds would be: accept ≥ 0.33 and reject ≤ 0.43 on set A, accept ≥ 0.35 and reject ≤ 0.35 on set B. The shipped 0.60 is deliberately stricter: an "unsure" sentence costs nothing, because the grammar still decides it.

Scoring 3 s of speech (int8, two threads) takes about 90 ms on an idle Apple-silicon laptop. With the laptop busy (load average ~25, which is what we had while measuring), it took p50 336 ms and p95 1.8 s. The voice track scores speech while it is being spoken, and a sentence waits at most 0.8 s for its verdict before the grammar decides.

### 2. Two-person conversations

24 dialogues, every ordered pair of voices within a set:
- The other person sits a metre away (−12 dB, echo, 20 dB noise), and turns follow each other after 200–900 ms.
- Each dialogue has *their* "Honestly, I'll trim half my SOL into this bounce." and "I'm going long ETH here, stop at sixteen hundred.", and the same two lines from you.
- Transcripts are perfect, to isolate the voice.

| | trade cards for the other person's lines | your trades offered | sentences right / wrong / left to grammar |
|---|---|---|---|
| grammar only (before) | 48 | 48 of 48 | 0 / 0 / 192 of 192 |
| with voice separation | 1 | 48 of 48 | 186 / 1 / 5 of 192 |

With **local Whisper** instead of perfect transcripts (8 of those dialogues, `npm run voice:eval -- --quick --dialogues-only`):
- Whisper ends an utterance only after 600 ms of silence, so 8 of its 51 sentences held *both* voices: a quick turn change merged into one.
- With voice separation, each utterance is first cut where the voice changes, and each part is transcribed on its own.

| | trade cards for the other person's lines | your trades offered | sentences right / wrong / left to grammar |
|---|---|---|---|
| grammar only (before) | 4 | 11 of 16 | 0 / 0 / 51 of 51 |
| with voice separation | 0 | 12 of 16 | 59 / 0 / 0 of 59 |

The 4 of your trades not offered are transcription errors ("sole", "E-T-H"), which no speaker attribution can fix.

### What this does not show

- **Synthesized voices are easier than people.** They are more consistent between sentences, and sometimes two `say` voices share a synthesizer (Eddy and Reed are one voice in two accents, so they are never paired here).
- **Real rooms and the G2 microphone path** (its own processing and gain) will lower the scores. Teach your voice wearing the glasses, and check it with TEST before a meeting.
- **The remaining error is the very fast turn change.** When one voice starts within ~250 ms of the other stopping, a scored chunk can hold both. The sentence is then judged "mixed" (left to grammar) or, rarely, given to the wrong voice. That is the single wrong trade card in the 24 dialogues above, out of 48.
- **The cut at a voice change needs a chunked engine** (local Whisper, OpenAI). With Deepgram, a merged sentence is left to the grammar.
