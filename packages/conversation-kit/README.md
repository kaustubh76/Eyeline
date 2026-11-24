# @eyeline/conversation-kit

A glasses-agnostic conversation pipeline for smart-glasses apps:

```
16 kHz PCM + speaker role  ->  streaming STT  ->  speaker attribution
  ->  detection (coins, calls, claims, questions, follow-ups)
  ->  calm card engine (one card, <= 5 lines, cooldowns, urgency)
  ->  your renderer (Even Hub text container, MentraOS layout, console)
```

```ts
import { ConversationPipeline, DeepgramStt, renderCard } from '@eyeline/conversation-kit';

const pipeline = new ConversationPipeline({
  stt: new DeepgramStt({ apiKey: process.env.DEEPGRAM_API_KEY! }),
  providers: { market, positions, facts, notes }, // all optional
  canExecute: true,
});
pipeline.engine.onCard((card) => lens.show(card ? renderCard(card) : ' '));
await pipeline.start();

// for every G2 audio event:
pipeline.push(event.audioPcm, event.speakerRole); // 'self' | 'other' | 'unknown'

// for every ring tap:
const intent = pipeline.engine.act('click'); // { type: 'reduce', symbol: 'SOL', fraction: 0.5 } ...
```

- **Providers** are small interfaces (`MarketProvider`, `PositionProvider`, `FactProvider`, `NotesProvider`). Plug in any exchange, notes store or data source.
- **Speaker attribution** uses the G2's per-frame `speakerRole` on the audio clock, not wall time, so it stays aligned with STT timestamps.
- **Calm by default:** `minGapMs` 6 s, `entityCooldownMs` 45 s, `holdMs` 9 s; only priority >= 80 interrupts.
- **Firmware-safe text:** `renderCard` outputs ASCII only, at most 5 lines of 32 columns.

MIT
