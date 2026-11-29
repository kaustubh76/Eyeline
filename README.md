![EYELINE](https://raw.githubusercontent.com/kaustubh76/Eyeline/main/docs/brand/eyeline-logo.png)

**Earn the funding spread across five exchanges and never lose one leg of the hedge, from your glasses, even mid-meeting.**

EYELINE is a cross-exchange funding desk and a conversation copilot for crypto professionals on **Even Realities G2**.

- **The desk:** it watches funding on **Binance, Bybit, OKX, Hyperliquid and Deribit**, prices every pair after fees and slippage, opens both legs with one tap, and interrupts you when one leg of a hedge nears its own liquidation while the other leg sits safe. Single-venue tools cannot see that moment.
- **The copilot:** in the room it keeps your eyes on the person. Your position, live fact checks and your own trades are one glance and one tap away, and the follow-up goes out on Telegram as you.

| ![leg guard](docs/lens/guard.png) | ![pair decision](docs/lens/pair.png) | ![both legs trimmed](docs/lens/guard-done.png) |
|---|---|---|
| **The leg guard:** one leg is 7% from its liquidation while the other is in profit. One tap trims **both**. | A framed two-leg decision. Swipe for size; both venues are named. | Both legs trimmed together: the hedge stays a hedge. |
| ![decision](docs/lens/trim.png) | ![fact check](docs/lens/fact-check.png) | ![recap](docs/lens/recap.png) |
| In a meeting, your own words become a framed decision. | A claim contradicted by **live** data, with its source. | The recap: what happened and what you owe. |
| ![journal](docs/lens/journal.png) | ![pinned on Base](docs/lens/journal-pinned.png) | |
| A tap on the Desk view opens the journal: today's entries, how many are pinned, the wallet. | One more tap pins it on Base Sepolia: block, entries, fee. | |

*Real frames from the Even Hub simulator (576×288), captured by `node apps/glasses/scripts/sim-desk.mjs` and `npm run e2e:sim`. The guard frame comes from the desk demo's scripted price shock, and the lens labels it DEMO PRICE. The journal frames pin the simulator's throwaway journal with a separate demo wallet, never the journal's own.*

> Built for **Heads Up** (Even Realities × TVM Ventures × Daos Hub).
> Tracks: **03 · Exchanges & Stocks** (funding board across Binance, Bybit, OKX and Deribit, Coinbase's derivatives venue, plus Hyperliquid; legs on testnets or paper twins against live books) + **01 · Messaging** (Telegram: desk alerts, `/desk`, `/carry`, `/journal`, `/proof`, the $5 pilot in Stars, recaps and follow-ups sent as you). Entered for **Best Telegram integration**.
> **The business case: [docs/BUSINESS.md](docs/BUSINESS.md)** (eight decisions, revenue, proof, hard questions).

---

## The desk

Market-neutral carry is crypto's most durable trading income: short the perp where funding is highest, long it where funding is lowest, and collect the difference. Careful operators net roughly 8–15% APR. The edge lives across venues that pay funding on different clocks: Hyperliquid every hour, Binance, Bybit and OKX every 4 or 8 hours per coin, Deribit continuously. The people who run it spend their days in meetings. Money leaks in three places:

- **A flip noticed late:** you pay funding instead of earning it.
- **One leg liquidated while its hedge is fine:** margin is siloed per exchange.
- **One leg filled, the other not**, when acting from a phone.

| Moment | The lens | One tap |
|---|---|---|
| A carry clears the bar: net ≥ 15% APR over a 7-day hold after fees, slippage and entry basis; breakeven ≤ 72 h; the 24 h settled spread confirms it | `SOL CARRY +26% APR NET` · `short Bybit +0.031%/8h \| long HL -0.004%/8h` · `gross 31% \| breakeven 19h \| 24h paid 28%` | brings up the framed decision |
| You decide (tap, or say "put on the SOL carry, 200 a leg") | framed `▶ OPEN SOL CARRY $200/LEG?` · `short Deribit testnet \| long HL testnet` | `SENDING 2 LEGS` (1.2 s to cancel), then `DONE: SOL PAIR OPEN` with both fills and the entry basis |
| A leg nears its own liquidation (attention < 15%; **< 8% interrupts, even mid-meeting**) | framed `▶ SOL SHORT LEG 7% FROM LIQ` · the leg's venue, liquidation, mark · `HL leg +$48, safe` | trims **both** legs 25% (swipe: 50%, close), so the hedge stays a hedge |
| The carry flips (predicted < −5% APR, or negative for 2 settlements) | framed `SOL CARRY FLIPPED -6% APR` · `held 2d \| net +$37` | unwinds both legs |
| Swipe on an empty lens | `DESK 3 pairs \| +$12.40 today` · one line per pair, nearest to liquidation first | — |

**Both legs or none.** The thinner leg goes first. If the second leg fails, the first is unwound at once. If the unwind fails too, `UNHEDGED` goes to the lens and Telegram, never silently. Funding is booked from each venue's **settled** funding history, so the numbers are what the venues actually paid.

**Where legs trade.** Real legs go to the Hyperliquid testnet (API wallet) and the Deribit testnet. Every other venue trades on a **paper twin** that fills by walking that venue's live public order book at its taker fee. Venues that don't answer from your network are shown as down and routed around, never circumvented.

**The live paper desk.** Since 2026-11-26 07:00 UTC the engine has run one fixed rule (top carries that clear the bar, $1,000/leg, held until a flip or the guard), and every event is journaled.
- **Day one:** it picked **stock perps** between Binance and Bybit, among them SK Hynix. Track 03 is literally Exchanges & Stocks.
- **That night it lived the problem EYELINE exists for.** EVAA fell by a third, and the guard went urgent at 02:56 UTC. In the 03:10 five-minute candle, Bybit's mark crossed the long leg's liquidation price while its hedge was fine.
- **Nobody was there to tap,** and the experiment's code didn't yet act on its own rule. We fixed that and booked the loss.

`npm run desk:run -- --status` shows it; the full record, with both fixes disclosed, is in [docs/BUSINESS.md](docs/BUSINESS.md) section 7.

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
| *You:* "I'll trim half my SOL into this bounce" | framed `▶ TRIM 50% SOL?` · `LONG 3x +13.0% \| 12 -> 6` · `reduce-only \| your voice` · `within rules` · `tap trim 50% \| 2x no \| swipe size` |
| *You:* "I'm going long ETH here, stop at 1,610" | framed `▶ OPEN LONG ETH @ 1,656?` · `$100 testnet \| stop 1,610` · `now: flat` · `within rules` |
| tap | `SENDING` (1.2 s to cancel with a double tap) → `DONE: BOUGHT 0.06 ETH @ 1,655` · `stop 1,610 set` |
| A message from your desk chat mentions SOL | `TG Alex \| Desk` · the message · `> In a meeting - back in ~20 min` — tap sends it **as you** |
| Conversation ends | `RECAP 18m \| 3 coins` · `1 trade \| 1 call \| 1 NO` · `you owe: deck Thu, intro Aisha Mon` → tap → review → tap: the follow-up DM goes to them |

**After** — the recap lands in Telegram (with a "Send follow-up" button), in `.data/recaps/` as JSON + Markdown, and in Notion/Gmail/Calendar when connected. A day later Telegram tells you what each coin did since you discussed it, and what is still open.

**In Telegram:**
- `/note SOL hold above 230` saves a note the lens shows the next time SOL comes up; a note on a person shows in the brief. Telegram notes win over Notion. `/notes` lists them, and `/note SOL` alone clears one.
- `/brief` shows the brief card, `/recap` the last recap with its buttons, `/last` its title and gist, `/book` size, entry, mark, PnL and liq, and `/help` the list. Telegram's command menu lists every command, the Desk's first.
- Every recap has **✅ Follow-ups done** and **🔕 Skip 24h check**. Done keeps your open follow-ups out of the next day's price check; Skip cancels that check.

## Read and write: every gesture

Gestures work identically on the G2 temples, the R1 ring and the simulator (which reports every input as the right temple).

| Input | On a framed decision | On an info card | On an empty lens |
|---|---|---|---|
| **Tap** | confirm | save to recap | live: status ping · idle: brief, tap again to start |
| **Double tap** | cancel (within 1.2 s after a confirm: stop it) | hide | system exit dialog (ends the conversation with a recap) |
| **Swipe ▲▼** | change the size (25/33/50/75/100%, $50–$500 per order, $100–$500 per leg) or the reply | views: Book → Desk → Telegram → Brief | views: Book → Desk → Telegram → Brief |
| **Hold** | on a Telegram card: speak your reply, release to finish | in a conversation: bookmark | — |
| **Tap, then hold** | the G2 menu: Start/end · My book · Telegram · Next meeting · Mute 10 min · Cafe demo · My voice · My desk · Desk demo | | |

Speech proposes; only a tap acts — and only on the card you actually saw (see Safety).

---

## Try it

### 1. In the terminal, no keys, 60 seconds

```bash
npm install
npm run demo
```

Replays the café meeting through the real pipeline — detection, live prices from real venues, fact checks, card pacing, the confirm checks, the orders (demo book) and the recap. Only speech-to-text is replaced by the script; the terminal prints each lens frame. `npm run demo` runs on a throwaway data folder (unless you set `DATA_DIR`), so your journal and recaps are never touched, and delivers the recap nowhere unless you run `npm run demo -- --deliver`. It opens on the meeting brief (`NEXT: Rahul in 2m`).

```bash
npm run desk                     # the live funding board across 5 venues and the best carries (read-only, no keys)
npm run desk:run -- --status     # the paper desk: pairs, funding booked, fees, net, distance to liquidation
npm run journal:verify           # the decision journal's hash chain, day by day
```

### 2. In the Even Hub simulator

```bash
cp .env.example .env        # optional
npm run dev:server          # prints the pairing code and a ready-made glasses URL
npm run dev:glasses         # Vite on :5173
npm run sim                 # Even Hub simulator, pointed at the dev server
```

Pair on the phone screen (server URL + code; the device keeps a token afterwards), then **Start conversation** to talk (local Whisper, no key needed) or pick **Cafe demo** from the glasses menu — the demo waits for *your* taps. **Desk demo** opens a pair, then a scripted price shock (labelled DEMO on the lens) walks the short leg to 7% from liquidation so the guard fires; it waits for your taps too. `npm run e2e:sim` and `node apps/glasses/scripts/sim-desk.mjs` drive both flows automatically through the simulator's automation API.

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
| **Hyperliquid paper** (a **mainnet** API wallet, read-only) | your real account shown read-only; every tap fills on paper against the live mainnet book (`HL paper` on the lens); never signs | `HYPERLIQUID_API_WALLET_PRIVATE_KEY`, or just `HYPERLIQUID_MAINNET_ACCOUNT` |
| **Bybit** testnet **AI sub-account** (Agent Connect OAuth) | the same; the boot self-check detects Bybit's regional block (10024) and moves on | `npm run bybit:login` → `BYBIT_TESTNET_API_KEY/SECRET` |
| **Binance** USD-M futures **testnet / demo trading** | the same | `BINANCE_TESTNET_API_KEY/SECRET` (base auto-detected) |
| Market data: Binance futures → **Bybit** → **Hyperliquid** → Binance spot | prices, 24h change, funding — for cards and verdicts | `MARKET_SOURCES` (no keys) |
| **Desk board**: Binance, Bybit, OKX, Hyperliquid, Deribit | funding, prices and books for the carry engine; unreachable venues shown as down | nothing (public data); `DESK_LEG_USD` (200), `DESK_MAX_LEG_USD` (500), `DESK_OFF=1` |
| **Deribit testnet** (Coinbase's derivatives venue) | real desk legs on linear USDC perpetuals | `DERIBIT_TESTNET_CLIENT_ID/SECRET` (test.deribit.com → API) |
| **Coinbase wallet** (CDP, Base Sepolia testnet) | pins the decision journal's head hashes on chain every 15 min when it changed (stretched if needed to stay inside Coinbase's free tier), so the record is dated, not only chained; `npm run journal:proof` checks every anchor with no keys; a Coinbase policy locks the wallet to anchors | `COINBASE_API_KEY_ID/SECRET` (IPv4 allowlist, if set), `CDP_WALLET_SECRET`, then `npm run wallet:setup` and `npm run journal:anchor -- --watch` |
| **Coinbase trading wallet** (CDP, Base Sepolia testnet) | ETH taps become real Uniswap v3 swaps (0.01% WETH/USDC pool) from a wallet of its own, `eyeline-trader`; the tx is on the DONE card and in the recap | `COINBASE_TRADING=1`, `COINBASE_MAX_USD` (5), the same `COINBASE_*` keys; `npm run trader:setup` once, `npm run trader:status` (read-only), `npm run trader:align` |
| **Telegram bot** | recaps with a one-tap follow-up button plus ✅ Follow-ups done and 🔕 Skip 24h check, `/book`, `/brief`, `/recap`, `/last`, `/note`, `/notes`, `/mute`, `/forget`, `/help` (all in Telegram's command menu), the 24 h nudge; desk alerts, `/desk`, `/carry`, `/journal` (CSV and its Base pin), `/proof` (checks the newest anchor on chain), `/pilot` (30-day Stars subscription) | `TELEGRAM_BOT_TOKEN` (send `/start` once; the bot answers while `npm run dev:server` runs, and what you send while it is down is answered when it starts, kept by Telegram for 24 h); `PILOT_STARS` (250) |
| **Telegram account** (MTProto) | messages from chats you pick on the lens; replies and the follow-up DM sent as you | `TELEGRAM_API_ID/HASH`, `npm run telegram:login`, `TELEGRAM_WATCH` |
| **Local Whisper** (default) · Deepgram · OpenAI | speech-to-text | nothing · `DEEPGRAM_API_KEY` · `OPENAI_API_KEY` |
| **Voice separation** (local speaker model) | tells your voice from theirs once you taught it (menu > **My voice**, 3 lines read aloud) | nothing (`VOICE_ID=0` turns it off) |
| Google Calendar / Gmail · Notion | brief from your calendar, follow-up draft to the attendee, reminders · notes and recap pages | `GOOGLE_*` · `NOTION_*` |
| Local alternatives | notes per coin/person (with Telegram handle), agenda | `data/notes.json`, `data/agenda.json` (see `*.example.json`) |

The first venue whose self-check passes is used (keys valid, orders not blocked); with none, the lens labels the book DEMO. `npm run testnet:seed` opens a small SOL long on that venue so the café demo has a position to trim (`npm run testnet:seed reset` first starts a fresh HL paper book); start the server with `DEMO_EXCHANGE=live` for the café demo to use it. `COINBASE_TRADING=1`: ETH from the Coinbase wallet (real Base Sepolia swaps), every other coin on the venue above.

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
- **Who is talking: our own voice separation.** G2 doesn't reliably say (its `speakerRole` is an app-side guess; the simulator always sends `unknown`), so EYELINE learns *your* voice once — menu › **My voice**, three trading lines read aloud, each checked on the lens — and a local speaker model (WeSpeaker ResNet34, int8, the same transformers.js runtime as local Whisper) scores speech *while it is spoken*, chunk by chunk, against that voiceprint. Clear verdicts label the sentence (You / Rahul); unsure or mixed ones fall back to the G2 role, then the grammar ("are *you* still long?" is them, "*I'll* trim" is you). **Voice can only veto a trade card, never add one** — a truth table over every G2 role × verdict × sentence kind is in the tests. Measured on 24 synthesized two-person dialogues: trade cards for the *other* person's "I'll trim / I'm going long" fell from 48 to 1, and all 48 of yours were still offered. Through local Whisper, which first cuts a quick turn change into one sentence per voice, they fell from 4 to 0, with 59 of 59 sentences given to the right person. Method, privacy and every number: [docs/VOICE.md](docs/VOICE.md).
- **Calm card engine.** One card at a time; non-urgent cards wait; per-coin cooldowns; only urgent cards interrupt; what you just said outranks everything except results; decisions withdraw after 30 s (logged as "offered, not confirmed").
- **Pixel-exact lens.** Text is fitted with Even's own firmware glyph table (`@evenrealities/pretext`) to 530 px, using only glyphs verified to render on G2 (`▲▼●▶…`). Each card change is one atomic page rebuild; status changes are one text upgrade; writes are serialized with timeouts and coalesced latest-wins.
- **Truth-first market data.** Venues are tried in order with 2 s timeouts and circuit breakers; every field records its source. Testnet funding is a placeholder and snapshots are stale, so they are marked synthetic and **never produce a NO**. (On the network this was built on, `*.binance.com` is DNS-sinkholed; the chain falls through to Bybit and Hyperliquid without stalling a card.)
- **Cross-exchange desk.**
  - **Board:** polls each venue's public data every 30 s, each with its own breaker. Binance funding comes from Hyperliquid's `predictedFundings` when binance.com doesn't answer, and is then shown but never used as a leg.
  - **Carry engine:** pure and deterministic. It normalizes funding per hour (comparing raw 1 h and 8 h rates is the classic bug), walks the live books at your size, and rejects stale data, synthetic data, thin markets and "same ticker, different coin" (prices more than 2% apart).
  - **Guard:** measures each leg against the nearer of the venue's liquidation price and a 3x margin budget per leg.
  - Board, engine and guard live in `apps/server/src/desk/`.
- **Sessions survive the network.** A dropped socket (Wi-Fi blip, backgrounded phone, reloaded WebView) keeps the conversation alive for 2 minutes; the same device reconnects with its token and gets its session, card and mic back. If nobody returns, the conversation ends *with* its recap.

## Safety and privacy

- **What you see is what you confirm.** A tap carries the id and revision of the card that was on the lens and how long it had been there; the server executes only if it is the card currently shown, unexpired, and seen for ≥ 400 ms. One card can fill once (its id is the client order id).
- **1.2-second cancel window.** Every order and every Telegram send shows `SENDING … 2x now to cancel` first; opening the G2 menu also cancels.
- **A rule check on every decision.** Every OPEN and TRIM/CLOSE card in a conversation ends with `within rules`, or `BLOCKED:` and the reason (`symbol`, `max size` or `daily loss`), and a blocked choice has nothing to tap. The rules are `ALLOWED_SYMBOLS` (empty means every coin), `MAX_NOTIONAL_USD` and `DAILY_LOSS_LIMIT_USD` (today's realised trims and closes plus open unrealised PnL; 0 = off). Trims and closes reduce risk, so they are never blocked. The server checks again at execution, so a card drawn before the rules changed can't slip through. Desk pairs keep their own cap of $500 a leg.
- **One action at a time.** While an order is in its 1.2 s cancel window or on its way, another tap that would execute is refused, so the double tap always cancels the one that's pending.
- **Testnet or paper only, enforced in code.** Every exchange client refuses to sign for any host except its testnet (or demo trading). On the Hyperliquid testnet the signature itself names the testnet, so mainnet would reject it even if a request got there, and EYELINE trades through an API wallet, which can place orders but cannot withdraw. A Hyperliquid **mainnet** API wallet is only read: EYELINE shows the account behind it (`npm run doctor`, the boot log) and fills every tap on a paper book against the live mainnet order book, under Hyperliquid's own rules (lot size, the $10 minimum, a 5% IOC band, the 0.045% taker fee, cross margin). That module has no signing code, and its tests fail on any request other than a read of Hyperliquid's public info API. On Bybit it trades an AI sub-account authorized through Bybit's own OAuth, which cannot withdraw or touch your main account. Opens are capped per order and per conversation, with a cooldown; trims are reduce-only; every protective stop is confirmed by the venue, and a stop that fails is shown on the lens — never silently dropped.
- **The Coinbase trading wallet.** ETH taps can execute as real Base Sepolia (testnet) swaps from a separate Coinbase server wallet, `eyeline-trader` [`0xda00…696c`](https://sepolia.basescan.org/address/0xda00a36db347a2d3d4698D8ee48e5caCD1bD696c), only with `COINBASE_TRADING=1`. A Coinbase policy lets it call only the Uniswap router, approve that router on test USDC/WETH, wrap at most 0.05 test ETH, and sign nothing. Coinbase's rules can't see the swap's recipient inside the router's struct, so EYELINE's code always pays the wallet itself, and a test fails if it doesn't. Testnet pools drift (a bot buys 20 USDC of WETH from this one about every 3 hours): a tap that finds the pool more than 5% from the live price first moves it back with one swap of the wallet's own test funds, then trades (Nov 29: 2,429 → 1,644 with the market at 1,643, then the buy filled at 1,645.42), and `npm run trader:align` does the same by hand. The WETH that moving the pool leaves behind is kept apart from your position. Buys are capped at $5 (`COINBASE_MAX_USD`); Base has no stop orders, so the server watches the stop every minute and sells when the market crosses it (while the server runs). The journal's wallet and the demo wallet never trade.
- **Both legs or none.** A pair opens both legs or unwinds the first. An unwind that fails is `UNHEDGED` on the lens and in Telegram. Legs are capped at $500 each whatever was said. **The guard never trades by itself, and Telegram never trades**: money moves only on a lens tap.
- **Decision journal.** Every offer, tap, refusal, cancel, fill, unwind, guard, flip and funding settlement is appended to a SHA-256 hash chain in `.data/journal/`, with exactly what the lens showed and how long. `npm run journal:verify` catches an edited, deleted or reordered line; `/journal` sends the day as CSV. It stores only your own words. While `npm run journal:anchor -- --watch` runs, its head hashes are pinned on Base Sepolia (a testnet) every 15 minutes when it changed, by EYELINE's Coinbase wallet [`0xc05A…F005`](https://sepolia.basescan.org/address/0xc05A91031e1F580071035573dbb0485B35CDF005). A day rewritten from scratch still passes `journal:verify` but fails `npm run journal:proof`, which also requires every transaction the wallet has sent to be a listed anchor. Anchors date when an entry was written, not when the event happened. A checkable copy is in [docs/proof](docs/proof). A Coinbase policy limits the wallet to 0 ETH transactions to itself on Base Sepolia and refuses every kind of signature; Coinbase's policy simulator accepts an anchor and rejects a payment and message, typed-data and hash signatures. It limits the API key, not the owner of the Coinbase account, so the proof rests on the chain, not on the policy. On the lens, a tap on the Desk view opens the journal: how much of today is pinned, the last block and the wallet. A second tap pins it now (`PINNED ON BASE: BLOCK n`, about 10 s later). In Telegram, `/journal` carries the pin and `/proof` checks the newest anchor on chain.
- **No made-up facts.** NO only with real data for the exact claim; otherwise `??`. Funding claims are checked against every live venue: NO only when all of them say the opposite, naming the extremes. The demo's unlock list is labelled DEMO DATA on the lens.
- **No financial advice.** EYELINE shows your own positions, your own notes and public data. In a conversation, decision cards come only from your own words. The Desk proposes carry pairs from its fixed, published rule, and each one still needs your tap.
- **Your voice.** Teaching EYELINE your voice starts with a tap that is recorded as consent. What is stored is numbers (three 256-d vectors and their centroid), never audio, in `.data/voice/` on your own server, readable by your user only; delete it from the lens or with `/forget voice`. Other people's voices are scored in memory: each chunk's audio (≤ 3 s) is dropped once scored, and the scores when the conversation ends.
- **Your words, your chats.** The mic is on only during a conversation you start, while you hold to dictate, or while you teach it your voice. Audio is never stored; transcripts are not stored unless `STORE_TRANSCRIPT=1`. Telegram: only chats you pick reach the lens; nothing is sent without a tap; read state is never touched; **message text is never sent to an AI** (Telegram API terms §1.5) — replies come from context-aware defaults computed locally. The API app is registered as "EYELINE (Unofficial)". `/forget` deletes stored recaps.
- **Pairing.** Six-digit code once per device, then a token stored hashed; five wrong codes lock an address out for ten minutes.

## Verify

```bash
npm test          # 439 unit tests: kit 109, glasses 17, server 313 (incl. Hyperliquid's official signing vectors, the pre-trade rule check, the proof that HL paper only ever reads mainnet, the swap wallet paying only itself, the voice truth table, the carry math, both-legs-or-none, and journal tamper checks)
npm run typecheck
npm run e2e       # 19 checks over the real WebSocket protocol, incl. the rule line on every decision, a double tap that cancels inside the window, and a socket killed mid-conversation and resumed
npm run e2e:desk  # 17 checks, 18 when a live carry clears the bar (its card is checked too): Desk demo over the WebSocket on live books - two-leg decision, fills, guard, trim both, journal verifies, then pinned on Base Sepolia and checked by journal:proof
npm run e2e:telegram  # 30 checks: the Telegram bot simulated end to end (a Bot API double on 127.0.0.1 and the real server): every command, notes reaching the lens, the recap's two buttons and the 24 h message, the owner lock, valid HTML on every reply
node apps/glasses/scripts/sim-desk.mjs --lens-dir docs/lens   # 10 checks: the Desk demo on the real glasses runtime, with real taps, ending with the journal pinned
npm run journal:verify     # the decision journal's hash chain, day by day
npm run journal:proof      # every anchor on Base Sepolia vs the journal: a rewritten day fails even with a consistent new chain
node apps/server/scripts/e2e.mjs --spawn --whisper   # + real speech through local Whisper (17 checks, macOS)
npm run e2e:voice    # opt-in, 12 checks: two macOS voices speak the café meeting through the real Deepgram and the real glasses socket, on a throwaway server (DEEPGRAM_API_KEY, macOS, about $0.01)
node apps/server/scripts/e2e.mjs --spawn --voice     # + teach the server a voice on the lens, then tell it from another (27 checks, macOS, all local)
npm run voice:eval   # measures voice separation on synthesized voices, fitted on one set and reported on another (docs/VOICE.md)
npm run e2e:sim   # 11 checks on the real glasses runtime in the Even Hub simulator, with real taps; saves every frame
npm run check:hyperliquid  # keyless: the Hyperliquid testnet recovers our signer from 3 signed actions
```

`npm run e2e:desk` and the simulator run end the Desk demo by pinning that run's throwaway journal with a separate demo wallet (`npm run wallet:setup -- --demo`, once); `npm run journal:proof -- --dir <run>/journal --demo` checks it. The journal's own wallet only ever pins `.data/journal`.

## Open source: `@eyeline/conversation-kit`

Every Even Hub app that listens to conversations needs the same pipeline. The kit is MIT-licensed and glasses-agnostic:
`DeepgramStt` (utterance assembly, reconnect with replay), `ChunkedStt` (any transcriber: OpenAI, local Whisper), `ScriptedStt`, `VoiceTrack` (voice separation against a voiceprint, with any speaker model), `RoleTimeline`, `detect()`, `CueEngine` (calm display policy, confirm checks, ledger), `layoutCard()` with G2 font metrics, and the glasses↔server protocol types.

## Business

Full case, sources and hard questions: **[docs/BUSINESS.md](docs/BUSINESS.md)**.

- **Who pays:** crypto professionals who hedge or run carry across exchanges and spend their days in meetings: small desks, fund PMs, treasuries, active traders. Screen-only carry scanners already charge $99–$795 a month.
- **Price:** a **$5/month pilot**, bought inside Telegram as a 30-day Stars subscription (`/pilot`). It tests willingness to pay, and every purchase is counted in-product.
- **The line that scales:** exchange broker and builder rebates on every leg. OKX's AI Builder program advertises 35–50%, and Hyperliquid builder codes have paid apps tens of millions. A pair is 4+ fills over its life, so at $1,000/leg rebates already pass the pilot fee. Revenue follows notional, not seats.
- **Proof, not projections:** a live paper desk run by a fixed rule, journaled and hash-verifiable.

## What existed before Nov 23

Nothing in this repository: all code was written during the build week. It uses open-source libraries (`ws`, `vite`, `vitest`, `tsx`, `typescript`, `@types/node`, `@types/ws`, `telegram`/GramJS, `@huggingface/transformers`, `@noble/curves`, `@noble/hashes`, `@msgpack/msgpack`), Coinbase's `@coinbase/cdp-sdk` (the server wallets that pin the journal and make the Base Sepolia swaps), and Even Realities' packages (`@evenrealities/even_hub_sdk`, `@evenrealities/pretext`, `evenhub-cli`, `evenhub-simulator`). Tools and services, all existing and third-party: `cloudflared` (`npm run tunnel`), the exchanges' public APIs and testnets, Uniswap v3's deployed contracts on Base Sepolia (SwapRouter02, QuoterV2, the WETH/USDC 0.01% pool), and Telegram's Bot API and MTProto. Models, downloaded on first use: Whisper base.en and WeSpeaker ResNet34 (pyannote, `onnx-community/wespeaker-voxceleb-resnet34-LM`, CC-BY-4.0).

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
- From the network this was built on, OKX never answers and binance.com answers only intermittently. The desk shows them as down (Binance funding via Hyperliquid) and trades their legs on paper. The OKX adapter is tested against OKX's documented response shapes.
- Paper twins fill against live books but don't model queue position or partial fills; real testnet legs (Hyperliquid, Deribit) do. Testnet funding is synthetic, so a pair's funding is booked from mainnet settlements, and the desk says so.

MIT © 2026 Kaushtubh
