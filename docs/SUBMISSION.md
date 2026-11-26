# EYELINE — DoraHacks submission text

**Tracks:** 03 · Exchanges & Stocks (primary; Hyperliquid, Bybit and Binance testnets) and 01 · Messaging (Telegram). Also entered for **Best Telegram integration**.

## One line

A conversation copilot for crypto people on Even G2: your position, live fact checks and one-tap actions appear while you keep eye contact — and the follow-up goes out on Telegram, as you.

## The problem

In every crypto meeting someone mentions a coin, and the other person breaks eye contact to check a price, their position or a Telegram ping. The context that matters moves during the conversation, and the follow-up happens on Telegram, not email. Existing tools prepare you beforehand (Conversate's prep notes) or summarize afterwards; none put your live book, the facts and the action in your line of sight in the moment.

## Who it is for

People whose job is conversations about money: fund managers, BD leads, OTC desks, traders and KOLs.

## How it works

- **Listen:** G2's microphone streams to your own EYELINE server; speech-to-text runs locally (Whisper) or on Deepgram. **Who is talking is our own voice separation:** G2 doesn't reliably say, so EYELINE learns your voice once on the lens (three lines read aloud, each checked) and a local speaker model scores speech as it is spoken. Someone else's "I'll trim half my SOL" becomes *their trade, nothing to confirm*; yours becomes a decision marked *your voice*. Voice can only ever remove a trade card, never add one.
- **Read:** when a coin comes up, your position and live price appear, dimmed. A checkable claim ("funding is negative") is verified against real venues — Binance futures, Bybit, Hyperliquid — and shows NO only with real data, naming the source. A question about your position shows you the truth privately.
- **Write:** what *you* say ("I'll trim half my SOL", "long ETH here, stop at 1,610") becomes a framed decision; swipe to resize, tap to send a reduce-only or capped order with a protective stop to a **testnet** exchange (Hyperliquid, Bybit or Binance). A Telegram message from a chat you picked that mentions your coin breaks through with a context-aware reply; one tap sends it from your own account.
- **After:** the recap goes to Telegram (and Notion/Gmail/Calendar when connected) with a one-tap follow-up DM to the person you met, drafted from what you promised. A day later: what each coin did since you discussed it.

## Why it is safe

Testnet only, enforced in code. A tap executes only the exact card (id + revision) the wearer saw for ≥ 400 ms, with a 1.2 s cancel window; per-conversation caps; stop failures are surfaced. No verdicts from synthetic data. Audio is never stored. Your voiceprint is numbers only, on your own server, created after a consent tap and deletable from the lens; other people's voices are scored in memory and dropped. Telegram content never goes to an AI; nothing is sent without a tap.

## Built and verified

TypeScript monorepo: G2 plugin (Even Hub SDK 0.0.16), Node server, MIT-licensed `@eyeline/conversation-kit`. 188 unit tests (including Hyperliquid's official signing vectors, plus a keyless live signature check against its testnet, and a truth table proving voice can only remove a trade card), a 15-check end-to-end over the real WebSocket protocol (including a dropped connection resumed mid-conversation and real speech through local Whisper; 27 checks with voice separation: a voice taught on the lens, then told apart from another), an 11-check run on the real glasses runtime in the Even Hub simulator driven through its automation API, and a reproducible voice-separation evaluation (`npm run voice:eval`, docs/VOICE.md).

## Feature requests (up to 5)

1. **Even Hub:** change a container's border or visibility without a full page rebuild.
2. **Even Hub:** document what `speakerRole` and the per-frame `direction` tag mean on G2 (and emit them in the simulator), or expose a wearer-speech flag — every listening app has to tell the wearer apart; we built our own voice separation to do it.
3. **Even Hub:** a small persistent tile while a plugin is not in the foreground.
4. **Bybit:** an endpoint that says whether an account may place orders; today only an order reveals a regional block (10024).
5. **Telegram:** Bot API read/reply access to user-chosen private chats without Premium.

## Links

- Repository: https://github.com/kaustubh76/Eyeline (README → "Try it")
- Demo video: _add link_
- Package: `apps/glasses/eyeline.ehpk` built with `npm run pack` (optional)
