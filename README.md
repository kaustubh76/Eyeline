# EYELINE

**Keep eye contact. Your book, the facts and your follow-ups stay in your line of sight.**

EYELINE is a conversation copilot for people who talk about money for a living — fund managers, BD leads, traders, KOLs — on **Even Realities G2**. You keep looking at the person across the table. When a coin comes up, your position is on the lens. When someone states something checkable, it is checked against live market data. When *you* say "I'll trim half my SOL", one tap does it on a testnet exchange (Hyperliquid, Bybit or Binance). When the meeting ends, the recap is in Telegram and your follow-up to them is one tap away — sent from your own Telegram account.

| ![decision](docs/lens/trim.png) | ![fact check](docs/lens/fact-check.png) | ![recap](docs/lens/recap.png) |
|---|---|---|
| Your own words become a framed decision. Swipe to resize, tap to confirm. | A claim contradicted by **live** data, with its source. | The recap: what happened and what you owe. |

*Real frames from the Even Hub simulator (576×288), captured by `npm run e2e:sim`.*

> Built for **Heads Up** (Even Realities × TVM Ventures × Daos Hub).
> Tracks: **03 · Exchanges & Stocks** (Hyperliquid / Bybit / Binance testnet) + **01 · Messaging** (Telegram) — one flow from a spoken intent to an order to a follow-up DM. Entered for **Best Telegram integration**.

---

## The moment

Every crypto meeting has it: someone mentions a coin, and the other person glances down at their phone to check a price, their position, or a Telegram ping. Eye contact breaks; so does trust. Even's Conversate helps with context you prepared beforehand. In crypto, the context that matters moves *during* the conversation — and the follow-up happens on Telegram, not email.

## What the lens does

**Before** — the brief: who, your note on them, what you still owe them from last time, their last Telegram DM, and your book.

| What happens | What the lens shows |
|---|---|
| *Them:* "Solana looks heavy after this week" | `SOL 68.60 ▼3.3%` · `you LONG 3x +13.0%` · `liq 44.16 \| entry 65.75` (dim: ambient context, no trade buttons) |
| *Them:* "Funding on SOL is negative right now" | `NO: funding is +0.006%/8h` · the quote · `source: Bybit` — verdicts only from real venues |
| *Them:* "Wait, are you still long Solana?" | `Q: your SOL?` · `SOL LONG 3x +13.1%` — the truth, privately, before you answer |
| *Them:* "I'll trim half my SOL too" | `RAHUL: TRIM 50% SOL` · `their trade, nothing to confirm` · `you LONG 3x +13.0%` — told apart **by voice**, so no button |
| *You:* "I'll trim half my SOL into this bounce" | framed `▶ TRIM 50% SOL?` · `12 -> 6` · `reduce-only \| your voice` · `tap trim 50% \| 2x no \| swipe size` |
| *You:* "I'm going long ETH here, stop at 1,610" | framed `▶ OPEN LONG ETH @ 1,656?` · `$100 testnet \| stop 1,610` |
| tap | `SENDING` (1.2 s to cancel with a double tap) → `DONE: BOUGHT 0.06 ETH @ 1,655` · `stop 1,610 set` |
| A message from your desk chat mentions SOL | `TG Alex \| Desk` · the message · `> In a meeting - back in ~20 min` — tap sends it **as you** |
| Conversation ends | `RECAP 18m \| 3 coins` · `1 trade \| 1 call \| 1 NO` · `you owe: deck Thu, intro Aisha Mon` → tap → review → tap: the follow-up DM goes to them |

**After** — the recap lands in Telegram (with a "Send follow-up" button), in `.data/recaps/` as JSON + Markdown, and in Notion/Gmail/Calendar when connected. A day later Telegram tells you what each coin did since you discussed it, and what is still open.

## Read and write: every gesture

Gestures work identically on the G2 temples, the R1 ring and the simulator (which reports every input as the right temple).

| Input | On a framed decision | On an info card | On an empty lens |
|---|---|---|---|
| **Tap** | confirm | save to recap | live: status ping · idle: brief, tap again to start |
| **Double tap** | cancel (within 1.2 s after a confirm: stop it) | hide | system exit dialog (ends the conversation with a recap) |
| **Swipe ▲▼** | change the size (25/33/50/75/100%, $50–$500) or the reply | — | views: Book → Telegram → Brief |
| **Hold** | on a Telegram card: speak your reply, release to finish | in a conversation: bookmark | — |
| **Tap, then hold** | the G2 menu: Start/end · My book · Telegram · Next meeting · Mute 10 min · Cafe demo · My voice | | |

Speech proposes; only a tap acts — and only on the card you actually saw (see Safety).

---

## Try it

### 1. In the terminal, no keys, 60 seconds

```bash
npm install
npm run demo
```

Replays the café meeting through the real pipeline — detection, live prices from real venues, fact checks, card pacing, the confirm checks, the orders (demo book) and the recap. Only speech-to-text is replaced by the script; the terminal prints each lens frame.

### 2. In the Even Hub simulator

```bash
cp .env.example .env        # optional
npm run dev:server          # prints the pairing code and a ready-made glasses URL
npm run dev:glasses         # Vite on :5173
npm run sim                 # Even Hub simulator, pointed at the dev server
```

Pair on the phone screen (server URL + code; the device keeps a token afterwards), then **Start conversation** to talk (local Whisper, no key needed) or pick **Cafe demo** from the glasses menu — the demo waits for *your* taps. `npm run e2e:sim` drives the same flow automatically through the simulator's automation API.

### 3. On G2

Start the server and Vite as above, then `npx evenhub qr --url "<the glasses URL the server printed>"` and scan it in the Even app (developer mode). For a packaged build reachable from anywhere:

```bash
npm run tunnel                                   # https URL via cloudflared
EYELINE_PUBLIC_URL=https://<that-url> npm run pack   # apps/glasses/eyeline.ehpk, whitelist = exact https + wss origins
```

### Configuration

Everything is optional; anything not configured is skipped cleanly and the lens says where things went. `npm run doctor` checks every integration read-only (no orders, no messages) and says what is missing.

| Service | What it does | Setting |
|---|---|---|
| **Hyperliquid** testnet through an **API wallet** | your positions, reduce-only trims, capped opens with a protective stop; tried first when set | `HYPERLIQUID_TESTNET_AGENT_KEY` (the account is looked up from it) |
| **Bybit** testnet **AI sub-account** (Agent Connect OAuth) | the same; the boot self-check detects Bybit's regional block (10024) and moves on | `npm run bybit:login` → `BYBIT_TESTNET_API_KEY/SECRET` |
| **Binance** USD-M futures **testnet / demo trading** | the same | `BINANCE_TESTNET_API_KEY/SECRET` (base auto-detected) |
| Market data: Binance futures → **Bybit** → **Hyperliquid** → Binance spot | prices, 24h change, funding — for cards and verdicts | `MARKET_SOURCES` (no keys) |
| **Telegram bot** | recaps with a one-tap follow-up button, `/book`, `/last`, `/mute`, `/forget`, the 24 h nudge | `TELEGRAM_BOT_TOKEN` (send `/start` once) |
| **Telegram account** (MTProto) | messages from chats you pick on the lens; replies and the follow-up DM sent as you | `TELEGRAM_API_ID/HASH`, `npm run telegram:login`, `TELEGRAM_WATCH` |
| **Local Whisper** (default) · Deepgram · OpenAI | speech-to-text | nothing · `DEEPGRAM_API_KEY` · `OPENAI_API_KEY` |
| **Voice separation** (local speaker model) | tells your voice from theirs once you taught it (menu > **My voice**, 3 lines read aloud) | nothing (`VOICE_ID=0` turns it off) |
| Google Calendar / Gmail · Notion | brief from your calendar, follow-up draft to the attendee, reminders · notes and recap pages | `GOOGLE_*` · `NOTION_*` |
| Local alternatives | notes per coin/person (with Telegram handle), agenda | `data/notes.json`, `data/agenda.json` (see `*.example.json`) |

The first venue whose self-check passes is used (keys valid, orders not blocked); with none, the lens labels the book DEMO. `npm run testnet:seed` opens a small SOL long on that venue so the café demo has a real position to trim.

---

## How it works

```mermaid
flowchart LR
  subgraph G2[Even G2 + R1 / simulator]
    MIC[mic: 16 kHz PCM<br/>+ speakerRole hint] --> APP
    IN[tap / swipe / hold / menu] --> APP
    APP[EYELINE plugin<br/>Even Hub SDK 0.0.16] --> LENS[6 containers<br/>status · frame · title · body · hint]
  end
  APP <-- "WebSocket: role byte + PCM, gestures with card id, lens frames" --> S
  subgraph S[EYELINE server]
    STT[local Whisper / Deepgram] --> KIT
    VOICE[voice track: local speaker model<br/>vs your voiceprint] --> KIT
    KIT["@eyeline/conversation-kit<br/>speaker attribution, detection,<br/>calm card engine, ledger"]
    KIT <--> CTX[market chain with provenance<br/>testnet book: Hyperliquid / Bybit / Binance<br/>fact checker · notes]
    KIT --> ACT[guarded actions: reduce-only / capped opens + stop<br/>Telegram replies as you]
    KIT --> RECAP[recap: Telegram bot + account,<br/>.data, Notion, Gmail, Calendar]
  end
```

- **Deterministic first.** Detection is rule-based (no model in the loop), so a card follows the sentence within the STT latency. It handles decimals, "close half", past tense ("I bought SOL in 2023" never becomes a trade), idioms ("as long as SOL holds"), the coin nearest the verb, and who owes each follow-up.
- **Who is talking: our own voice separation.** G2 doesn't reliably say (its `speakerRole` is an app-side guess; the simulator always sends `unknown`), so EYELINE learns *your* voice once — menu › **My voice**, three trading lines read aloud, each checked on the lens — and a local speaker model (WeSpeaker ResNet34, int8, the same transformers.js runtime as local Whisper) scores speech *while it is spoken*, chunk by chunk, against that voiceprint. Clear verdicts label the sentence (You / Rahul); unsure or mixed ones fall back to the G2 role, then the grammar ("are *you* still long?" is them, "*I'll* trim" is you). **Voice can only veto a trade card, never add one** — a truth table over every G2 role × verdict × sentence kind is in the tests. Measured on 24 synthesized two-person dialogues: trade cards for the *other* person's "I'll trim / I'm going long" fell from 48 to 1, and all 48 of yours were still offered (with local Whisper's own sentence cuts, quick turn changes merged into one sentence are left to the grammar). Method, privacy and every number: [docs/VOICE.md](docs/VOICE.md).
- **Calm card engine.** One card at a time; non-urgent cards wait; per-coin cooldowns; only urgent cards interrupt; what you just said outranks everything except results; decisions withdraw after 30 s (logged as "offered, not confirmed").
- **Pixel-exact lens.** Text is fitted with Even's own firmware glyph table (`@evenrealities/pretext`) to 530 px, using only glyphs verified to render on G2 (`▲▼●▶…`). Each card change is one atomic page rebuild; status changes are one text upgrade; writes are serialized with timeouts and coalesced latest-wins.
- **Truth-first market data.** Venues are tried in order with 2 s timeouts and circuit breakers; every field records its source. Testnet funding is a placeholder and snapshots are stale, so they are marked synthetic and **never produce a NO**. (On the network this was built on, `*.binance.com` is DNS-sinkholed; the chain falls through to Bybit and Hyperliquid without stalling a card.)
- **Sessions survive the network.** A dropped socket (Wi-Fi blip, backgrounded phone, reloaded WebView) keeps the conversation alive for 2 minutes; the same device reconnects with its token and gets its session, card and mic back. If nobody returns, the conversation ends *with* its recap.

## Safety and privacy

- **What you see is what you confirm.** A tap carries the id and revision of the card that was on the lens and how long it had been there; the server executes only if it is the card currently shown, unexpired, and seen for ≥ 400 ms. One card can fill once (its id is the client order id).
- **1.2-second cancel window.** Every order and every Telegram send shows `SENDING … 2x now to cancel` first; opening the G2 menu also cancels.
- **Testnet only, enforced in code.** Every exchange client refuses to sign for any host except its testnet (or demo trading). On Hyperliquid the signature itself names the testnet, so mainnet would reject it even if a request got there, and EYELINE trades through an API wallet, which can place orders but cannot withdraw. On Bybit it trades an AI sub-account authorized through Bybit's own OAuth, which cannot withdraw or touch your main account. Opens are capped per order and per conversation, with a cooldown; trims are reduce-only; every protective stop is confirmed by the venue, and a stop that fails is shown on the lens — never silently dropped.
- **No made-up facts.** NO only with real data for the exact claim; otherwise `??`. The demo's unlock list is labelled DEMO DATA on the lens.
- **No financial advice.** EYELINE shows your own positions, your own notes and public data. It never suggests a trade; it executes the one *you* said, after your tap.
- **Your voice.** Teaching EYELINE your voice starts with a tap that is recorded as consent. What is stored is numbers (three 256-d vectors and their centroid), never audio, in `.data/voice/` on your own server, readable by your user only; delete it from the lens or with `/forget voice`. Other people's voices are scored in memory: each chunk's audio (≤ 3 s) is dropped once scored, and the scores when the conversation ends.
- **Your words, your chats.** The mic is on only during a conversation you start, while you hold to dictate, or while you teach it your voice. Audio is never stored; transcripts are not stored unless `STORE_TRANSCRIPT=1`. Telegram: only chats you pick reach the lens; nothing is sent without a tap; read state is never touched; **message text is never sent to an AI** (Telegram API terms §1.5) — replies come from context-aware defaults computed locally. The API app is registered as "EYELINE (Unofficial)". `/forget` deletes stored recaps.
- **Pairing.** Six-digit code once per device, then a token stored hashed; five wrong codes lock an address out for ten minutes.

## Verify

```bash
npm test          # 188 unit tests: kit 88, glasses 15, server 85 (incl. Hyperliquid's official signing vectors and the voice truth table)
npm run typecheck
npm run e2e       # 15 checks over the real WebSocket protocol, incl. a socket killed mid-conversation and resumed
node apps/server/scripts/e2e.mjs --spawn --whisper   # + real speech through local Whisper (17 checks, macOS)
node apps/server/scripts/e2e.mjs --spawn --voice     # + teach the server a voice on the lens, then tell it from another (27 checks, macOS, all local)
npm run voice:eval   # measures voice separation on synthesized voices, fitted on one set and reported on another (docs/VOICE.md)
npm run e2e:sim   # 11 checks on the real glasses runtime in the Even Hub simulator, with real taps; saves every frame
npm run check:hyperliquid  # keyless: the Hyperliquid testnet recovers our signer from 3 signed actions
```

## Open source: `@eyeline/conversation-kit`

Every Even Hub app that listens to conversations needs the same pipeline. The kit is MIT-licensed and glasses-agnostic:
`DeepgramStt` (utterance assembly, reconnect with replay), `ChunkedStt` (any transcriber: OpenAI, local Whisper), `ScriptedStt`, `VoiceTrack` (voice separation against a voiceprint, with any speaker model), `RoleTimeline`, `detect()`, `CueEngine` (calm display policy, confirm checks, ledger), `layoutCard()` with G2 font metrics, and the glasses↔server protocol types.

## Business

- **Who pays:** people whose job is conversations about money — funds, BD, OTC desks, KOLs. They already pay for terminals, Telegram bots and data.
- **Model:** free core; Pro (~$15/month) for live-position context, Telegram follow-ups and recaps; team plans for funds (shared notes, deal-room recaps); referral revenue on exchange actions where venues allow it.
- **Why now:** Even opened the Hub to third-party apps in 2026 and is pushing Conversate into high-stakes rooms. EYELINE is the crypto vertical: live data, your book, and acting on it — and the kit makes the next vertical cheaper.

## What existed before Nov 23

Nothing in this repository: all code was written during the build week. It uses open-source libraries (`ws`, `vite`, `vitest`, `tsx`, `telegram`/GramJS, `@huggingface/transformers`, `@noble/curves`, `@noble/hashes`, `@msgpack/msgpack`) and Even Realities' packages (`@evenrealities/even_hub_sdk`, `@evenrealities/pretext`, `evenhub-cli`, `evenhub-simulator`). Models, downloaded on first use: Whisper base.en and WeSpeaker ResNet34 (pyannote, `onnx-community/wespeaker-voxceleb-resnet34-LM`, CC-BY-4.0).

## Feature requests for the platforms we used

1. **Even Hub:** change a container's border or visibility without a full page rebuild (so a decision can be framed in one cheap write).
2. **Even Hub:** document what `speakerRole` and the per-frame `direction` tag mean on G2 (and emit them in the simulator), or expose a wearer-speech flag from the mic array — every app that listens to conversations has to tell the wearer apart, and EYELINE had to build its own voice separation to do it.
3. **Even Hub:** let a plugin publish a small persistent tile (e.g. "your book") while not in the foreground.
4. **Bybit:** an endpoint that says whether an account may place orders. Keys, balances and positions read fine for an account in a restricted region; only an order reveals the block (10024).
5. **Telegram:** a Bot API way for a user to grant a bot read/reply access to chosen private chats without Telegram Premium (Business connections need Premium today).

## Limitations

- Voice separation is measured on synthesized voices and tested live in the simulator with a laptop mic; G2's own audio processing may change levels and timbre, so teach EYELINE your voice wearing the glasses. Without a voiceprint, who spoke comes from the G2 role and the grammar.
- Local Whisper adds roughly 1 s after you stop speaking; Deepgram streaming is faster when a key is set.
- On Android, the Even app may suspend backgrounded WebViews; EYELINE resumes the session on return, but nothing reaches the lens while suspended.
- Unlock checks need your own `data/unlocks.json` (same shape as the demo file).
- Bybit refused every order from the account this was built with (regional restriction, 10024); the self-check catches that at boot and EYELINE uses the next venue.

MIT © 2026 Kaushtubh
