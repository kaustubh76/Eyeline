# @eyeline/conversation-kit

A glasses-agnostic conversation pipeline for smart-glasses apps, built for Even Realities G2:

```
16 kHz PCM + speaker role -> speech-to-text -> speaker attribution
  -> detection (coins, calls, trims, claims, questions, follow-ups)
  -> calm card engine (one card, cooldowns, urgency, confirm checks)
  -> layoutCard() fitted to the G2 font -> your renderer
```

```ts
import { ConversationPipeline, ChunkedStt, layoutCard } from '@eyeline/conversation-kit';

const pipeline = new ConversationPipeline({
  stt: new ChunkedStt({ transcribe: myWhisper }), // or DeepgramStt / ScriptedStt
  providers: { market, positions, facts, notes },  // all optional
  canExecute: true,
});
pipeline.engine.onCard((card) => lens.show(card ? layoutCard(card, pipeline.engine.nowMs) : null));
await pipeline.start();

// every G2 audio event:
pipeline.push(event.audioPcm, event.speakerRole); // 'self' | 'other' | 'unknown'

// every tap, with the card the wearer actually saw:
const r = pipeline.engine.act('click', { cardId, rev, shownForMs });
if (r.ok) execute(r.intent); // e.g. { type: 'reduce', symbol: 'SOL', fraction: 0.5 }
```

- **Speech-to-text:** `DeepgramStt` (streaming; joins fragments into utterances, reconnects and replays unfinalized audio on the session clock, `flush()` for push-to-talk), `ChunkedStt` (VAD that learns the room + any transcriber, in spoken order), `ScriptedStt` (demos, tests).
- **Attribution:** `RoleTimeline` uses G2's per-frame `speakerRole` on the audio clock; `resolveSpeaker()` falls back to grammar when the role is unknown.
- **Detection:** `detect()` — decimal-safe, past tense and idioms never become trades, fraction before operation ("close half" = 50%), follow-up owners and due dates (`resolveDue`).
- **Engine:** `CueEngine` — one card at a time, cooldowns, urgent interrupts, swipe-adjustable decisions, 30 s expiry, mute, and `act()` that refuses stale, unread or expired cards.
- **Lens text:** `layoutCard()` fits title/body/hint to 530 px with Even's firmware glyph table (`@evenrealities/pretext`) and keeps only glyphs G2 renders. `charMetrics()` for other displays.
- **Protocol:** `@eyeline/conversation-kit/protocol` — the glasses<->server message types and menu items (types only on the glasses side).

MIT
