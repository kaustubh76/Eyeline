# Recording the demo video (≤ 3 minutes)

The jury scores usefulness (30%), read & write (25%), execution (20%), display/voice UX (15%) and business/safety (10%); each shot below maps to one of those.

**One story:** you're in a meeting; the desk runs underneath. A carry goes on from your own words, one leg nears liquidation, one tap saves the hedge, and Telegram has the record. Record in the Even Hub simulator. Everything on the lens is live except the price shock, which the lens labels **DEMO PRICE**.

## Before you record

1. `npm run doctor`: the desk lines should show Bybit, HL and Deribit up (Binance may be "funding only", OKX down; both are fine).
2. **Real legs (strongly recommended):**
   - **Deribit testnet:** at test.deribit.com, sign up, claim test USDC, create an API key with trade scope, then set `DERIBIT_TESTNET_CLIENT_ID/SECRET`.
   - **Hyperliquid testnet:** authorize the API wallet at app.hyperliquid-testnet.xyz/API and claim mock USDC.
   - The doctor's `desk legs` line then says `HL testnet + Deribit testnet`, and the SOL pair fills on two real testnets.
   - Without them, legs trade on paper twins against live books, labelled `paper` on the lens.
3. **Telegram:** set the bot token and send `/start` once. Have `/desk`, `/journal`, `/proof` and `/pilot` ready to show.
4. **Paper desk:** keep the paper desk running since day one, through `npm run desk:run -- --experiment 3 --usd 1000` or the server itself. Stop `desk:run` before starting the server so the server owns the desk. Its numbers are the "+$X today" in shot 1.
5. **Start the stack:** run `npm run dev:server`, `npm run dev:glasses` and `npm run sim`, then pair once. Leave `npm run journal:anchor -- --watch` running: a tap on the journal card asks it to pin now (without it, the server pins by itself). Arrange the simulator on the left and Telegram desktop on the right.
6. **Open the simulator from your own Terminal** (`npm run sim`). macOS gives a simulator started by another app's process no microphone, only silence; the lens then says `MIC IS SILENT` 6 s into a conversation. If it does: System Settings → Privacy & Security → Microphone → Terminal on, and reopen.
7. **Dry run:** `npm run e2e:desk` (17 checks, 18 when a live carry clears the bar) and `node apps/glasses/scripts/sim-desk.mjs` (10 checks). Both end by pinning their throwaway journal with a separate demo wallet; create it once with `npm run wallet:setup -- --demo`.
8. **Keep the simulator window visible.** macOS pauses hidden web views.

## Shot list

| Time | Shot | Voice-over |
|---|---|---|
| 0:00–0:15 | Title card: *"Never lose one leg of the hedge."* Then the lens, swiping to the Desk view: `DESK 3 pairs \| +$X today` | "I run funding carry across five exchanges. My day is meetings. This is my desk, on my glasses." |
| 0:15–0:40 | Menu → **Start conversation**. The other person: "Funding on SOL is crazy right now." The lens shows `OK/NO: funding is … on 4 of 5 venues` with `source: Bybit +0.010% \| HL -0.008% /8h` | "Every claim is checked against every venue, by name. And that spread between Bybit and Hyperliquid is money." |
| 0:40–1:10 | You: "Put on the SOL carry, 200 a leg." Framed `▶ OPEN SOL CARRY $200/LEG?` · `short Deribit testnet \| long HL testnet`. **Swipe** to $300, back to $200, **tap**. `SENDING 2 LEGS` then `DONE: SOL PAIR OPEN` with both fills | "My words become a two-leg decision. One tap: both legs, two real exchanges. If the second leg failed, the first would be unwound automatically." |
| 1:10–1:45 | Menu → **Desk demo**. The scripted shock hits the pair you just opened. `▶ SOL SHORT LEG 7% FROM LIQ` interrupts · `Deribit testnet \| liq … \| mark …` · `DEMO PRICE \| HL testnet leg +$48, safe`. **Tap** `trim both 25%`, then `DONE: TRIMMED BOTH 25%` · `hedge intact` | "This is the moment that costs money: one leg about to be liquidated while its hedge is fine. Margin is siloed per exchange, so single-venue tools can't see it. One tap trims both legs together." |
| 1:45–2:15 | The journal card follows on the lens: today's entries, how many are pinned, the wallet `0xc05A…F005`. **Tap**: `PINNING ON BASE`, then `PINNED ON BASE: BLOCK n` about 10 s later. Then Telegram desktop: the alert that arrived during the shock, `/desk` (pairs, funding, fees, net, distance to liquidation), `/journal` (the CSV and its pin) and `/proof` | "Every offer, tap, fill and alert goes into a hash-chained journal, and one more tap pins it on Base with EYELINE's Coinbase wallet. Away from the glasses, Telegram tells me; it never trades. Rewrite one line, or the whole day, and the proof fails." |
| 2:15–2:40 | `docs/BUSINESS.md` section 7: the live paper desk's rule and its numbers, then `/pilot` → the Stars subscription sheet | "The engine has run a paper desk on live data since Thursday, under a fixed rule, reported whatever the result. That night it lived this exact moment: the guard went urgent, nobody was there to tap, and the Bybit leg was liquidated while its hedge was fine. The pilot is five dollars a month, paid in Telegram." |
| 2:40–3:00 | Split: the safety list, `npm test` (436), `npm run e2e:desk` (17/17, or 18/18 with a live carry) | "Testnet or paper only, enforced in code. Both legs or none. Money moves only on a tap of the exact card you saw." |

### If the real testnet legs aren't set up

Shot 3 shows `short Bybit paper | long HL paper`. Say "paper twins filling against the live order books" instead of "two real exchanges". Everything else stays the same.

## Voice separation beat (20 s, with a second person; use it instead of 0:15–0:40 to show who is talking)

Before recording, once: menu → **My voice** → tap **teach** → read the three lines (about 15 s).

To trade on your own Hyperliquid venue instead of the demo book (needs `HYPERLIQUID_API_WALLET_PRIVATE_KEY` in `.env`): run `npm run testnet:seed reset` (a fresh $1,000 paper book plus a SOL long to trim), then start the server with `DEMO_EXCHANGE=live`. Every order card then says **HL paper**, and fills come from Hyperliquid's live mainnet book; nothing is signed. Keep the simulator visible while recording.

| Shot | What to say |
|---|---|
| Menu → **My voice** → tap **test**. You talk: `YOU .8x`. Your friend talks: `NOT YOU .1x` | "EYELINE learned my voice in fifteen seconds, on my own machine. Only numbers are stored, never audio." |
| Start a conversation. Your friend: "Honestly, I'll trim half my SOL." → `THEM: TRIM 50% SOL · their trade, nothing to confirm`. You: "I'll trim half my SOL." → `▶ TRIM 50% SOL? · reduce-only \| your voice` | "Same sentence, different person. The glasses don't know who's talking — EYELINE does, and only my voice can ever put a trade on my lens." |

For a voice segment with Local Whisper instead of Deepgram (no credits): start the server with `DEEPGRAM_API_KEY= npm run dev:server`.

## The café meeting (the copilot on its own, ~60 s; optional second video or a cut-in)

Menu → **Cafe demo**. It shows:

1. the brief (`NEXT: Rahul`, what you owe him, your book)
2. the SOL context card and `NO: funding…` with its source
3. `Q: your SOL?`
4. "I'll trim half my SOL", which becomes `▶ TRIM 50% SOL?`; tap, and `DONE`
5. the recap
6. the follow-up DM, sent as you on Telegram (needs your own Telegram account: `TELEGRAM_API_ID/HASH` in `.env`, then `npm run telegram:login`; without it the recap still arrives from the bot)

**To make the ETH long a real swap**, before recording:

```bash
npm run testnet:seed reset
COINBASE_TRADING=1 DEMO_EXCHANGE=live npm run dev:server
```

The café demo's ETH long ("I'm going long ETH here, stop at …") is then a real Base Sepolia swap from the Coinbase trading wallet: the lens shows `$5 Coinbase wallet | stop …`, then `swap | Coinbase wallet | stop …`, then the tx on the DONE card (`Coinbase wallet | tx 0x…`, `stop … set | EYELINE watches it`), and the recap carries the basescan link. The wallet holds 201.02 test USDC and 0.105 ETH for gas (Nov 29, 16:25 UTC). A tap that finds the pool drifted moves it back first, which wraps some of that ETH (0.042 on Nov 29, after four of the bot's buys); top up Base Sepolia ETH at the wallet's address if `npm run trader:status` asks for it.

`npm run e2e:sim` drives it automatically.
