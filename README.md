# EYELINE

**Keep eye contact. Your book, your notes and the facts stay in your line of sight.**

EYELINE is a conversation copilot for people who talk about money for a living: fund managers, BD leads, traders, KOLs. It runs on Even Realities G2. You keep looking at the person across the table. When a coin comes up, your position is on the lens. When someone states something you can check, it's checked. When you say "I'll trim half my SOL", one ring tap does it. When the conversation ends, the recap is already in Telegram, Notion and a Gmail draft.

> Built for **Heads Up** (Even Realities × TVM Ventures × Daos Hub).
> Tracks: **04 · AI Assistants & Work** (primary) and **03 · Exchanges & Stocks**. Also entered for **Best Telegram integration**.

---

## The problem

Every crypto meeting has the same moment: someone mentions a coin and the other person glances at their phone to check a price, their position or a Telegram ping. Trust drops the moment eye contact breaks. Even's own Conversate already helps with context you prepare in advance; in crypto the context that matters moves *during* the conversation.

## What it does

**Before:** a five-line brief from Google Calendar, your Notion notes on the person, and your live book.

```
NEXT: Rahul in 2m
note: runs a SOL-focused fund
book: SOL L3 +13%
tap temple: start session
```

**During:** one calm card at a time, never more than five lines. The G2 tags every audio frame as `self` or `other`, so EYELINE knows whose words it is reacting to:

| What was said | What the lens shows |
|---|---|
| *Them:* "Solana looks heavy here" | `SOL 241.30 -2.1%` / `YOU LONG 3x +13.4%` / `liq 168.20 \| entry 231.00` |
| *Them:* "Funding on SOL is negative right now" | `NO: funding is +0.010%` (live Binance data) |
| *Them:* "Are you still long Solana?" | `Q: your SOL?` / `SOL LONG 3x +13.4%`: the truth, privately, before you answer |
| *You:* "I'll trim half my SOL" | `TRIM 50% SOL?` → ring tap → reduce-only order on Binance Futures testnet |
| *You:* "I'm going long ETH here, stop at 3,300" | `CALL: LONG ETH @ 3,413 \| stop 3,300` → tap opens a capped testnet position |
| *Them:* "The HYPE unlock is next week" | checked against your unlock list. EYELINE only says NO when it has data |

**After:** the recap goes to **Telegram**, a **Notion** page and a **Gmail draft**. Follow-ups with dates ("send the deck by Thursday") go into **Google Calendar**. A day later Telegram tells you what happened to every coin you talked about: *"SOL 241.30 → 252.10 (+4.5%) since you discussed it."*

---

## Try it in 60 seconds (no keys, no glasses)

```bash
npm install
npm run demo
```

This replays a scripted café meeting through the real pipeline: detection, card pacing, claim checks, exchange actions and the recap are all real, and only speech-to-text is replaced by the script. The terminal shows exactly what the lens shows, card by card.

## Run it on G2 or in the simulator

```bash
cp .env.example .env            # fill in what you have; everything is optional
npm install
npm run dev:server              # prints the pairing code
npm run dev:glasses             # Vite on :5173
evenhub-simulator http://localhost:5173 --aid <your-mic>   # or: evenhub qr --url http://<LAN-IP>:5173
```

On the phone screen, enter the server URL (`ws://<LAN-IP>:8787/ws`) and the pairing code, then tap **Connect**. Use **Start conversation** for live audio, or **Play café demo** to drive the real glasses through the scripted meeting (handy for recording).

Package for Even Hub: set your server origin in `apps/glasses/app.json` → `npm run pack -w @eyeline/glasses`.

### Gestures

| Input | Action |
|---|---|
| Ring tap | Do what the card offers (trim, open, save) |
| Ring double tap | Hide the card |
| Swipe up | Brief and your book |
| Hold | Bookmark this moment into the recap |
| Temple double tap | Start / end the conversation |

---

## Configuration and tracks

| Service | Track | What it's used for | Env |
|---|---|---|---|
| Claude via **OpenRouter** | 04 | Conversation gist in the recap | `OPENROUTER_API_KEY` |
| **Google Calendar** | 04 | Pre-meeting brief; follow-ups as events | `GOOGLE_*` (helper: `node apps/server/scripts/google-auth.mjs`) |
| **Gmail** | 04 | Recap saved as a draft, never sent | same |
| **Notion** | 04 | Your one-line notes per coin/person; recap pages | `NOTION_*` |
| **Binance** USDⓈ-M Futures | 03 | Live prices and funding (public), your positions and reduce-only orders (**testnet only**) | `BINANCE_TESTNET_*` |
| **Telegram** bot | Special | Recap + 24 h "since you discussed it" follow-up | `TELEGRAM_BOT_TOKEN` (send `/start` once) |
| Deepgram / OpenAI | infra | Speech-to-text (bring your own) | `DEEPGRAM_API_KEY` or `OPENAI_API_KEY` |

Anything not configured is skipped cleanly; the lens recap says where it was sent.

---

## Architecture

```mermaid
flowchart LR
  subgraph G2[Even G2 + R1]
    MIC[4-mic array<br/>PCM + speakerRole] --> APP
    TAP[ring / temple] --> APP
    APP[EYELINE plugin<br/>Even Hub SDK 0.0.16] --> LENS[2 text containers<br/>status + 5-line card]
  end
  APP <-- "WebSocket: role byte + PCM, gestures, cards" --> S
  subgraph S[EYELINE server]
    STT[Deepgram / OpenAI STT] --> KIT
    KIT["@eyeline/conversation-kit<br/>speaker attribution, detection,<br/>calm card engine, ledger"]
    KIT <--> CTX[context: Binance quotes + positions,<br/>fact checker, Notion notes]
    KIT --> EX[actions: reduce-only / capped opens<br/>Binance Futures testnet]
    KIT --> RECAP[recap: Telegram, Notion,<br/>Gmail draft, Calendar, Claude gist]
  end
```

- **Speaker attribution:** the G2 tags each 100 ms frame `self`/`other`. The server keeps a role timeline on the *audio clock* and attributes each transcript segment by majority vote over its time window, so your own calls are never confused with someone else's.
- **Calm card engine:** at most one card; a minimum gap between non-urgent cards; per-coin cooldown; only urgent cards interrupt (a contradicted claim, a question about your position, something you just said); a richer card about a coin suppresses its plain context card.
- **Deterministic first:** detection is rule-based and runs in microseconds, so a card can appear while the sentence is still being finished. The LLM is used only for the recap gist and is optional.

## Safety and privacy

- **Testnet only, enforced in code.** The Binance client throws if its account URL isn't `testnet.binancefuture.com`. Opens are capped (`MAX_NOTIONAL_USD`); trims are `reduceOnly`.
- **Nothing executes without a tap.** Speech only proposes; the ring confirms.
- **No made-up facts.** The checker answers NO only when it has data for the exact thing claimed (live funding, 24 h change, price, your unlock list). Everything else is "unverified".
- **No financial advice.** EYELINE shows your own positions, your own notes and public data. It never recommends a trade.
- **Your own words only.** The mic runs only during a session you start. Audio is streamed to speech-to-text and never stored; the recap contains your conversation summary for you alone, written to your own Telegram/Notion/Gmail.

## Open source: `@eyeline/conversation-kit`

Every Even Hub app that listens to conversations has to build the same pipeline. The kit is glasses-agnostic (a MentraOS adapter is a few lines) and MIT-licensed:

- `DeepgramStt` (streaming), `ChunkedStt` (OpenAI-compatible), `ScriptedStt` (tests/demos)
- `RoleTimeline`: attributes segments to the G2 `speakerRole` on the audio clock
- `detect()`: coins (with ambiguous-word handling: "near", "link", "hype"), numbers, calls, trims, claims, position questions, follow-ups
- `CueEngine`: the calm, one-card-at-a-time display policy, plus a session ledger
- `renderCard()`: ASCII-safe, line- and column-limited output for the G2 firmware font

## Business

- **Who pays:** anyone in crypto whose job is conversations: funds, BD, OTC desks, KOLs. They already pay for Telegram bots, terminals and data.
- **Model:** free core; **Pro ~$15/month** for live-position context, Notion/Google sync and follow-ups; team plans for funds (shared notes, deal-room recaps); referral/broker revenue on exchange actions where venues allow it.
- **Why now:** Even opened the Hub to third-party apps in March 2026 and is pushing Conversate toward high-stakes rooms. EYELINE is the crypto vertical of that, and the kit makes the next vertical cheaper.
- **Path to launch in Even Hub:** one plugin + one hosted server; `evenhub pack` → beta channel → public review.

## Verify

```bash
npm test                         # 42 unit tests: kit, server, glasses input mapping
npm run demo                     # full scripted conversation in the terminal
# live end-to-end over WebSocket:
EYELINE_MOCK=1 PAIR_CODE=123456 PORT=8899 npm run dev:server &
node apps/server/scripts/e2e.mjs ws://localhost:8899/ws 123456   # 10 checks
```

## What existed before Nov 23

Nothing in this repository. All EYELINE code was written during the build week. It depends on open-source libraries (`ws`, `vite`, `vitest`, `tsx`) and the official `@evenrealities/even_hub_sdk`. The demo unlock list in `data/unlocks.demo.json` is clearly labelled demo data.

## Feature requests for the platforms we used

1. **Even Hub:** a Prep Notes API so plugins can feed live context into native Conversate.
2. **Even Hub:** let a plugin publish a small tile on the head-up dashboard (e.g. "your book") while not in the foreground.
3. **Even Hub:** expose `speakerRole` confidence and diarization for more than two speakers in the audio event.
4. **Binance Futures:** an API-key permission scope that allows reduce-only orders only.
5. **Telegram:** a Bot API way for users to grant a bot read access to chosen private chats (today it needs a user session).

## Limitations

- `speakerRole` comes from the glasses' audio algorithm. With the phone mic or a laptop mic in the browser preview, roles are `unknown` and EYELINE treats speech as yours (actions still need a tap). Check role behaviour on real G2 hardware before relying on it.
- Unlock checks need your own `data/unlocks.json` (same shape as the demo file).
- Prices in conversation come from Binance mainnet public data; positions and PnL come from your testnet account.

MIT © 2026 Kaushtubh
