import {
  ConversationPipeline,
  renderCard,
  ScriptedStt,
  statusCard,
  type Card,
  type Gesture,
  type Intent,
  type Quote,
  type SpeakerRole,
  type SttEngine,
} from '@eyeline/conversation-kit';
import { buildBrief } from './brief.js';
import type { Fill } from './exchange/types.js';
import type { CalendarEvent } from './integrations/google.js';
import { buildRecap, followupHtml, recapLens, recapPlainText, recapSections, recapTelegramHtml, type Recap } from './recap.js';
import type { Services } from './services.js';

/** Messages from the server to the glasses app. */
export type ToGlasses =
  | { t: 'card'; id: string; kind: Card['kind']; text: string }
  | { t: 'clear' }
  | { t: 'state'; session: 'idle' | 'live' | 'wrapping'; stt: string; note?: string }
  | { t: 'transcript'; speaker: SpeakerRole; text: string; final: boolean };

export type InputSource = 'ring' | 'right' | 'left' | 'unknown';

/**
 * One wearer's link to EYELINE. Holds at most one live conversation session.
 *
 * Gestures (one source of truth, documented in the README):
 *   ring  tap      -> do what the card offers (trim, open, save)
 *   ring  2x       -> hide card
 *   ring  swipe up -> show your book / next-meeting brief
 *   any   hold     -> bookmark this moment into the recap
 *   temple 2x      -> start / end the conversation session
 */
export class Wearer {
  private pipeline: ConversationPipeline | null = null;
  private stt: SttEngine | null = null;
  private pumpTimer: ReturnType<typeof setInterval> | null = null;
  private fills: Fill[] = [];
  private startedAt = new Date();
  private meeting: CalendarEvent | null = null;
  private lastTranscript = '';
  private busy = false;
  recaps: Recap[] = [];

  constructor(
    private readonly s: Services,
    private readonly send: (m: ToGlasses) => void,
    private readonly log: (m: string) => void = () => {},
  ) {}

  get live(): boolean {
    return this.pipeline !== null;
  }

  get engine() {
    return this.pipeline?.engine ?? null;
  }

  async hello(): Promise<void> {
    this.state('idle');
    await this.showBrief();
  }

  private state(session: 'idle' | 'live' | 'wrapping', note?: string) {
    this.send({ t: 'state', session, stt: this.s.sttName, note });
  }

  private showCard(card: Card | null) {
    if (!card) this.send({ t: 'clear' });
    else this.send({ t: 'card', id: card.id, kind: card.kind, text: renderCard(card) });
  }

  async showBrief(override?: CalendarEvent): Promise<void> {
    const { card, meeting } = await buildBrief(
      { google: this.s.google, notes: this.s.notes, positions: this.s.exchange },
      this.pipeline?.nowMs ?? 0,
      override,
    );
    this.meeting = meeting;
    if (this.pipeline) this.pipeline.engine.push(card);
    else this.showCard(card);
  }

  /** Start a session. `scripted` uses a ScriptedStt for the demo replay. */
  async start(opts: { scripted?: ScriptedStt; meeting?: CalendarEvent } = {}): Promise<boolean> {
    if (this.pipeline) return true;
    const stt = opts.scripted ?? this.s.makeStt?.() ?? null;
    if (!stt) {
      this.state('idle', 'No speech-to-text key: set DEEPGRAM_API_KEY or OPENAI_API_KEY (or run the demo).');
      return false;
    }
    if (opts.meeting) this.meeting = opts.meeting;
    this.stt = stt;
    this.fills = [];
    this.startedAt = new Date();
    this.pipeline = new ConversationPipeline({
      stt,
      providers: { market: this.s.exchange, positions: this.s.exchange, facts: this.s.facts, notes: this.s.notes },
      canExecute: true,
      onTranscript: (seg) => {
        if (seg.isFinal) this.lastTranscript = seg.text;
        this.send({ t: 'transcript', speaker: seg.speaker, text: seg.text, final: seg.isFinal });
      },
    });
    this.pipeline.engine.onCard((c) => this.showCard(c));
    try {
      await this.pipeline.start();
    } catch (e) {
      this.pipeline = null;
      this.state('idle', `Speech-to-text failed to start: ${(e as Error).message}`);
      return false;
    }
    this.pumpTimer = setInterval(() => this.pipeline?.engine.pump(), 500);
    this.state('live');
    this.showCard(statusCard('LISTENING', ['cues appear as you talk', 'hold: bookmark | 2x temple: end'], 0, 10));
    setTimeout(() => {
      if (this.pipeline && !this.pipeline.engine.current) this.send({ t: 'clear' });
    }, 2500);
    this.log('session started');
    return true;
  }

  pushAudio(pcm: Uint8Array, role: SpeakerRole): void {
    this.pipeline?.push(pcm, role);
  }

  /** Advance the session clock (scripted replay). */
  advance(ms: number): void {
    this.pipeline?.advance(ms);
    this.pipeline?.engine.pump();
  }

  async drain(): Promise<void> {
    await this.pipeline?.drain();
  }

  async input(gesture: Gesture, source: InputSource): Promise<void> {
    if (source !== 'ring' && gesture === 'double_click') {
      await (this.pipeline ? this.stop() : this.start());
      return;
    }
    if (!this.pipeline) {
      if (gesture === 'click') await this.start();
      else if (gesture === 'up') await this.showBrief();
      return;
    }
    const engine = this.pipeline.engine;
    if (gesture === 'long_press') {
      engine.ledger.notes.push({ tMs: this.pipeline.nowMs, speaker: 'self', item: { text: `Bookmarked: "${this.lastTranscript}"` } });
      engine.push(statusCard('BOOKMARKED', [clipQuote(this.lastTranscript)], this.pipeline.nowMs, 40));
      return;
    }
    if (gesture === 'up') {
      await this.showBrief();
      return;
    }
    if (gesture === 'down') {
      engine.act('double_click');
      this.send({ t: 'clear' });
      return;
    }
    const intent = engine.act(gesture);
    if (intent) await this.execute(intent);
  }

  private async execute(intent: Intent): Promise<void> {
    if (this.busy) return;
    const engine = this.pipeline?.engine;
    const now = this.pipeline?.nowMs ?? 0;
    this.busy = true;
    try {
      if (intent.type === 'reduce') {
        engine?.push(statusCard(`SENDING: TRIM ${intent.symbol}`, ['reduce-only market order'], now, 95));
        const fill = await this.s.exchange.reduce(intent.symbol, intent.fraction);
        this.fills.push(fill);
        engine?.push(fillCard(fill, now));
      } else if (intent.type === 'open') {
        engine?.push(statusCard(`SENDING: ${intent.side.toUpperCase()} ${intent.symbol}`, [`$${this.s.config.binance.defaultNotionalUsd} testnet`], now, 95));
        const fill = await this.s.exchange.open(intent.symbol, intent.side, this.s.config.binance.defaultNotionalUsd, intent.stop);
        this.fills.push(fill);
        engine?.push(fillCard(fill, now));
      } else if (intent.type === 'note') {
        engine?.push(statusCard('SAVED TO RECAP', [], now, 30));
      }
    } finally {
      this.busy = false;
    }
  }

  /** End the session: build the recap, deliver it, schedule the follow-up. */
  async stop(): Promise<Recap | null> {
    const p = this.pipeline;
    if (!p) return null;
    this.state('wrapping');
    if (this.pumpTimer) clearInterval(this.pumpTimer);
    await p.stop();
    this.pipeline = null;
    const ledger = p.engine.ledger;

    const symbols = [...new Set(ledger.mentions.map((m) => m.symbol))];
    const quotesNow = new Map<string, Quote | null>();
    await Promise.all(symbols.map(async (s) => quotesNow.set(s, await this.s.exchange.getQuote(s).catch(() => null))));

    const transcript = ledger.transcript.map((t) => `${t.speaker === 'self' ? 'You' : 'Them'}: ${t.text}`).join('\n');
    const gist = this.s.llm && transcript ? await this.s.llm.gist(transcript).catch(() => null) : null;

    const recap = buildRecap({
      ledger,
      durationMs: p.nowMs,
      startedAt: this.startedAt,
      withWhom: this.meeting?.attendees[0],
      fills: this.fills,
      quotesNow,
      gist,
    });
    this.recaps.push(recap);

    const sentTo: string[] = [];
    const tasks: Promise<void>[] = [];
    if (this.s.telegram?.linked) {
      tasks.push(this.s.telegram.send(recapTelegramHtml(recap)).then((ok) => void (ok && sentTo.push('Telegram'))).catch((e) => this.log(`telegram: ${e}`)));
    }
    if (this.s.notion) {
      tasks.push(this.s.notion.createRecap(recap.title, recapSections(recap)).then((url) => void (url && sentTo.push('Notion'))).catch((e) => this.log(`notion: ${e}`)));
    }
    if (this.s.google) {
      const g = this.s.google;
      tasks.push(
        g.createDraft(undefined, `Notes: ${recap.title}`, recapPlainText(recap))
          .then((id) => void (id && sentTo.push('Gmail draft')))
          .catch((e) => this.log(`gmail: ${e}`)),
      );
      const dated = recap.followups.filter((f) => f.due);
      if (dated.length) {
        tasks.push(
          Promise.all(dated.map((f) => g.quickAdd(`${f.text.replace(/[.!?]$/, '')} ${f.due}`)))
            .then(() => void sentTo.push('Calendar'))
            .catch((e) => this.log(`calendar: ${e}`)),
        );
      }
    }
    await Promise.all(tasks);

    const lens = recapLens(recap, sentTo);
    this.showCard(statusCard(lens.title, lens.lines, 0, 50));
    this.state('idle');
    this.scheduleFollowup(recap);
    this.log(`session ended -> ${sentTo.join(', ') || 'local only'}`);
    return recap;
  }

  private scheduleFollowup(recap: Recap): void {
    if (!this.s.telegram) return;
    const tg = this.s.telegram;
    const t = setTimeout(async () => {
      const quotes = new Map<string, Quote | null>();
      await Promise.all(Object.keys(recap.mentionPrices).map(async (s) => quotes.set(s, await this.s.exchange.getQuote(s).catch(() => null))));
      const html = followupHtml(recap, quotes);
      if (html) await tg.send(html).catch(() => undefined);
    }, this.s.config.followupDelayMs);
    t.unref?.();
  }

  dispose(): void {
    if (this.pumpTimer) clearInterval(this.pumpTimer);
    void this.pipeline?.stop();
    this.pipeline = null;
  }
}

function clipQuote(s: string): string {
  return s.length > 28 ? `"${s.slice(0, 25)}..."` : `"${s}"`;
}

function fillCard(f: Fill, now: number): Card {
  if (!f.ok) return statusCard(`FAILED: ${f.symbol}`, [f.error ?? 'order rejected', 'nothing was changed'], now, 96);
  const px = f.avgPrice ? ` @ ${f.avgPrice.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : '';
  return statusCard(`DONE: ${f.side} ${f.qty} ${f.symbol}`, [`filled${px}`, f.venue, f.orderId ? `order ${f.orderId}` : ''], now, 96);
}
