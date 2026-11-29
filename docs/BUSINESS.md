# EYELINE Desk: the business case

**Earn the funding spread across five exchanges and never lose one leg of the hedge, from your glasses, even mid-meeting.**

EYELINE is a cross-exchange funding desk for crypto professionals on Even Realities G2. The backend watches funding on Binance, Bybit, OKX, Hyperliquid and Deribit, prices every pair after fees and slippage, and opens both legs at once. The lens shows only the four moments that matter: a carry worth taking, a two-leg decision, a leg nearing liquidation, and a carry that flipped. Money moves only on a tap.

---

## 1. Eight decisions

| # | We decided | Because | We cut |
|---|---|---|---|
| 1 | **The hero is the paired leg guard.** When one leg of a cross-exchange hedge nears liquidation, one tap trims **both** legs | Margin is siloed per exchange, so one leg can be liquidated while its hedge sits safe on another venue. A single-venue liquidation guard cannot see this, by construction. | Generic dashboards and alerts |
| 2 | **One trade: perp-perp funding carry.** Short where funding is highest, long where it is lowest | Venues settle funding on different clocks (Hyperliquid every hour, Binance/Bybit/OKX every 4 or 8 h per coin, Deribit continuously). That creates spreads that are real and repeat, and a person can act on them at human speed. | Spot-perp carry (Coinbase spot's 0.6% taker fee kills small sizes); price-gap arbitrage (HFT territory) |
| 3 | **Five venues on one board**: Binance, Bybit, OKX, Hyperliquid, Deribit | Binance, OKX and Bybit are the three largest venues in Track 03's list by perps volume. Deribit is Coinbase's derivatives venue. Hyperliquid's public `predictedFundings` also carries Binance funding, so the board works where binance.com does not answer | Long-tail venues |
| 4 | **Real legs on two real testnets** (Hyperliquid, Deribit); every other venue on a **paper twin** that fills against that venue's live order book | It proves one hedge executed across two exchanges, and it shows the economics on real books. **We never route around a regional block**: a venue that doesn't answer is shown as down | A paper-only demo |
| 5 | **Price: a $5/month pilot**, sold inside Telegram as a 30-day Stars subscription (`/pilot`, 250 ⭐). **Broker rebates** are the line that scales | $5 turns the question into "will people pay at all", and Stars purchases are counted inside the product. Rebates grow with notional, not seats | $149/$499 tiers; broker-tag code before a broker agreement is signed |
| 6 | **Proof is a live paper desk** run by a fixed rule (section 7) | "Real users and demand" can't be faked; a hash-chained run on live funding, whose heads are pinned on Base Sepolia (a testnet) every 15 min by EYELINE's Coinbase wallet ([first anchor](https://sepolia.basescan.org/tx/0xca48824cc4e88606f665a6881ccec8db886e32359e260fbea6fb74a0b4810dce)), can't be either | Made-up backtests |
| 7 | **Money moves only on a lens tap. Both legs or none.** Leg 2 fails, so leg 1 is unwound; the unwind fails, so `UNHEDGED` goes to the lens and Telegram. The guard never trades by itself; Telegram never trades | "Careful with money" | Auto-trading, trade buttons in Telegram |
| 8 | **Four lens cards and one view**, three lines each, fitted to 530 px of the G2 font | Glanceable in under two seconds | Charts, tables, scrolling |

## 2. Who pays, and for what

**The buyer.** Crypto professionals who run hedged or market-neutral positions across exchanges: small desks, fund PMs, treasuries hedging token allocations, and active traders. They spend their days in meetings and at conferences, not at five screens. TOKEN2049 Singapore alone drew about 25,000 attendees from 7,000+ companies, with 1,000+ side events ([organizer figures](https://www.theblock.co/post/410964/token2049-singapore-returns-as-the-largest-industry-gathering-of-the-year)).

**The money that leaks away from the screen:**
- **Flips noticed late.** You pay funding instead of earning it.
- **One leg liquidated while its hedge is fine.** The hedge becomes a naked position at the worst moment.
- **Leg risk when acting from a phone.** One leg fills and the other doesn't.

**The size of the pool.** Centralized exchanges trade about $4–4.7T of perpetuals a month in 2026: in July, Binance $1.4T, OKX $607B, Bybit $300B ([CryptoRank via Cointelegraph](https://cointelegraph.com/news/cex-futures-volume-falls-4t-july-lowest-level-2023)). Careful cross-exchange carry nets roughly 8–15% APR after fees ([practitioner guides](https://arbitragescanner.io/blog/crypto-funding-rate-arbitrage-guide); [Boros/Pendle analysis](https://medium.com/boros-fi/cross-exchange-funding-rate-arbitrage-a-fixed-yield-strategy-through-boros-c9e828b61215)). People already pay for **screen-only** carry scanners: Arbitrage Scanner charges $99–$795 a month.

**What we saw on day one (2026-11-26, live board):** the widest carries were on **stock perps**, such as SK Hynix, NVDA, MU and MSTR, between Binance and Bybit. Track 03 is literally Exchanges & Stocks: the desk prices tokenized-stock funding exactly the way it prices crypto funding.

## 3. Why it has to be on glasses

The two moments that cost money, a leg near liquidation and a flip, arrive when you are away from a screen. A phone notification asks you to unlock, find the app, find the position, and do it twice (two venues). On G2 the card arrives where you are already looking, says which leg, how far from liquidation, and what the other leg is doing, and **one tap trims both legs together**. The same lens handles the meeting itself: the copilot hears "funding on SOL is crazy" and shows funding on every venue, naming each one.

## 4. Revenue

| Line | How it works | Worked number (assumptions stated) |
|---|---|---|
| **Pilot, $5/month** | 30-day Telegram Stars subscription, 250 ⭐. Buyers pay ~$0.013–0.019 per Star depending on where they buy them ([Stars economics](https://dev.to/__747bb5a1521/i-built-a-paid-telegram-bot-heres-what-telegram-stars-actually-pay-3fo)) | Desk data costs almost nothing per user (one shared board serves everyone). Cloud speech-to-text is the variable cost: Deepgram Nova-3 streaming is $0.0048–0.0077/min ([pricing](https://deepgram.com/pricing)), so 5 h of meetings a month costs ≤ $2.31. Beyond that, local Whisper (free). |
| **Broker rebates** (scales) | Exchanges pay brokers and builders a share of the fees on orders they route. OKX's AI Builder program advertises **35%, up to 50%** on agent trades ([OKX](https://www.okx.com/en-us/agent-tradekit/builder)). Bybit runs a broker-ID program; Backpack publishes 20–35%. Hyperliquid builder codes have paid apps tens of millions (Phantom $20M+, MetaMask $10.5M+; [CoinGecko](https://www.coingecko.com/research/publications/top-hyperliquid-builders)). | A pilot user running **3 pairs × $1,000/leg**, rotated weekly: 4 fills per pair = $4,000 a week per pair, so **$48,000/month** routed. At a 0.05% taker fee that is **$24 of fees**; a 35% share is **$8.40/month**, more than the pilot fee. At $10,000/leg it is **$84/month**. Revenue follows notional, not seats. |
| **Later** | Desk seats for funds and treasuries (shared pairs, journal export, policies) | Priced from pilot data, not guessed now |

## 5. Competition

| | Venues it sees | Executes both legs | Guards the hedge as a pair | On glasses | Decision record |
|---|---|---|---|---|---|
| Screen scanners (Coinglass, Arbitrage Scanner) | many | no | no | no | no |
| Liquidation guards (about 10 Heads Up entries) | one | no | **no** (one venue) | yes | no |
| HELM-style voice trading | one per order | no | no | yes | no |
| Conversate / meeting briefs | none | no | no | yes | no |
| **EYELINE Desk** | **five** | **yes, unwinds on failure** | **yes** | **yes** | **hash-chained journal** |

## 6. Careful with money

- **What you see is what you confirm.** A tap executes only the exact card id and revision you saw, shown for at least 400 ms, with a 1.2 s cancel window.
- **Both legs or none:** automatic unwind if leg 2 fails, and a loud `UNHEDGED` if the unwind fails too.
- **Caps:** at most $500 per leg whatever was said or swiped, plus a per-conversation action budget.
- **Testnet or paper only**, enforced in code: each client refuses any host but its testnet. API wallets and keys can't withdraw.
- **The guard measures each leg's own liquidation distance.** It uses whichever is closer: the venue's price, or a 3x margin budget per leg. It never trades by itself.
- **No financial advice.** Cards show computed facts with their sources and timestamps; numbers older than 2 minutes are never used.
- **Decision journal:** every offer, tap, refusal, cancel, fill, unwind, guard and funding settlement is appended to a SHA-256 hash chain. `npm run journal:verify` catches any edited, deleted or reordered line. It stores only your own words, never the other person's speech, never audio. Its heads are pinned on Base Sepolia every 15 min when it changed (`npm run journal:proof` checks them without keys).

## 7. Proof

**Live paper desk.** It started 2026-11-26 07:00 UTC under a fixed rule, written before any result: *up to 3 pairs, best net APR first (7-day hold, after fees and slippage). Each needs net ≥ 15%, breakeven ≤ 72 h, and a spread that actually settled at ≥ 15% APR over the last 24 h. $1,000/leg on paper twins, re-checked every 30 min, held until a flip or the guard.* At 07:00 UTC the engine opened SKHYNIX, CC and EVAA (short Binance / long Bybit). Funding is booked from what the venues actually settled, so downtime can't distort it. Results are reported whatever they are.

**What happened, from the journal (UTC):**
- **Nov 26 08:00:** CC's carry flipped (−89% APR right after a settlement).
- **16:31:** SKHYNIX flipped (−28%). Two Binance settlements at 23:00 then cost its short $19.16.
- **EVAA fell by a third** on Bybit, from 3.07 at entry to a mark low of 2.01. The guard went to attention at 17:27 and to **urgent at 02:56 on Nov 27 (5.4% from liquidation)**.
- **In the 03:10 five-minute candle, Bybit's mark crossed the long leg's liquidation price (2.0648 at 3x).** That was 13 to 18 minutes after the guard went urgent.
  - The hedge was fine: the Binance short had gained what the long lost. The leg was not.
  - Booked as a liquidation: the long's whole isolated margin, −$333.33. The Binance short was left open and unhedged.

**Two gaps in our own experiment, found and fixed on Nov 27 06:30:**
1. **The rule wasn't in the code.** The experiment journaled every flip and guard but never acted on them, so it did not do "held until a flip or the guard".
   - Now it closes both legs on a flip or an urgent guard, and closes the leftover leg of an unhedged pair, once both books answer.
   - A wearer's own pairs still move only on a tap.
   - Had the rule been in the code, all three pairs would have closed on day one: CC at 08:00, SKHYNIX at 16:31 and EVAA at 02:56, before its liquidation. That is not booked; it only shows what the rule would have done.
2. **Paper legs couldn't be liquidated.** Now they are, when the venue's mark reaches the leg's liquidation price.
   - Bybit's public mark-price candles catch a wick between two 30 s samples, or a gap while the desk was down.
   - That code booked the EVAA liquidation above from Bybit's history. The journal entry carries both the moment it happened and the time it was booked.

**A third gap, found and fixed on Nov 28 08:16: a coin opened a second time got its first fills back.**
- **What happened:** the experiment named its orders by coin alone. A paper venue returns the old fill for an order name it has seen (one card, one fill), so no position was opened when TRUMP reopened (Nov 27 18:23) and WLFI reopened (Nov 28 05:23). Both pairs were recorded on their first opens' fills.
- **Why it showed:** WLFI really had fallen 54% since (0.0414 to 0.0191 on Bybit). Its replayed long at 0.0417 was booked as liquidated in the same second, and its short as a +$545 gain. The status line said **+$99.42**; the real result was **−$108.65**.
- **The fix:**
  - Both pairs are now void: journaled once with the reason, kept for the record, and left out of every total, including the funding shown on the lens and in Telegram.
  - Each open now gets its own order name.
  - The executor refuses any fill that already belongs to a pair.

The rule itself did not change, and nothing was rewritten: the journal is append-only and `npm run journal:verify` passes.

| As of (UTC) | Pairs | Funding booked | Fees | Price (both legs) | Net | Journal |
|---|---|---|---|---|---|---|
| Nov 27 06:32 | 3 opened. EVAA unhedged after its long leg's liquidation; its Binance short closes once Binance's book answers | −$15.07 | −$3.15 | −$83.92 | **−$102.14** | verifies |
| Nov 27 07:10 | 3 opened, 2 closed by the rule: SKHYNIX on its flip (−$10.12) and EVAA's leftover Binance short (−$79.56). CC open. The two free slots refill at the rule's next 30-min check | −$15.07 | −$4.62 | −$70.96 | **−$90.66** | verifies |
| Nov 27 11:15 | 7 opened, 4 closed by the rule. JUP and WLFI opened at 07:22 and closed on flips at 08:01, 39 min in (−$6.24 together). NEAR and TRUMP took the free slots. CC, NEAR and TRUMP are open | −$14.92 | −$10.62 | −$74.18 | **−$99.72** | verifies |
| Nov 28 08:16 | 9 opened, 9 closed by the rule, plus the 2 void pairs, not counted. Since 11:15, CC, NEAR, TRUMP, WLD and XPL closed on flips. None open; the rule refills at its next 30-min check | −$14.05 | −$17.52 | −$77.07 | **−$108.65** | verifies |
| Nov 29 04:30 | 18 opened, 17 closed by the rule, plus the 2 void pairs, not counted. Since Nov 28 08:16: 9 opened, 8 closed on flips after 0.5 to 5.6 h, none liquidated. TRUMP is open (since Nov 28 22:05) | −$10.47 | −$34.44 | −$89.63 | **−$134.58** | verifies |
| Nov 29 09:00 | 21 opened, 19 closed by the rule, plus the 2 void pairs, not counted. Since 04:30, WLFI, XPL and XMR opened; TRUMP (after 9.9 h) and XMR (after 0.8 h) closed on flips at 08:01:15 and 09:00:15, each within 75 s after a top-of-hour settlement. WLFI and XPL are open | −$9.39 | −$39.41 | −$91.86 | **−$140.70** | verifies |
| Nov 29 12:15 | 23 opened, 20 closed by the rule, plus the 2 void pairs, not counted. Since 09:00, WLD opened (09:10); WLFI closed on a flip at 12:01:24, 84 s after a top-of-hour settlement (−$2.74), and reopened at 12:10. XPL, WLD and WLFI are open. Here `desk:run` handed the desk to the server, which runs the same rule from the same state | −$8.49 | −$42.42 | −$93.34 | **−$144.29** | verifies |

The desk keeps running after this row; `npm run desk:run -- --status` prints the live total.

**What three days show:**
1. **The carry itself was not where the money went.** It went in the exact moment EYELINE is built for: one leg liquidated while its hedge was fine, minutes after the guard went urgent, with nobody there to tap.
2. **A single reading right after a settlement is noise.** JUP and WLFI closed on one reading taken 77 s after Bybit's 08:00 settlement on Nov 27:
   - Bybit's predicted rate swung to −0.040%/4h on JUP and −0.023%/4h on WLFI, a carry of −57% and −23% APR.
   - Both came back: WLFI was at +34% by 08:08 and JUP at +17% by 08:21.
   - The fixed rule closed both pairs anyway, paying a second round of fees for 39 minutes of carry.
   - CC's flip right after the 08:00 settlement on Nov 26 (−89%) had the same pattern. SKHYNIX's flip was real: two Binance settlements then cost its short $19.16.
   - Day two again: four of the five later flip closes came within 100 s after a top-of-hour settlement (NEAR 15:00:39, TRUMP 16:01:40, WLD 05:00:44, XPL 08:00:17).
   - The product's flip card should wait for a second reading outside the settlement minute. The experiment keeps its rule as written.
3. **Short holds pay fees, not carry.** Since Nov 28 08:16 the rule opened 9 pairs. The 8 that closed lasted 0.5 to 5.6 h, every one ended by a flip, and the 9 together booked +$3.58 of funding against −$16.92 of fees.
   - The two biggest carries it opened, XMR at 377% and 1,259% net APR, flipped after 37 min and 1.9 h. A predicted rate that size is a swing, not a carry.
   - Six of the eight closes again came within 4 min after a top-of-hour settlement (XMR 12:00:15, XMR 13:00:17, ADA 16:02:12, TRUMP 20:02:32, WLFI and LIT 00:03:54).

**Survey** ([SURVEY.md](SURVEY.md)): written, not sent yet: 5 questions for crypto contacts, ending with the pilot ask. No answers are reported here; only real answers ever will be.

**Pilot sign-ups:** counted by the bot (`/pilot` payments are stored in `.data/pilot.json`).

## 8. Hard questions

| Question | Answer |
|---|---|
| "Carry compresses. sUSDe paid ~4.7% in late 2026." | We sell the tooling around carry (board, paired execution, guard, journal), not a yield promise. The desk also earns its keep on hedges people already hold. |
| "Why would anyone trade from glasses?" | They don't browse from glasses. They react: a leg near liquidation, a flip. Those moments arrive away from screens, and both-legs-in-one-tap is the action they need. |
| "Regulation?" | No custody and no advice. Trading and licensing stay with the venues; EYELINE is display, voice and confirm. Hackathon builds are testnet or paper. |
| "Your network can't reach Binance or OKX." | Geo-blocks are respected, never circumvented. The registry routes around unavailable venues automatically, and each adapter is ready for legitimate access. |
| "$5 is too cheap to matter." | It isn't the business; it is the test of willingness to pay. Rebates follow notional (section 4) and pass the pilot fee at $1,000/leg. |
| "Platform risk on Even?" | The engine, the venues and the journal are glasses-agnostic, and the open conversation-kit already targets other heads-up displays. |
