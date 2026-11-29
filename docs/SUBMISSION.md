![EYELINE](https://raw.githubusercontent.com/kaustubh76/Eyeline/main/docs/brand/eyeline-logo.png)

**Earn the funding spread across five exchanges and never lose one leg of the hedge, from your glasses, even mid-meeting.**

▶ **Demo video (3 min):** _link added after recording_ · **Code:** [github.com/kaustubh76/Eyeline](https://github.com/kaustubh76/Eyeline) · **Try it, no keys:** `npm install && npm run demo`

**Tracks:** 03 · Exchanges & Stocks (main) and 01 · Messaging & News. Entered for **Best Telegram integration**.

| ![The leg guard](https://raw.githubusercontent.com/kaustubh76/Eyeline/main/docs/lens/guard.png) | ![A two-leg decision](https://raw.githubusercontent.com/kaustubh76/Eyeline/main/docs/lens/pair.png) | ![Both legs trimmed](https://raw.githubusercontent.com/kaustubh76/Eyeline/main/docs/lens/guard-done.png) |
|---|---|---|
| **The leg guard:** the Bybit short is 7% from its own liquidation while the Hyperliquid leg is up $47.96. | **A framed two-leg decision**, from a tap or from your words: "put on the SOL carry, 200 a leg". | **One tap, both venues:** both legs trimmed 25%, so the hedge stays a hedge. |

*Real frames from the Even Hub simulator (576 × 288). The guard fires on the Desk demo's scripted price shock, which the lens labels DEMO PRICE.*

EYELINE is a cross-exchange funding desk for crypto professionals on Even Realities G2. It watches funding on Binance, Bybit, OKX, Hyperliquid and Deribit, shows a carry only when it pays after fees, and opens both legs with one tap. When one leg of a hedge nears its own liquidation while the other sits safe, it interrupts you, and one tap trims both. In a meeting it checks "funding on SOL is crazy" against every venue, turns your own words into trades you confirm, and sends the recap on Telegram as you.

## The problem

Funding carry is crypto's most durable trading income: short the perpetual where funding is highest, long it where it is lowest, and collect the difference. Careful operators net roughly 8–15% APR after fees ([guide](https://arbitragescanner.io/blog/crypto-funding-rate-arbitrage-guide), [analysis](https://medium.com/boros-fi/cross-exchange-funding-rate-arbitrage-a-fixed-yield-strategy-through-boros-c9e828b61215)). The spread exists because venues settle funding on different clocks: Hyperliquid hourly; Binance, Bybit and OKX every 4 or 8 hours; Deribit continuously. The people who run it spend their days in meetings, and money leaks at three moments:

| Moment | What it costs | Why today's tools miss it |
|---|---|---|
| A carry flips while you're away | You pay funding instead of earning it | Scanners alert on a screen you aren't watching |
| One leg nears liquidation while its hedge is fine | That leg's margin, and the hedge becomes a naked position | Margin is siloed per exchange, so a single-venue guard never sees the pair |
| You act from a phone | One leg fills, the other doesn't | Two apps, two tickets, and nothing unwinds the first leg |

**It happened to our own paper desk on its first night.** The guard went urgent on EVAA at 02:56 UTC on Nov 27. At 03:10, Bybit's mark crossed the long leg's liquidation price while the Binance short had gained what the long lost. Nobody was there to tap: −$333.33 of margin.

**Who it's for:** people who hedge or run carry across exchanges and spend their days in meetings: small desks, fund PMs, treasuries hedging token allocations, active traders. Screen-only carry scanners already charge them $99–$795 a month.

## How it works

The G2 app is the display and the input. Everything else runs on your own EYELINE server over one WebSocket: mic audio and gestures go up, lens frames come down.

| Part | What it does |
|---|---|
| **Board** | Funding, prices and order books from 5 venues every 30 s, each venue behind its own circuit breaker |
| **Carry engine** | Compares funding per hour (comparing raw 1 h and 8 h rates is the classic bug) and walks the live books at your size. A carry reaches the lens only at ≥ 15% net APR over a 7-day hold after fees and slippage, with breakeven ≤ 72 h, confirmed by the last 24 h of settled funding |
| **Executor** | Both legs or none. The thinner leg goes first; if leg 2 fails, leg 1 is unwound; if the unwind fails, `UNHEDGED` goes to the lens and Telegram. Real legs trade on the Hyperliquid and Deribit testnets, the rest on paper twins that walk each venue's live book |
| **Guard** | Each leg's distance to its own liquidation, shown with the other leg's state. Under 15% it asks for attention; under 8% it interrupts, even mid-meeting |
| **Copilot** | Whisper or Deepgram, then our voice separation, then rule-based detection, then one calm card at a time |
| **Journal** | Every offer, tap, fill, unwind, guard alert and settlement goes into a SHA-256 hash chain, pinned on Base Sepolia every 15 min by EYELINE's Coinbase wallet |
| **Telegram** | A bot for alerts, the desk and the $5 pilot; your own account for the chats you pick |

**The approach:**
- **Deterministic, not generative:** detection, carry math and fact-check verdicts are tested rules. The only models (speech-to-text, the speaker model) run locally by default.
- **One thing on the lens:** three lines per card, fitted to 530 px with Even's glyph table; only urgent cards interrupt.
- **Speech proposes, only a tap acts:** on the exact card you saw (id and revision, on screen ≥ 400 ms), after a 1.2 s cancel window.
- **Proof over projections:** a paper desk under a fixed rule since Nov 26, journaled, pinned on chain, reported whatever the result.

## What you do with it

**At the desk**

| The lens | You | What happens |
|---|---|---|
| `SOL CARRY +26% APR NET`: both venues' funding, breakeven, and what the last 24 h actually paid | tap | the framed decision |
| `▶ OPEN SOL CARRY $200/LEG?`, or you said "put on the SOL carry, 200 a leg" | tap; swipe for $100–$500 a leg | `SENDING 2 LEGS` with 1.2 s to cancel, then `DONE: SOL PAIR OPEN` with both fills |
| `▶ SOL SHORT LEG 7% FROM LIQ`, with the other leg's PnL | tap; swipe for 50% or close | `DONE: TRIMMED BOTH 25%`, hedge intact |
| `SOL CARRY FLIPPED -6% APR` | tap | both legs unwound |
| The Desk view: your pairs, today's funding, the pair nearest liquidation first | tap, then tap | the journal card, then `PINNED ON BASE: BLOCK n` about 10 s later |

**In a meeting**

| What is said | The lens | You |
|---|---|---|
| *Them:* "Funding on SOL is negative right now" | `NO: funding is +0.004%/8h`, `source: Bybit`. A NO needs real data for the exact claim; otherwise it shows `??` | glance |
| *Them:* "Wait, are you still long Solana?" | `Q: your SOL?` with your position | answer with the truth in front of you |
| *You:* "I'll trim half my SOL into this bounce" | `▶ TRIM 50% SOL?`, reduce-only, `within rules` | tap |
| *Them:* "I'll trim half my SOL too" | `RAHUL: TRIM 50% SOL`: their trade, told apart by voice, so there is no button | nothing |
| The meeting ends | `RECAP`: trades, calls, NOs and what you owe | tap, review, tap: the follow-up DM goes out on Telegram, as you |

**On Telegram,** which never trades:
- **The desk:** alerts, `/desk`, `/carry`, `/journal` (the day as CSV, with its Base pin), `/proof` (checks the newest pin on chain).
- **Meetings:** `/note SOL hold above 230` shows on the lens the next time SOL comes up; `/brief`, `/book`, `/recap` with ✅ Follow-ups done and 🔕 Skip 24h check.
- **Chats and the pilot:** messages from chats you pick, answered from the lens as you (their text never goes to an AI); `/pilot`, the $5 pilot as a 30-day Stars subscription.
- **Tested end to end:** `npm run e2e:telegram` plays your chat against the real server and a local Bot API double: every command, notes reaching the lens, both recap buttons, the owner lock, and valid HTML in every reply (30 checks).

**Gestures** (G2 temples, R1 ring and simulator alike): tap confirms · double tap cancels, and within 1.2 s stops the order · swipe changes size or view · hold dictates a reply · tap-then-hold opens the menu.

| ![A claim checked](https://raw.githubusercontent.com/kaustubh76/Eyeline/main/docs/lens/fact-check.png) | ![The recap](https://raw.githubusercontent.com/kaustubh76/Eyeline/main/docs/lens/recap.png) | ![Pinned on Base](https://raw.githubusercontent.com/kaustubh76/Eyeline/main/docs/lens/journal-pinned.png) |
|---|---|---|
| A claim checked against live venues, with its source. | The recap: trades, calls, NOs and what you owe. | The journal pinned on Base Sepolia (here by the demo wallet that test runs use). |

## Tech stack

| Layer | Built with |
|---|---|
| Glasses app | TypeScript web app in the Even Realities App's WebView: Even Hub SDK 0.0.16, `@evenrealities/pretext` (G2 glyph metrics), Vite 7, `evenhub-cli`, `evenhub-simulator` |
| Server | Node.js ≥ 20.17 and TypeScript 5.9; `ws`, one resumable WebSocket per paired device |
| Speech | Whisper base.en and an int8 WeSpeaker ResNet34, both local on transformers.js; Deepgram streaming when a key is set |
| Exchanges | Public APIs of Binance, Bybit, OKX, Hyperliquid and Deribit; the Hyperliquid testnet (our EIP-712 signing, checked against Hyperliquid's official vectors; `@noble/*`, `@msgpack/msgpack`); the Deribit testnet |
| Coinbase | CDP Server Wallet v2 (`@coinbase/cdp-sdk`) on Base Sepolia: one wallet pins the journal, one turns ETH taps into Uniswap v3 swaps (`COINBASE_TRADING=1`), each locked by a Coinbase policy |
| Telegram | Bot API (command menu, inline buttons, Stars invoices); MTProto through GramJS for your own chats |
| Tests | Vitest (439 unit tests), end-to-end scripts over the real WebSocket and a local Telegram Bot API double, and the Even Hub simulator driven with real taps |
| Open source | `@eyeline/conversation-kit` (MIT): speech-to-text adapters, voice separation, detection, the calm card engine and G2 text layout |

**No LLM anywhere:** everything that decides is deterministic, runs without keys and is covered by tests.

## Proof and business

**A live paper desk, reported whatever the result.** Its rule was fixed on Nov 26 at 07:00 UTC, before any result: the top 3 carries that clear the bar, $1,000 a leg on paper twins against live books, held until a flip or the guard.
- **Checkable without trusting us.** Every event is hash-chained. The chain has been pinned on Base Sepolia every 15 min since Nov 27, 08:02 UTC by the wallet [`0xc05A…F005`](https://sepolia.basescan.org/address/0xc05A91031e1F580071035573dbb0485B35CDF005) ([first pin](https://sepolia.basescan.org/tx/0xca48824cc4e88606f665a6881ccec8db886e32359e260fbea6fb74a0b4810dce)). `npm run journal:proof` checks every pin with no keys; on a fresh clone it checks the [published copy](https://github.com/kaustubh76/Eyeline/tree/main/docs/proof).
- **As of Nov 29, 12:15 UTC** (the desk keeps running): 23 pairs, net **−$144.29** (funding −$8.49, fees −$42.42, price −$93.34).
- **Where it went:** the EVAA liquidation, the very moment EYELINE is built for, and fees on pairs closed by flips read within minutes of a top-of-hour settlement, when one reading swings (JUP and WLFI were back to +17% and +34% APR within 20 minutes). So the product's flip card should wait for a second reading; the experiment keeps its rule. We also found, fixed and disclosed three bugs in our own experiment, without rewriting the journal ([full record](https://github.com/kaustubh76/Eyeline/blob/main/docs/BUSINESS.md#7-proof)).

**Business:**
- **The pilot:** $5 a month in Telegram Stars (`/pilot`), so willingness to pay is counted in the product.
- **What scales:** broker and builder rebates; OKX's AI Builder program advertises 35–50% of fees ([OKX](https://www.okx.com/en-us/agent-tradekit/builder)). 3 pairs at $1,000 a leg, rotated weekly, route $48,000 a month: $24 of fees, so $8.40 of rebates at 35%, above the pilot price ($84 at $10,000 a leg).
- **Competition:** scanners see many venues but execute nothing; liquidation guards see one venue, so they can't guard a pair.
- **Demand, honestly:** no paying users yet; the pilot is how we'll measure it.

## Hackathon requirements

| The brief asks for | Where it is |
|---|---|
| A public repo whose README explains setup | [github.com/kaustubh76/Eyeline](https://github.com/kaustubh76/Eyeline), README › [Try it](https://github.com/kaustubh76/Eyeline#try-it): the terminal (no keys, 60 s), the Even Hub simulator, G2 |
| A demo video of up to 3 minutes | ▶ _link added after recording_ (Even Hub simulator) |
| The problem, who it's for, how it works, the track | This page |
| What existed before Nov 23 | README › [What existed before Nov 23](https://github.com/kaustubh76/Eyeline#what-existed-before-nov-23) |
| A core integration on the track's apps | **03:** Binance, Bybit and OKX (live funding and books); Coinbase (two CDP wallets on Base Sepolia); Deribit, Coinbase's derivatives venue (a real testnet leg). **01:** a Telegram bot and your own account |
| Money safety | Below |
| Optional: feature requests | Below |
| Optional: a packaged `.ehpk` | `npm run pack` builds one for your own server's URL (the server holds the keys) |

### Money safety and privacy

- **Testnet, paper or read-only, enforced in code:** every exchange client refuses any host but its testnet; API keys and wallets can trade, not withdraw. A Hyperliquid mainnet key is only read (taps fill on paper against its live book), and a test fails on any other mainnet request.
- **No user funds:** EYELINE's Coinbase wallets hold test ETH and USDC only. Coinbase policies limit the journal wallet to 0 ETH sends to itself, and the trading wallet to Uniswap router swaps (wrapping ≤ 0.05 test ETH); neither can sign messages. EYELINE's code caps each buy at $5.
- **Only a tap acts,** on the card you saw, with a 1.2 s cancel, one action at a time, legs ≤ $500. The guard and Telegram never trade.
- **A rule check on every decision:** `within rules` or `BLOCKED:` with the reason (symbol, size, daily loss), checked again at execution.
- **No advice:** cards show computed facts with sources; every trade comes from your words or the desk's published rule, and needs your tap.
- **Privacy:** audio is never stored; your voiceprint is numbers on your server, deletable; Telegram text never goes to an AI; keys stay in the server's gitignored `.env`.

### Judging criteria, and where to look

| Criterion | Look at |
|---|---|
| Usefulness on G2 · 30% | The leg guard: the costly moment away from a screen, which our own desk lived |
| Read and write · 25% | One tap, both legs on two venues; a sentence becomes a framed decision |
| Technical execution · 20% | 439 unit tests; e2e 19 checks, Telegram e2e 30, Desk e2e 17 on live books, simulator 11 + 10 |
| UX for display and voice · 15% | Three lines at 530 px, one card at a time; *their* "trim half" never becomes your trade; a spoken café meeting passes 12 checks through the real Deepgram (`e2e:voice`) |
| Business potential and safety · 10% | The Stars pilot and rebates; testnet or paper, enforced in code; an on-chain journal |

### Feature requests

1. **Even Hub:** change a container's border or visibility without a full page rebuild.
2. **Even Hub:** document what `speakerRole` and the per-frame `direction` tag mean on G2 (and emit them in the simulator), or expose a wearer-speech flag. We built our own voice separation to tell the wearer apart.
3. **Even Hub:** a small persistent tile while a plugin is in the background, so "3 pairs, nearest liquidation 14%" stays glanceable.
4. **Bybit:** an endpoint that says whether an account may place orders. Today, only an order reveals a regional block (10024).
5. **Telegram:** Bot API read and reply access to private chats the user picks, without Premium.

## Built versus our original spec

| Original spec | Built | Why |
|---|---|---|
| Lines of 32 ASCII characters | Lines fitted to 530 px of the G2 font | Cards use the full width |
| `CALL` / `FAILED` / "SENDING in 3s" | `OPEN …?` / `NOT SENT` / `SENDING`, 1.2 s to cancel | The documented cancel window |
| First voice = you, plus a Swap button | Your enrolled voiceprint | The other person's lines raised 1 trade card instead of 48; 186 of 192 sentences right, on synthesized voices ([VOICE.md](https://github.com/kaustubh76/Eyeline/blob/main/docs/VOICE.md)) |
| Binance testnet only | HL paper on the live mainnet book, Coinbase swaps on Base Sepolia, and four testnets | Bybit refuses this account (10024); binance.com is unreachable here |
| A Claude gist via OpenRouter | A deterministic gist | No model, no key |
| Tracks 03 + 04, $15 and $99 plans | Tracks 03 + 01 + Best Telegram, the $5 pilot | Chosen during the week |
| One verify script | `e2e` (19 checks), `e2e:telegram` (30), `e2e:sim` (11), `e2e:desk` (17–18), and opt-in `e2e:voice` (12, through the real Deepgram; needs a key) | The real protocol, the real bot, real speech and the real glasses runtime |

## Try and verify

```bash
npm install && npm test   # 439 unit tests
npm run demo              # a meeting through the real pipeline, frame by frame (no keys)
npm run desk              # the live funding board across 5 venues (no keys)
npm run journal:proof     # every pin on Base Sepolia against the journal (no keys)
npm run e2e:telegram      # the Telegram bot end to end against a local Bot API double (30 checks, no keys)
```

**Limitations:** from our network, Bybit refuses this account's orders (10024), OKX doesn't answer and binance.com only sometimes, so they trade on paper; we never route around a block. Paper twins don't model queue position or partial fills, and testnet funding is synthetic, so funding is booked from mainnet settlements. A G2 app shows nothing while in the background (feature request 3).
