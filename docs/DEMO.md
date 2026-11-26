# Recording the demo video (≤ 3 minutes)

The jury scores usefulness (30%), read & write (25%), execution (20%), display/voice UX (15%) and business/safety (10%). Every shot below maps to one of those. Record in the Even Hub simulator; everything on the lens is real except the scripted lines in segment 2.

## Before you record

1. `.env`: a testnet venue (a Hyperliquid API wallet in `HYPERLIQUID_TESTNET_AGENT_KEY`, a Bybit AI sub-account via `npm run bybit:login`, or Binance testnet keys; `npm run doctor` shows which one passed), Telegram bot token (send `/start` to it), Telegram account (`npm run telegram:login`), `TELEGRAM_WATCH=<a test group or contact>`, `TELEGRAM_MY_NAMES=<your first name>`.
2. For real orders on camera: `npm run testnet:seed` (opens a small **SOL long** on that venue), then set `DEMO_EXCHANGE=live`.
3. For the follow-up DM: `DEMO_COUNTERPART_TELEGRAM=@<a second account you control>`.
4. `FOLLOWUP_DELAY_MS=60000` if you want to show the "since you discussed it" nudge.
5. Run `npm run dev:server`, `npm run dev:glasses`, `npm run sim`. Pair once. Arrange: simulator (glasses + phone screen) on the left, Telegram desktop on the right.
6. Dry run once with `npm run e2e:sim` to make sure the market sources and pairing are up.
7. While recording, keep the simulator window visible: macOS pauses the web view of a hidden window, so cards would pile up unseen. A double tap on an *empty* lens opens the exit dialog. The simulator has no dialog, so EYELINE closes; restart the simulator if that happens.

## Shot list

| Time | Shot | What to say (voice-over) |
|---|---|---|
| 0:00–0:12 | Title card, then the simulator lens with the status line | "Every crypto meeting has the moment someone mentions a coin and you look at your phone. EYELINE keeps that moment in your line of sight." |
| 0:12–0:25 | Glasses menu (tap-then-hold) → **Cafe demo**. The brief: `NEXT: Rahul in 2m`, note, `you owe…`, book | "Before the meeting: who it is, what I owe him from last time, my book." Tap to start. |
| 0:25–1:05 | The scripted meeting: SOL context card (dim), `NO: funding…` with its **source** line, `Q: your SOL?` | "Prices and the fact check are live — that NO comes from real funding data, and it names the venue. When he asks about my position, only I see the answer." |
| 1:05–1:30 | "I'll trim half my SOL" → framed `▶ TRIM 50% SOL?` → swipe once to show 75%, swipe back → **tap** → `SENDING … 2x to cancel` → `DONE` with the order id | "What I say becomes a decision. Swipe changes the size, one tap sends a reduce-only order to a real testnet." |
| 1:30–1:50 | "Long ETH, stop at …" → `▶ OPEN LONG ETH` → tap → `DONE … stop … set` | "Capped size, protective stop placed, and if the stop ever failed the lens would say so." |
| 1:50–2:15 | A message arrives in the watched Telegram chat mentioning SOL → `TG … ` card with `> In a meeting - back in ~20 min` → **tap** → show it arrive in Telegram desktop, sent as you | "Only what matters breaks through: it mentions a coin I hold. One tap replies as me. No message ever goes to an AI." |
| 2:15–2:40 | Recap on the lens → tap → `SEND TO @…?` with the message → tap → the DM arrives in the second account; the bot recap with its button in Telegram | "After the meeting: the recap, and my follow-up to him — on Telegram, where crypto actually does business." |
| 2:40–3:00 | Split: the safety list from the README, `npm test` output, the kit | "Testnet only, enforced in code. Nothing happens without a tap on the exact card you saw. Audio is never stored. 188 tests, and the pipeline is open source." |

## Voice separation beat (20 s, with a second person; use it instead of 1:50–2:15 if Telegram isn't set up)

Before recording, once: menu → **My voice** → tap **teach** → read the three lines (about 15 s).

| Shot | What to say |
|---|---|
| Menu → **My voice** → tap **test**. You talk: `YOU .8x`. Your friend talks: `NOT YOU .1x` | "EYELINE learned my voice in fifteen seconds, on my own machine. Only numbers are stored, never audio." |
| Start a conversation. Your friend: "Honestly, I'll trim half my SOL." → `THEM: TRIM 50% SOL · their trade, nothing to confirm`. You: "I'll trim half my SOL." → `▶ TRIM 50% SOL? · reduce-only \| your voice` | "Same sentence, different person. The glasses don't know who's talking — EYELINE does, and only my voice can ever put a trade on my lens." |

For a voice segment with Local Whisper instead of Deepgram (no credits): start the server with `DEEPGRAM_API_KEY= npm run dev:server`.

## Optional live segment (instead of 0:25–1:05)

Start a real conversation (**Start conversation**) and speak: "Are you still long Solana?" … "I'll trim half my SOL into this bounce." Local Whisper transcribes on your Mac (about one second behind you). With your voice taught (above), EYELINE tells your lines from the other person's by voice; without it, it decides from the grammar.
