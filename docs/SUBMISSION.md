# EYELINE — DoraHacks submission text

**Tracks:** 03 · Exchanges & Stocks (primary: a funding board across Binance, Bybit, OKX and Deribit, Coinbase's derivatives venue, plus Hyperliquid; legs on the Hyperliquid and Deribit testnets or on paper twins against live books) and 01 · Messaging (Telegram). Also entered for **Best Telegram integration**.

## One line

Earn the funding spread across five exchanges and never lose one leg of the hedge, from your glasses, even mid-meeting.

## The problem

Market-neutral carry, short the perp where funding is highest and long it where funding is lowest, is crypto's most durable trading income. Careful operators net about 8–15% APR. But it lives on five exchanges that pay funding on different clocks: Hyperliquid every hour, Binance, Bybit and OKX every 4 or 8 hours per coin, Deribit continuously. The people who run it spend their day in meetings, not at five screens. Money leaks in three places:

- **Flips noticed late:** you pay funding instead of earning it.
- **One leg liquidated while its hedge sits safe:** margin is siloed per exchange.
- **One leg filled and not the other**, when acting from a phone.

Single-venue tools cannot see the second one by construction.

## Who it is for

Crypto professionals who hedge or run carry across exchanges: small desks, fund PMs, treasuries hedging token allocations, active traders. They are the people at the table in a crypto meeting.

## How it works

- **Board:** public funding, prices and order books from Binance, Bybit, OKX, Hyperliquid and Deribit, every 30 s, each venue with its own breaker. Where binance.com doesn't answer, its funding comes from Hyperliquid's public `predictedFundings`; it is shown but never used as a leg.
- **Carry engine:**
  - It's deterministic.
  - It compares funding per hour, since comparing raw 1 h and 8 h rates is the classic cross-exchange bug.
  - It walks the live books at your size.
  - It shows a card only when net APR ≥ 15% over a 7-day hold, breakeven ≤ 72 h and the last 24 h of settled funding confirm it.
- **Read on the lens, four cards and one view:**
  - a carry worth taking
  - a framed two-leg decision ("put on the SOL carry, 200 a leg" works by voice too)
  - **the leg guard:** one leg's distance to its own liquidation, with the other leg's state; urgent under 8%, and it interrupts even mid-meeting
  - a flip
  - the Desk view
- **Write, one tap:**
  - opens both legs (`SENDING 2 LEGS`, 1.2 s to cancel)
  - trims both legs together, so the hedge stays a hedge
  - or unwinds both
  - Real legs go to the Hyperliquid testnet (API wallet) and the Deribit testnet; other venues trade on paper twins filling against their live books.
  - With `COINBASE_TRADING=1`, an ETH tap is a real Uniswap swap on Base Sepolia from EYELINE's Coinbase trading wallet, with the tx on the DONE card and the basescan link in the recap; every other coin trades as before.
- **In the room:** the copilot listens (local Whisper or Deepgram). **Our own voice separation** tells your words from theirs: a local speaker model scores speech against a voiceprint taught once on the lens, and voice can only ever remove a trade card, never add one.
  - Your position appears when a coin comes up.
  - "Funding on SOL is crazy" is checked against every live venue, naming them.
  - Your own "trim half my SOL" becomes a framed decision.
  - The recap and the follow-up DM go out on Telegram, as you.
- **Telegram (read-only for money):** desk alerts, `/desk`, `/carry`, `/journal` (CSV and its Base pin), `/proof` (checks the newest anchor on chain), and `/pilot`, the $5 pilot as a 30-day Telegram Stars subscription.

## Business

- **$5/month pilot**, bought inside Telegram with Stars, so willingness to pay is measured in-product.
- **Broker and builder rebates on every leg** are the line that scales. OKX's AI Builder program advertises 35–50%. A pair is 4+ fills over its life, so at $1,000/leg rebates already pass the pilot fee.
- **Proof:** a live paper desk run by a fixed rule since 2026-11-26 07:00 UTC, journaled, hash-chained and dated on Base Sepolia (a testnet) by EYELINE's Coinbase wallet ([first anchor](https://sepolia.basescan.org/tx/0xca48824cc4e88606f665a6881ccec8db886e32359e260fbea6fb74a0b4810dce)); `npm run journal:proof` checks it with no keys. Reported whatever the result.
  - On day one the rule picked stock perps (SK Hynix) between Binance and Bybit.
  - That night it hit the hero case for real. EVAA's Bybit long crossed its liquidation price at 03:10 UTC, 13 to 18 minutes after the guard went urgent, while its hedge was fine. We booked the −$333 of margin.
  - We also found and fixed two gaps in the experiment's own code: it didn't act on its rule, and paper legs couldn't be liquidated. Both are disclosed in `docs/BUSINESS.md` section 7.
  - Plus a demand survey reported with real answers only.
- Full case: `docs/BUSINESS.md`.

## Why it is safe

- **Testnet or paper only**, enforced in code: every client refuses any host but its testnet, and API wallets and keys can't withdraw. A Hyperliquid mainnet API wallet is only read: taps fill on paper against the live mainnet book, and a test fails on any mainnet request but a read.
- **The Coinbase trading wallet:** ETH taps can execute as real Base Sepolia (testnet) swaps from a separate Coinbase server wallet, `eyeline-trader` [`0xda00…696c`](https://sepolia.basescan.org/address/0xda00a36db347a2d3d4698D8ee48e5caCD1bD696c), only with `COINBASE_TRADING=1`. A Coinbase policy lets it call only the Uniswap router, approve that router on test USDC/WETH, wrap at most 0.05 test ETH, and sign nothing. Coinbase's rules can't see the swap's recipient inside the router's struct, so EYELINE's code always pays the wallet itself, and a test fails if it doesn't. Testnet pools drift (a bot buys 20 USDC of WETH from this one about every 3 hours): a tap that finds the pool more than 5% from the live price first moves it back with one swap of the wallet's own test funds, then trades (Nov 29: 2,429 → 1,644 with the market at 1,643, then the buy filled at 1,645.42), and `npm run trader:align` does the same by hand. The WETH that moving the pool leaves behind is kept apart from your position. Buys are capped at $5 (`COINBASE_MAX_USD`); Base has no stop orders, so the server watches the stop every minute and sells when the market crosses it (while the server runs). The journal's wallet and the demo wallet never trade.
- **Both legs or none:** the second leg fails, so the first is unwound; the unwind fails too, so `UNHEDGED` goes to the lens and Telegram, never silently.
- **The guard never trades by itself. Telegram never trades.** A tap executes only the exact card (id + revision) the wearer saw for ≥ 400 ms, with a 1.2 s cancel window. Legs are capped at $500 each.
- **No verdicts from synthetic or stale data.**
- **Decision journal:** every offer, tap, refusal, cancel, fill, unwind, guard and funding settlement goes into a SHA-256 hash chain that `npm run journal:verify` checks. It stores only the wearer's own words. Heads are pinned on Base Sepolia every 15 min (when the journal changed), so a regenerated day fails `npm run journal:proof`. The wallet is locked by a Coinbase policy to 0 ETH self-sends on Base Sepolia (payments and signatures rejected). The server pins its own journal, or asks the watcher to; the lens shows it (tap the Desk view, then tap to pin now).
- **Privacy:** audio is never stored. Your voiceprint is numbers only, on your own server. Telegram content never goes to an AI.

## Built and verified

TypeScript monorepo: G2 plugin (Even Hub SDK 0.0.16), Node server, MIT-licensed `@eyeline/conversation-kit`.

- **366 unit tests** (kit 98, glasses 15, server 253):
  - Hyperliquid's official signing vectors
  - the carry math across 1 h, 4 h, 8 h and continuous funding
  - both-legs-or-none with refusing venues
  - adapters against recorded live responses
  - every desk card fitting 530 px of the G2 font
  - journal tamper detection
  - the voice truth table
- **15-check end-to-end** over the real WebSocket, including a dropped connection resumed mid-conversation.
- **17-check Desk end-to-end** on live order books: decision, both fills, guard, trim both, the journal verifying, and it ends with the journal pinned on Base Sepolia (by a separate demo wallet) and checked by `journal:proof`.
- **Runs on the real glasses runtime in the Even Hub simulator**, with real taps: 11 checks for the café meeting, 10 for the Desk demo through the journal pin.
- **A reproducible voice-separation evaluation** (`docs/VOICE.md`).

## Feature requests (up to 5)

1. **Even Hub:** change a container's border or visibility without a full page rebuild.
2. **Even Hub:** document what `speakerRole` and the per-frame `direction` tag mean on G2 (and emit them in the simulator), or expose a wearer-speech flag. Every listening app has to tell the wearer apart, and we built our own voice separation to do it.
3. **Even Hub:** a small persistent tile while a plugin is not in the foreground. The Desk's "3 pairs, nearest liquidation 14%" should stay glanceable.
4. **Bybit:** an endpoint that says whether an account may place orders; today only an order reveals a regional block (10024).
5. **Telegram:** Bot API read/reply access to user-chosen private chats without Premium.

## Links

- Repository: https://github.com/kaustubh76/Eyeline (README → "Try it")
- Business case: `docs/BUSINESS.md`
- Demo video: _add link_
- Package: `apps/glasses/eyeline.ehpk` built with `npm run pack` (optional)
