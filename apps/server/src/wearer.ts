import {
  ConversationPipeline,
  CueEngine,
  fmtPrice,
  G2_METRICS,
  isExecuting,
  layoutCard,
  LENS,
  lensSafe,
  shortDate,
  statusCard,
  VoiceTrack,
  type ActContext,
  type Card,
  type Gesture,
  type Intent,
  type LensFrame,
  type MenuItemId,
  type MicMode,
  type Position,
  type ScriptedStt,
  type SpeakerRole,
  type SttEngine,
  type ToGlasses,
  type Tone,
  type TranscriptSegment,
  type ViewName,
} from '@eyeline/conversation-kit';
import { bookCard, buildBrief, resolveCounterpart } from './brief.js';
import { deliverRecap } from './delivery.js';
import type { Exchange, Fill, VenueTerms } from './exchange/types.js';
import type { FactChecker } from './facts.js';
import { withTimeout } from './http.js';
import type { Meeting } from './integrations/agenda.js';
import { messageCard, relevance, smartReplies, withDictation, type InboxContext } from './integrations/telegram-inbox.js';
import type { InboxMessage } from './integrations/telegram-user.js';
import { buildRecap, recapLens, type Counterpart, type Recap } from './recap.js';
import type { Services } from './services.js';
import { VoiceTeacher, VoiceTester, type VoiceActivity, type VoiceUi } from './voice-enroll.js';
import type { StoredVoiceprint } from './voice-store.js';
import type { DeskEvent } from './desk/desk.js';
import { DeskLens } from './desk/lens.js';
import { JOURNAL_VIEW_KEY, journalCard, notPinnedCard, pinnedCard, pinningCard } from './journal-cards.js';
import { nothingNewDetail } from './anchor-service.js';
import { PreTradeRules, realizedPnl } from './rules.js';
import { dbfs, heardLine, micVerdict, pcmPeak, SoftGain, type MicStats } from './mic-check.js';

export interface StartOptions {
  scripted?: ScriptedStt;
  meeting?: Meeting;
  clock?: 'wall' | 'manual';
  /** Café demo: demo book + demo unlock list. */
  demo?: boolean;
  /** Use the configured exchange even in the demo (real testnet orders on camera). */
  liveExchange?: boolean;
}

interface Session {
  startedAt: Date;
  meeting: Meeting | null;
  counterpart?: Counterpart;
  counterpartTgId?: string;
  exchange: Exchange;
  facts: FactChecker;
  fills: Fill[];
  actions: number;
  notional: number;
  lastExecAt: number;
  bookmarks: string[];
  lastFinal: string;
  demo: boolean;
}

interface Dictation {
  key: string;
  stt: SttEngine | null;
  audioMs: number;
  done: Promise<string | null> | null;
}

const VIEWS: ViewName[] = ['book', 'desk', 'inbox', 'brief'];
const UNDO_MS = 1200;
const first = (n: string) => n.split(/[\s@]/)[0] ?? n;

/** A coin on a venue of its own (the Coinbase wallet's few test dollars): its label, and sizes up to its cap. */
function cardTerms(t: VenueTerms): { venueLabel: string; notionals?: number[]; defaultNotional?: number } {
  if (t.maxNotionalUsd === undefined) return { venueLabel: t.label };
  const max = t.maxNotionalUsd;
  const notionals = [...new Set([1, 2, 5, 10, 25, 50].filter((n) => n < max).concat(max))];
  return { venueLabel: t.label, notionals, defaultNotional: max };
}

/** Fill a few lens lines with a message, word by word, by rendered width. */
export function wrapLines(text: string, maxLines: number, maxPx: number = LENS.maxPx): string[] {
  const words = lensSafe(text).split(' ');
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (G2_METRICS.width(next) <= maxPx) cur = next;
    else {
      lines.push(cur);
      cur = w;
      if (lines.length === maxLines) break;
    }
  }
  if (lines.length < maxLines && cur) lines.push(cur);
  const used = lines.join(' ').length;
  if (used < lensSafe(text).length && lines.length) lines[lines.length - 1] = G2_METRICS.truncate(`${lines[lines.length - 1]} ...`, maxPx);
  return lines.slice(0, maxLines);
}

/** "3 lines, 14 s | match .86" */
export function voiceSummary(r: StoredVoiceprint): string {
  return `${r.lines.length} lines, ${Math.round(r.speechMs / 1000)} s | match ${r.loo.mean.toFixed(2).replace(/^0/, '')}`;
}

export function clientOrderId(cardId: string): string {
  return `eyl-${cardId}`.replace(/[^A-Za-z0-9_.:/-]/g, '').slice(0, 36);
}

/**
 * One wearer's link to EYELINE: the lens, the session, the decisions.
 * Survives socket reconnects (the Registry re-attaches it), so a Wi-Fi blip
 * never costs a conversation.
 */
export class Wearer {
  private sink: ((m: ToGlasses) => void) | null = null;
  private pipeline: ConversationPipeline | null = null;
  private readonly idle: CueEngine;
  private readonly bootAt = Date.now();
  private sess: Session | null = null;
  private wrapping = false;
  private mic: MicMode = 'off';
  private note: string | undefined;
  private pendingExec: { cancel: (why: string) => void } | null = null;
  /** Executing intents between the tap and the venue's answer (0 or 1). */
  private inFlight = 0;
  private dictation: Dictation | null = null;
  private frame: LensFrame | null = null;
  private status = '';
  private toastUntil = 0;
  private timers: ReturnType<typeof setInterval>[] = [];
  private viewTimer: ReturnType<typeof setInterval> | null = null;
  private serialChain: Promise<unknown> = Promise.resolve();
  private positionsCache: { at: number; list: Position[] } | null = null;
  private greeted = false;
  /** Teaching or testing the wearer's voice (owns the mic while it runs). */
  private voice: VoiceActivity | null = null;
  private voiceStats = { self: 0, other: 0, gray: 0, none: 0 };
  /** Sound received in this conversation, to tell a silent or missing mic from a quiet room. */
  private audio: MicStats = { ms: 0, peak: 0 };
  private audioCheck: ReturnType<typeof setTimeout> | null = null;
  /** Quiet speech is lifted before speech-to-text (a new one each conversation). */
  private lift = new SoftGain();
  /** The first real sound of a live conversation has been announced ("mic on: talk now"). */
  private soundHeard = false;
  lastRecap: Recap | null = null;

  constructor(
    readonly deviceId: string,
    private readonly s: Services,
  ) {
    this.idle = new CueEngine({ providers: {}, now: () => Date.now() - this.bootAt });
    this.idle.onCard((c) => this.render(c, this.idle));
    this.timers.push(setInterval(() => this.engine.pump(), 250));
    this.timers.push(setInterval(() => this.refreshStatus(), 15_000));
    this.desk = s.desk
      ? new DeskLens(s.desk, {
          push: (c) => this.engine.push(c),
          result: (t, l, tone) => this.result(t, l, tone === 'ambient' ? 'ambient' : 'attention'),
          toast: (t) => this.toast(t),
          undo: (ms) => this.undoWindow(ms),
          clientId: (id) => clientOrderId(id),
          nowMs: () => this.engine.nowMs,
          session: () => (this.sess ? `${this.deviceId.slice(0, 6)}-${this.sess.startedAt.toISOString()}` : undefined),
          budget: () => {
            const sess = this.sess;
            if (!sess) return null;
            const cfg = this.s.config.binance;
            return { left: cfg.maxActionsPerSession - sess.actions, coolingDown: sess.lastExecAt > 0 && this.engine.nowMs - sess.lastExecAt < cfg.cooldownMs };
          },
          spent: () => {
            if (!this.sess) return;
            this.sess.actions++;
            this.sess.lastExecAt = this.engine.nowMs;
          },
          journal: s.journal,
          log: (m) => this.log(m),
        })
      : null;
  }

  /** EYELINE Desk on this wearer's lens (null when the desk is off). */
  private readonly desk: DeskLens | null;

  /** A desk monitor event (guard, flip, unhedged) for this lens. */
  deskAlert(e: DeskEvent): void {
    this.desk?.alert(e);
  }

  /** The scripted desk demo (menu: Desk demo). Waits for the wearer's taps. */
  async deskDemo(): Promise<void> {
    if (!this.desk) return this.toast('the desk is off (DESK_OFF)');
    const waitFor = async (pred: () => boolean, ms: number) => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (pred()) return true;
        await new Promise((r) => setTimeout(r, 250));
      }
      return pred();
    };
    if (!(await this.desk.demo(waitFor))) return;
    // The last beat: every decision of the demo is in the journal, and a tap pins it on Base.
    await waitFor(() => false, 3000);
    this.showJournal();
  }

  /** The decision journal and its pins on Base (tap on the Desk view, and the Desk demo's last beat). */
  showJournal(): void {
    this.engine.push(journalCard(this.s.anchors.status(), this.engine.nowMs));
  }

  /** "Pin now": the Coinbase wallet pins today's journal on Base Sepolia, or the lens says why not. */
  private async pinJournal(): Promise<void> {
    const st = this.s.anchors.status();
    if (st.mode === 'off') return this.engine.push(notPinnedCard({ ok: false, code: 'off', detail: st.reason ?? 'pinning is off' }, this.engine.nowMs));
    // Nothing waiting (no day's tail, no request in flight): say so at once, without a PINNING card first.
    if (!st.next.length && !st.inflight) return this.engine.push(notPinnedCard({ ok: false, code: 'nothing_new', detail: nothingNewDetail(st) }, this.engine.nowMs));
    const pinning = pinningCard(st, this.engine.nowMs);
    this.engine.push(pinning);
    const r = await this.s.anchors.pinNow();
    const card = r.ok ? pinnedCard(r, this.s.anchors.status(), this.engine.nowMs) : notPinnedCard(r, this.engine.nowMs);
    // A late answer never covers what came up meanwhile (a decision, a guard): then it's a status line.
    if (this.engine.current?.id === pinning.id) this.engine.push(card);
    else this.toast(r.ok ? `pinned on Base: block ${r.block}` : `not pinned: ${r.detail}`.slice(0, 60));
  }

  /* ------------------------------ plumbing ------------------------------ */

  get engine(): CueEngine {
    return this.pipeline?.engine ?? this.idle;
  }

  get live(): boolean {
    return this.pipeline !== null;
  }

  get inDemo(): boolean {
    return Boolean(this.sess?.demo);
  }

  /** The conversation running now (an opaque handle; a new one each start). */
  get conversation(): object | null {
    return this.sess;
  }

  private get exchange(): Exchange {
    return this.sess?.exchange ?? this.s.exchange;
  }

  private out(m: ToGlasses): void {
    this.sink?.(m);
  }

  private log(m: string): void {
    this.s.log(`[${this.deviceId.slice(0, 6)}] ${m}`);
  }

  /** Serialize start/stop/demo so a double tap can never start two sessions. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.serialChain.then(fn, fn);
    this.serialChain = p.catch(() => undefined);
    return p;
  }

  /**
   * `fresh`: EYELINE was just opened on the glasses (not a reconnect). Opening it
   * shows the brief again, unless a conversation or a card is already on the lens.
   */
  attach(sink: (m: ToGlasses) => void, o: { fresh?: boolean } = {}): void {
    this.sink = sink;
    this.sendState();
    this.refreshStatus(true);
    this.out({ t: 'frame', frame: this.frame });
    const reopened = Boolean(o.fresh) && !this.live && !this.wrapping && !this.engine.current;
    if (!this.greeted || reopened) {
      this.greeted = true;
      void this.showBrief(undefined, { greeting: true });
    }
  }

  detach(): void {
    this.sink = null;
  }

  private render(card: Card | null, from: CueEngine): void {
    if (from !== this.engine) return;
    this.frame = card ? layoutCard(card, from.nowMs) : null;
    this.out({ t: 'frame', frame: this.frame });
  }

  private sendState(): void {
    this.out({
      t: 'state',
      session: this.wrapping ? 'wrapping' : this.live ? 'live' : 'idle',
      mic: this.mic,
      stt: this.s.sttName(),
      exchange: this.exchange.venue,
      note: this.note,
      demo: this.inDemo,
    });
  }

  private statusText(): string {
    if (this.wrapping) return 'EYELINE | wrapping up';
    const held = this.s.inbox.heldCount;
    if (this.live && this.sess) {
      const m = Math.floor((Date.now() - this.sess.startedAt.getTime()) / 60_000);
      return `● LIVE ${m}m${this.engine.muted ? ' | muted' : ''}${held ? ` | TG +${held}` : ''}${this.sess.demo ? ' | demo' : ''}`;
    }
    return `EYELINE | ready${this.exchange.demo ? ' | demo book' : this.exchange.paper || this.exchange.termsFor ? ` | ${this.exchange.label}` : ''}`;
  }

  refreshStatus(force = false): void {
    if (!force && Date.now() < this.toastUntil) return;
    const text = this.statusText();
    if (force || text !== this.status) {
      this.status = text;
      this.out({ t: 'status', text });
    }
  }

  /** A short line on the status row: visible feedback for every gesture. */
  toast(text: string, ms = 2500): void {
    this.toastUntil = Date.now() + ms;
    this.out({ t: 'status', text });
    setTimeout(() => this.refreshStatus(true), ms + 50).unref?.();
  }

  private async positions(): Promise<Position[]> {
    if (this.positionsCache && Date.now() - this.positionsCache.at < 10_000) return this.positionsCache.list;
    const list = await this.exchange.getPositions().catch(() => []);
    this.positionsCache = { at: Date.now(), list };
    return list;
  }

  /* ------------------------------ session ------------------------------ */

  start(o: StartOptions = {}): Promise<boolean> {
    return this.serial(async () => {
      if (this.pipeline) return true;
      this.endVoice('a conversation started');
      const meeting = o.meeting ?? (await this.s.agenda.nextMeeting().catch(() => null));
      const counterpart = await resolveCounterpart(meeting, { notes: this.s.notes, telegram: this.s.tgUser });
      const stt = o.scripted ?? (await this.s.makeStt(counterpart ? [counterpart.name] : []));
      if (!stt) {
        this.note = 'No speech-to-text: set DEEPGRAM_API_KEY, or install optional dependencies for local Whisper.';
        this.sendState();
        this.toast('no speech-to-text configured', 4000);
        return false;
      }
      const demo = Boolean(o.demo);
      const exchange = demo && !o.liveExchange ? this.s.demoExchange : this.s.exchange;
      const facts = demo ? this.s.demoFacts : this.s.facts;
      const cfg = this.s.config.binance;
      const voice = o.scripted ? null : await this.voiceTrack();
      const pipeline = new ConversationPipeline({
        stt,
        voice,
        otherName: counterpart?.name,
        clock: o.clock ?? 'wall',
        providers: { market: this.s.market, positions: exchange, facts, notes: this.s.notes, desk: this.desk?.provider(() => exchange.getPositions()) },
        canExecute: true,
        notionals: [50, 100, 250, 500].filter((n) => n <= cfg.maxNotionalUsd),
        defaultNotional: cfg.defaultNotionalUsd,
        venueLabel: exchange.label,
        tradeTerms: exchange.termsFor ? (symbol) => cardTerms(exchange.termsFor!(symbol)) : undefined,
        rules: this.rulesFor(exchange),
        onTranscript: (seg) => this.onTranscript(seg),
        onDictation: (seg) => this.applyDictation(this.dictation?.key, seg.text),
      });
      pipeline.engine.onCard((c) => this.render(c, pipeline.engine));
      try {
        await pipeline.start();
      } catch (e) {
        this.note = `Speech-to-text failed to start: ${(e as Error).message}`;
        this.sendState();
        this.toast('speech-to-text failed', 4000);
        return false;
      }
      this.pipeline = pipeline;
      this.sess = {
        startedAt: new Date(),
        meeting,
        counterpart,
        exchange,
        facts,
        fills: [],
        actions: 0,
        notional: 0,
        lastExecAt: 0,
        bookmarks: [],
        lastFinal: '',
        demo,
      };
      if (counterpart?.telegram && this.s.tgUser?.ready) {
        const peer = await this.s.tgUser.resolvePeer(counterpart.telegram);
        if (peer) {
          this.sess.counterpartTgId = peer.id;
          this.s.tgUser.watchPeer(peer.id);
        }
      }
      this.note = undefined;
      this.mic = o.scripted ? 'off' : 'conversation';
      this.sendState();
      this.refreshStatus(true);
      const voiceLine = voice ? 'knows your voice' : !o.scripted && this.s.voice.enabled ? 'menu > My voice: tell you apart' : null;
      const listening = statusCard(
        'LISTENING',
        [counterpart ? `with ${first(counterpart.name)} | ${exchange.label}` : `cues appear as you talk | ${exchange.label}`, ...(voiceLine ? [voiceLine] : []), 'hold: bookmark | 2x: exit'],
        pipeline.engine.nowMs,
        10,
      );
      pipeline.engine.push({ ...listening, expiresAtMs: pipeline.engine.nowMs + 3000 });
      this.log(`session started${demo ? ' (demo)' : ''} | ${exchange.venue}${voice ? ' | voice id on' : ''}`);
      this.audio = { ms: 0, peak: 0 };
      this.lift = new SoftGain();
      this.soundHeard = false;
      if (!o.scripted) this.checkMicSoon();
      return true;
    });
  }

  private onTranscript(seg: TranscriptSegment): void {
    if (seg.isFinal && this.sess) this.sess.lastFinal = seg.text;
    // A live conversation shows what it heard on the status row, so the lens never looks stuck.
    if (seg.isFinal && this.sess && !this.sess.demo && seg.text.trim()) this.toast(heardLine(seg.text), 3000);
    // "You" / "Rahul" when the voice (or a script) says so; "You?" / "Rahul?" on weaker evidence
    const name = seg.speaker === 'self' ? 'You' : seg.speaker === 'other' ? (this.sess?.counterpart ? first(this.sess.counterpart.name) : 'Them') : '•';
    const sure = seg.attribution?.by === 'voice' || seg.attribution?.by === 'script';
    const label = seg.speaker === 'unknown' || !seg.isFinal || sure ? name : `${name}?`;
    this.out({ t: 'transcript', speaker: seg.speaker, text: seg.text, final: seg.isFinal, label });
  }

  pushAudio(pcm: Uint8Array, role: SpeakerRole): void {
    if (this.voice) {
      this.voice.push(pcm);
      return;
    }
    if (this.pipeline) {
      this.audio.ms += (pcm.byteLength / 32_000) * 1000;
      const peak = pcmPeak(pcm);
      this.audio.peak = Math.max(this.audio.peak, peak);
      // The mic can take seconds to start: say when sound really arrives, so the first words aren't lost.
      if (!this.soundHeard && peak > 16 && this.sess && !this.sess.demo) {
        this.soundHeard = true;
        this.toast('mic on: talk now', 2500);
      }
      this.pipeline.push(this.lift.apply(pcm), role);
      return;
    }
    const d = this.dictation;
    if (d?.stt) {
      d.stt.push({ pcm, role, tMs: d.audioMs });
      d.audioMs += (pcm.byteLength / 32_000) * 1000;
    }
  }

  /** Scripted replay helpers. */
  advance(ms: number): void {
    this.pipeline?.advance(ms);
    this.engine.pump();
  }

  async drain(): Promise<void> {
    await this.pipeline?.drain();
  }

  /** Resolve once the card on the lens changes (acted on, dismissed, expired) or after `ms`. */
  async waitForCardChange(ms: number): Promise<boolean> {
    const id = this.engine.current?.id;
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (this.engine.current?.id !== id) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  /** End the session: build the recap, deliver it, offer the follow-up. */
  stop(reason = 'ended'): Promise<Recap | null> {
    return this.serial(async () => {
      const p = this.pipeline;
      const sess = this.sess;
      if (!p || !sess) return null;
      this.pendingExec?.cancel('session ended');
      this.wrapping = true;
      this.mic = 'off';
      this.sendState();
      this.refreshStatus(true);
      await p.stop().catch(() => undefined);
      this.pipeline = null;
      if (this.audioCheck) clearTimeout(this.audioCheck);
      this.audioCheck = null;
      if (!sess.demo) this.log(`audio: ${(this.audio.ms / 1000).toFixed(1)} s received, peak ${dbfs(this.audio.peak)} dBFS, lifted up to x${this.lift.maxGain.toFixed(1)} for speech-to-text`);
      const vs = this.voiceStats;
      if (vs.self + vs.other + vs.gray > 0) this.log(`voice: ${vs.self} stretches you, ${vs.other} them, ${vs.gray} unsure, ${vs.none} too short`);
      const ledger = p.engine.ledger;
      const symbols = [...new Set(ledger.mentions.map((m) => m.symbol))];
      const quotesNow = new Map(await Promise.all(symbols.map(async (sym) => [sym, await this.s.market.getQuote(sym).catch(() => null)] as const)));
      const durationMs = sess.demo ? Math.max(p.nowMs, Date.now() - sess.startedAt.getTime()) : Date.now() - sess.startedAt.getTime();
      const recap = buildRecap({
        ledger,
        durationMs,
        startedAt: sess.startedAt,
        meetingTitle: sess.meeting?.title,
        counterpart: sess.counterpart,
        fills: sess.fills,
        quotesNow,
        venue: sess.exchange.venue,
        bookmarks: sess.bookmarks,
        storeTranscript: this.s.config.storeTranscript,
      });
      const canSend = Boolean(this.s.tgUser?.ready && recap.counterpart?.telegram);
      // Scheduled first, so the recap message can offer "🔕 Skip 24h check" (the check reads the saved recap when it fires).
      this.s.nudges.schedule(recap, this.s.config.followupDelayMs);
      const sentTo = await deliverRecap(recap, {
        store: this.s.store,
        bot: this.s.bot,
        notion: this.s.notion,
        google: this.s.google,
        canSendFollowup: canSend,
        nudgeScheduled: this.s.nudges.isScheduled(recap.id),
        log: (m) => this.log(m),
      });
      this.s.recaps.push(recap);
      this.lastRecap = recap;
      this.s.tgUser?.unwatchExtras();
      this.s.inbox.clearHeld();
      this.sess = null;
      this.wrapping = false;
      this.sendState();
      this.refreshStatus(true);
      const lens = recapLens(recap, sentTo.filter((x) => x !== 'saved'));
      const now = this.idle.nowMs;
      const card: Card = {
        ...statusCard(lens.title, lens.lines, now, 70, 'attention'),
        kind: 'recap',
        sticky: true,
        expiresAtMs: now + 90_000,
        actions: [
          ...(canSend ? [{ gesture: 'click' as Gesture, label: `follow-up ${first(recap.counterpart!.name)}`, intent: { type: 'custom' as const, name: 'review_followup', payload: { recapId: recap.id } } }] : []),
          { gesture: 'double_click', label: 'close', intent: { type: 'dismiss' } },
        ],
      };
      this.idle.push(card);
      this.log(`session ${reason} -> ${sentTo.join(', ') || 'nowhere'}`);
      return recap;
    });
  }

  /* ------------------------------ input ------------------------------ */

  async input(g: Gesture | 'long_press_release', ctx: ActContext = {}): Promise<void> {
    if (g === 'long_press_release') return this.endDictation();
    if (this.voice) {
      if (g === 'double_click') this.endVoice(this.voice.kind === 'teach' ? 'cancelled' : 'done');
      else this.toast(this.voice.kind === 'teach' ? 'read the line aloud | 2x: cancel' : 'talk, or let them talk | 2x: done');
      return;
    }
    if (g === 'double_click' && this.pendingExec) {
      this.pendingExec.cancel('cancelled');
      return;
    }
    const cur = this.engine.current;
    switch (g) {
      case 'click': {
        if (!cur) {
          if (this.live) this.ping();
          else await this.showBrief();
          return;
        }
        // One action at a time: while an order (or a send) is in its cancel
        // window or on its way, another executing tap is refused, so a double
        // tap always cancels the one action that is pending.
        const tap = cur.actions.find((a) => a.gesture === 'click');
        if (tap && isExecuting(tap.intent) && (this.inFlight > 0 || this.pendingExec)) {
          this.journalTap(cur, 'busy', ctx);
          this.toast('one action at a time - wait for the last one');
          return;
        }
        const r = this.engine.act('click', ctx);
        this.journalTap(r.ok ? r.card : cur, r.ok ? 'confirmed' : r.reason, ctx, r.ok ? r.intent : undefined);
        if (!r.ok) return this.refused(r.reason);
        await this.handle(r.intent, r.card);
        return;
      }
      case 'double_click': {
        if (!cur) return; // at the root the glasses show the system exit dialog themselves
        const r = this.engine.act('double_click', ctx);
        if (!r.ok) {
          if (r.reason === 'no_action') this.engine.dismiss();
          else this.refused(r.reason);
        }
        return;
      }
      case 'up':
      case 'down': {
        const dir = g === 'down' ? 1 : -1;
        if (cur?.variants && cur.variants.length > 1) {
          this.engine.adjust(dir);
          return;
        }
        await this.cycleView(dir);
        return;
      }
      case 'long_press': {
        if (cur?.kind === 'message') return this.beginDictation(cur);
        if (this.live) this.bookmark();
        else this.toast('hold to bookmark during a conversation');
        return;
      }
    }
  }

  /**
   * Decision journal: every tap on a decision (a framed card, or anything that
   * would move money or send a message), with exactly what the lens showed and
   * how long it had been there; refused taps too (stale card, too fast, expired).
   */
  private journalTap(card: Card | null, outcome: string, ctx: ActContext, intent?: Intent): void {
    if (!card) return;
    const executes = intent ? isExecuting(intent) : card.actions.some((a) => isExecuting(a.intent));
    if (card.tone !== 'decision' && !executes) return;
    this.s.journal.record(
      {
        event: outcome === 'confirmed' ? 'confirmed' : 'refused',
        actor: 'lens',
        session: this.sess ? `${this.deviceId.slice(0, 6)}-${this.sess.startedAt.toISOString()}` : undefined,
        symbol: card.symbol,
        card: { id: card.id, rev: card.rev, title: card.title, lines: card.lines },
        intent,
        dwellMs: ctx.shownForMs,
        reason: outcome === 'confirmed' ? undefined : outcome,
      },
      (m) => this.log(m),
    );
  }

  private refused(reason: string): void {
    if (reason === 'stale_card') this.toast('card changed - look, then tap again');
    else if (reason === 'too_fast') this.toast('tap again to confirm');
    else if (reason === 'expired') this.toast('expired - nothing was sent');
  }

  private ping(): void {
    const m = this.sess ? Math.floor((Date.now() - this.sess.startedAt.getTime()) / 60_000) : 0;
    const cues = this.pipeline?.engine.ledger.mentions.length ?? 0;
    this.toast(`● LIVE ${m}m | ${cues} mention${cues === 1 ? '' : 's'} | hold: bookmark`);
  }

  private bookmark(): void {
    const quote = this.sess?.lastFinal ?? '';
    this.sess?.bookmarks.push(quote ? `"${quote}"` : 'bookmark');
    this.engine.ledger.notes.push({ tMs: this.engine.nowMs, speaker: 'self', item: { text: `Bookmarked: "${quote}"` } });
    this.engine.push(statusCard('BOOKMARKED', [quote ? `"${quote.slice(0, 60)}"` : 'this moment', 'in your recap'], this.engine.nowMs, 40));
  }

  async menu(item: MenuItemId): Promise<void> {
    this.endVoice('menu');
    switch (item) {
      case 'toggle':
        await (this.live ? this.stop() : this.start());
        return;
      case 'mute':
        this.engine.mute(10 * 60_000);
        this.toast('cues muted for 10 min');
        return;
      case 'demo':
        this.toast('starting the cafe demo');
        await this.runDemoHook?.();
        return;
      case 'voice':
        await this.showVoice();
        return;
      case 'desk_demo':
        this.toast('starting the desk demo');
        await this.deskDemo();
        return;
      default:
        await this.showView(item);
    }
  }

  /** Set by the server so the menu can start the café demo for this wearer. */
  runDemoHook: (() => Promise<void>) | null = null;
  /** While the café demo waits on its brief, "tap: start" continues the demo. */
  demoGate: (() => void) | null = null;

  lifecycle(event: 'menu_open' | 'menu_close' | 'exit_prompt' | 'exit' | 'foreground'): void {
    if (event === 'menu_open') this.pendingExec?.cancel('menu opened');
    if (event === 'exit') this.endVoice('EYELINE closed');
    if (event === 'exit' && this.live) void this.stop('closed on the glasses');
    if (event === 'foreground') this.out({ t: 'frame', frame: this.frame });
  }

  /* ------------------------------ actions ------------------------------ */

  /** SAFE-04: the rules a decision on `ex` is checked against (on the card, and again at execution). */
  private rulesFor(ex: Exchange): PreTradeRules {
    const { binance, rules } = this.s.config;
    return new PreTradeRules({
      maxNotionalUsd: binance.maxNotionalUsd,
      dailyLossLimitUsd: rules.dailyLossLimitUsd,
      allowedSymbols: rules.allowedSymbols,
      positions: () => ex.getPositions(),
      realizedToday: () => this.s.pnl.today(),
    });
  }

  /**
   * The cancel window before anything executes. Only one is ever open: a
   * second one is refused (the first stays cancellable), and each window's
   * timer clears its own handle only - never a newer one's.
   */
  private undoWindow(ms: number): Promise<{ go: true } | { go: false; why: string }> {
    if (this.pendingExec) return Promise.resolve({ go: false, why: 'another action is pending' });
    return new Promise((resolve) => {
      const handle = {
        cancel: (why: string) => {
          clearTimeout(t);
          if (this.pendingExec === handle) this.pendingExec = null;
          resolve({ go: false, why });
        },
      };
      const t = setTimeout(() => {
        if (this.pendingExec === handle) this.pendingExec = null;
        resolve({ go: true });
      }, ms);
      this.pendingExec = handle;
    });
  }

  /** 6 s into a live conversation: no audio, or only digital silence, is said on the lens and the phone. */
  private checkMicSoon(ms = 6000): void {
    if (this.audioCheck) clearTimeout(this.audioCheck);
    this.audioCheck = setTimeout(() => {
      this.audioCheck = null;
      const v = this.pipeline ? micVerdict(this.audio) : null;
      if (!v) return;
      this.log(`audio: ${v.log}`);
      this.note = v.note;
      this.sendState();
      this.result(v.title, v.lines);
    }, ms);
    this.audioCheck.unref?.();
  }

  private result(title: string, lines: string[], tone: 'attention' | 'ambient' = 'attention'): void {
    this.engine.push({ ...statusCard(title, lines, this.engine.nowMs, 96, tone), kind: 'result' });
  }

  /** Executing intents count as in flight from the tap to the venue's answer (see `input`). */
  private async handle(intent: Intent, card: Card): Promise<void> {
    if (!isExecuting(intent)) return this.handleIntent(intent, card);
    this.inFlight++;
    try {
      await this.handleIntent(intent, card);
    } finally {
      this.inFlight--;
    }
  }

  private async handleIntent(intent: Intent, card: Card): Promise<void> {
    switch (intent.type) {
      case 'reduce':
      case 'open':
        return this.trade(intent, card);
      case 'note':
        this.toast('saved to your recap');
        return;
      case 'dismiss':
        return;
      case 'custom': {
        const p = intent.payload ?? {};
        if (intent.name === 'start') {
          if (this.demoGate) {
            const go = this.demoGate;
            this.demoGate = null;
            go();
            return;
          }
          await this.start();
          return;
        }
        if (intent.name === 'voice_teach') return this.teachVoice();
        if (intent.name === 'voice_test') return this.testVoice();
        if (intent.name === 'voice_delete') return this.deleteVoice();
        if (intent.name === 'desk_offer') return this.desk?.offer(String(p['symbol']), Number(p['usd']) || undefined, { venues: { short: p['short'] as never, long: p['long'] as never } });
        if (intent.name === 'desk_open') return this.desk?.open(p, card);
        if (intent.name === 'desk_trim') return this.desk?.trim(p, card);
        if (intent.name === 'journal_view') return this.showJournal();
        if (intent.name === 'journal_pin') return this.pinJournal();
        if (intent.name === 'send_reply') return this.sendReply(String(p['key']), String(p['text']));
        if (intent.name === 'review_followup') return this.reviewFollowup(String(p['recapId']));
        if (intent.name === 'send_followup') {
          await this.sendFollowup(String(p['recapId']));
          return;
        }
        return;
      }
    }
  }

  private async trade(intent: Extract<Intent, { type: 'reduce' | 'open' }>, card: Card): Promise<void> {
    const cfg = this.s.config.binance;
    const sess = this.sess;
    const ex = this.exchange;
    const terms = ex.termsFor?.(intent.symbol);
    const notional = intent.type === 'open' ? Math.min(intent.notionalUsd ?? cfg.defaultNotionalUsd, cfg.maxNotionalUsd, terms?.maxNotionalUsd ?? Infinity) : 0;
    if (sess) {
      if (sess.actions >= cfg.maxActionsPerSession) return this.result('LIMIT REACHED', [`${cfg.maxActionsPerSession} actions per conversation`, 'nothing was sent']);
      if (sess.lastExecAt > 0 && this.engine.nowMs - sess.lastExecAt < cfg.cooldownMs) return this.result('TOO SOON', ['one action every few seconds', 'nothing was sent']);
      if (sess.notional + notional > cfg.maxSessionNotionalUsd) return this.result('LIMIT REACHED', [`$${cfg.maxSessionNotionalUsd} of opens per conversation`, 'nothing was sent']);
    }
    const what =
      intent.type === 'reduce'
        ? `${intent.fraction >= 0.999 ? 'CLOSE' : `TRIM ${Math.round(intent.fraction * 100)}%`} ${intent.symbol}`
        : `${intent.side.toUpperCase()} ${intent.symbol} $${notional}`;
    this.engine.push({
      ...statusCard(
        `SENDING ${what}`,
        [`${terms?.how ?? (intent.type === 'reduce' ? 'reduce-only' : 'market')} | ${terms?.label ?? ex.label}${intent.type === 'open' && intent.stop ? ` | stop ${fmtPrice(intent.stop)}` : ''}`, '2x now to cancel'],
        this.engine.nowMs,
        97,
        'attention',
      ),
      kind: 'result',
    });
    const jsession = sess ? `${this.deviceId.slice(0, 6)}-${sess.startedAt.toISOString()}` : undefined;
    // SAFE-04 again at execution (today's PnL may have moved since the card was
    // drawn). Checked after SENDING is up, so nothing queued flashes meanwhile.
    // A reduce is always allowed; its entry is read now, for today's realised PnL.
    const before = intent.type === 'reduce' ? ex.getPosition(intent.symbol).catch(() => null) : null;
    if (intent.type === 'open') {
      const verdict = await this.rulesFor(ex).check({ type: 'open', symbol: intent.symbol, notionalUsd: notional });
      if (!verdict.ok) {
        this.s.journal.record({ event: 'rejected', actor: 'system', session: jsession, symbol: intent.symbol, venue: terms?.venue ?? ex.venue, reason: `BLOCKED: ${verdict.reason}` }, (m) => this.log(m));
        return this.result(`NOT SENT: ${intent.symbol}`, [`BLOCKED: ${verdict.reason}`, 'nothing was sent']);
      }
    }
    const gate = await this.undoWindow(UNDO_MS);
    if (!gate.go) {
      this.s.journal.record({ event: 'cancelled', actor: 'lens', session: jsession, symbol: intent.symbol, card: { id: card.id, rev: card.rev, title: card.title, lines: card.lines }, reason: gate.why }, (m) => this.log(m));
      return this.result('CANCELLED', [gate.why, 'nothing was sent']);
    }
    const o = { clientOrderId: clientOrderId(card.id) };
    const fill = intent.type === 'reduce' ? await ex.reduce(intent.symbol, intent.fraction, o) : await ex.open(intent.symbol, intent.side, notional, intent.stop, o);
    if (fill.ok && before && fill.avgPrice) {
      const pos = await before;
      if (pos) this.s.pnl.add(realizedPnl(pos, fill.avgPrice, fill.qty));
    }
    this.s.journal.record(
      {
        event: fill.ok ? 'filled' : 'rejected',
        actor: 'lens',
        session: jsession,
        symbol: fill.symbol,
        venue: terms?.venue ?? ex.venue,
        reason: fill.error,
        data: { side: fill.side, qty: fill.qty, px: fill.avgPrice, orderId: fill.orderId, clientOrderId: o.clientOrderId, demo: ex.demo || undefined, tx: fill.tx?.hash },
      },
      (m) => this.log(m),
    );
    if (fill.stop && !fill.stop.placed) this.s.journal.record({ event: 'stop_failed', actor: 'system', session: jsession, symbol: fill.symbol, venue: terms?.venue ?? ex.venue, reason: fill.stop.error, data: { requested: fill.stop.requested } }, (m) => this.log(m));
    this.positionsCache = null;
    if (sess) {
      sess.fills.push(fill);
      sess.lastExecAt = this.engine.nowMs;
      if (fill.ok) {
        sess.actions++;
        sess.notional += fill.notionalUsd ?? notional;
      }
    }
    this.log(`${what}: ${fill.ok ? `filled ${fill.qty} @ ${fill.avgPrice} (${fill.orderId})` : `failed: ${fill.error}`}${fill.stop ? ` | stop ${fill.stop.placed ? 'set' : `NOT SET (${fill.stop.error})`}` : ''}`);
    if (!fill.ok) return this.result(`NOT SENT: ${fill.symbol}`, [fill.error ?? 'order rejected', 'nothing was changed']);
    const left = sess ? cfg.maxActionsPerSession - sess.actions : undefined;
    const lines = [`${fill.label ?? terms?.label ?? ex.label}${fill.tx ? ` | tx ${fill.tx.hash.slice(0, 6)}…${fill.tx.hash.slice(-4)}` : fill.orderId ? ` | order ${fill.orderId}` : ''}`];
    if (fill.stop) lines.push(fill.stop.placed ? `stop ${fmtPrice(fill.stop.requested)} set${fill.stop.note ? ` | ${fill.stop.note}` : ''}` : `STOP NOT SET: ${fill.stop.error ?? 'rejected'}`);
    if (left !== undefined) lines.push(`${left} action${left === 1 ? '' : 's'} left`);
    this.result(`DONE: ${fill.side === 'SELL' ? 'SOLD' : 'BOUGHT'} ${fill.qty} ${fill.symbol}${fill.avgPrice ? ` @ ${fmtPrice(fill.avgPrice)}` : ''}`, lines);
  }

  private async sendReply(key: string, text: string): Promise<void> {
    const m = this.s.inbox.get(key);
    const tg = this.s.tgUser;
    if (!m || !tg?.ready) return this.result('NOT SENT', [tg?.ready ? 'message no longer available' : 'Telegram account not connected']);
    this.engine.push({ ...statusCard(`SENDING to ${first(m.sender)}`, [`"${text}"`, '2x now to cancel'], this.engine.nowMs, 97, 'attention'), kind: 'result' });
    const gate = await this.undoWindow(UNDO_MS);
    if (!gate.go) return this.result('CANCELLED', [gate.why, 'nothing was sent']);
    const r = await tg.send(m.chatId, text, m.msgId);
    this.log(`telegram reply to ${m.sender}: ${r.ok ? 'sent' : r.error}`);
    if (r.ok) this.result(`SENT to ${first(m.sender)}`, [`"${text}"`, m.isPrivate ? 'as you, in your DM' : `as you, in ${m.chatTitle}`]);
    else this.result('NOT SENT', [r.error ?? 'Telegram refused', 'nothing was sent']);
  }

  /** Show exactly what will be sent, and to whom, before the tap that sends it. */
  private async reviewFollowup(recapId: string): Promise<void> {
    const recap = this.s.recaps.find((r) => r.id === recapId);
    const tg = this.s.tgUser;
    if (!recap?.counterpart?.telegram || !tg?.ready) return this.result('NO FOLLOW-UP', ['no Telegram contact for this meeting']);
    const peer = await tg.resolvePeer(recap.counterpart.telegram);
    if (!peer) return this.result('NO FOLLOW-UP', [`could not find ${recap.counterpart.telegram}`]);
    const now = this.engine.nowMs;
    this.engine.push({
      ...statusCard(`SEND TO ${peer.username ? `@${peer.username}` : peer.name}?`, wrapLines(recap.followupMessage, 3), now, 80, 'decision'),
      kind: 'message',
      sticky: true,
      expiresAtMs: now + 45_000,
      actions: [
        { gesture: 'click', label: 'send', intent: { type: 'custom', name: 'send_followup', payload: { recapId, executes: true } } },
        { gesture: 'double_click', label: 'not now', intent: { type: 'dismiss' } },
      ],
    });
  }

  async sendFollowup(recapId: string): Promise<string> {
    const recap = this.s.recaps.find((r) => r.id === recapId);
    const tg = this.s.tgUser;
    if (!recap?.counterpart?.telegram || !tg?.ready) {
      this.result('NOT SENT', ['no Telegram contact or account']);
      return 'Not sent: no Telegram contact or account';
    }
    const peer = await tg.resolvePeer(recap.counterpart.telegram);
    if (!peer) {
      this.result('NOT SENT', [`could not find ${recap.counterpart.telegram}`]);
      return `Not sent: could not find ${recap.counterpart.telegram}`;
    }
    this.engine.push({ ...statusCard(`SENDING to ${first(peer.name)}`, wrapLines(recap.followupMessage, 1).concat('2x now to cancel'), this.engine.nowMs, 97, 'attention'), kind: 'result' });
    const gate = await this.undoWindow(UNDO_MS);
    if (!gate.go) {
      this.result('CANCELLED', [gate.why, 'nothing was sent']);
      return 'Cancelled';
    }
    const r = await tg.send(peer.id, recap.followupMessage);
    this.log(`follow-up to ${peer.name}: ${r.ok ? 'sent' : r.error}`);
    if (r.ok) {
      this.result(`SENT to ${first(peer.name)}`, ['your follow-up, as you', 'recap saved']);
      return `Sent to ${peer.name}`;
    }
    this.result('NOT SENT', [r.error ?? 'Telegram refused']);
    return `Not sent: ${r.error ?? 'Telegram refused'}`;
  }

  /* ------------------------------ dictation ------------------------------ */

  private async beginDictation(card: Card): Promise<void> {
    const hold = card.actions.find((a) => a.gesture === 'long_press')?.intent;
    const key = hold?.type === 'custom' ? String(hold.payload?.['key'] ?? '') : '';
    if (!key) return;
    if (this.pipeline) {
      this.pipeline.beginHold();
      this.dictation = { key, stt: null, audioMs: 0, done: null };
      this.toast('● speak your reply, release to finish', 15_000);
      return;
    }
    const stt = await this.s.makeStt();
    if (!stt) return this.toast('no speech-to-text configured');
    let resolve!: (t: string | null) => void;
    const done = new Promise<string | null>((r) => (resolve = r));
    stt.onSegment((seg) => seg.isFinal && resolve(seg.text));
    await stt.start();
    this.dictation = { key, stt, audioMs: 0, done };
    this.mic = 'dictation';
    this.sendState();
    this.toast('● speak your reply, release to finish', 15_000);
  }

  private async endDictation(): Promise<void> {
    const d = this.dictation;
    if (!d) return;
    if (!d.stt) {
      this.pipeline?.endHold();
      setTimeout(() => {
        if (this.dictation === d) {
          this.dictation = null;
          this.toast("didn't catch that");
        }
      }, 7000).unref?.();
      return;
    }
    this.mic = 'off';
    this.sendState();
    d.stt.flush?.();
    const text = await withTimeout(d.done!, 7000, 'dictation').catch(() => null);
    await d.stt.stop().catch(() => undefined);
    this.applyDictation(d.key, text);
  }

  private applyDictation(key: string | undefined, text: string | null): void {
    this.dictation = null;
    this.refreshStatus(true);
    if (!key || !text) return this.toast("didn't catch that");
    const cur = this.engine.current;
    if (cur?.kind === 'message' && cur.entityKey === `tg:${key}`) {
      this.engine.push(withDictation(cur, key, text));
      return;
    }
    const m = this.s.inbox.get(key);
    if (m) this.engine.push(messageCard(m, [text], 60, this.engine.nowMs));
  }

  /* ------------------------------ voice ------------------------------ */

  /** The voice track for a conversation: only with this device's voiceprint and a loaded model. */
  private async voiceTrack(): Promise<VoiceTrack | null> {
    const v = this.s.voice;
    if (!v.enabled || !v.prints.record(this.deviceId)) return null;
    const print = v.prints.print(this.deviceId, v.modelId);
    if (!print) {
      this.log('voice: the stored voiceprint came from another model - teach it again (menu > My voice)');
      return null;
    }
    const model = await withTimeout(v.load(), 20_000, 'voice model').catch(() => null);
    if (!model || model.dim !== print.centroid.length) return null;
    this.voiceStats = { self: 0, other: 0, gray: 0, none: 0 };
    return new VoiceTrack({ embedder: model, print, onChunk: (c) => this.voiceStats[c.label]++ });
  }

  /** End teaching/testing now: the mic mode and the status line come back at once. */
  private endVoice(why: string): void {
    const v = this.voice;
    if (!v) return;
    this.voice = null;
    v.cancel(why);
    if (this.mic === 'enroll') {
      this.mic = 'off';
      this.sendState();
    }
    this.refreshStatus(true);
  }

  private voiceUi(): VoiceUi {
    return {
      show: (title: string, lines: string[], tone: Tone = 'attention') => this.engine.push({ ...statusCard(title, lines, this.engine.nowMs, 75, tone), entityKey: 'voice' }),
      status: (text: string) => this.toast(text, 60_000),
    };
  }

  /** Menu > My voice: what EYELINE knows about your voice, and what you can do about it. */
  async showVoice(): Promise<void> {
    if (this.live) return this.toast('end the conversation first');
    const v = this.s.voice;
    const now = this.engine.nowMs;
    if (!v.enabled) return this.result('VOICE ID OFF', ['VOICE_ID=0 on your server', 'who spoke comes from the words']);
    const rec = v.prints.record(this.deviceId);
    const close = { gesture: 'double_click' as Gesture, label: 'close', intent: { type: 'dismiss' as const } };
    const teach = { gesture: 'click' as Gesture, label: 'teach', intent: { type: 'custom' as const, name: 'voice_teach', payload: { executes: true } } };
    if (!rec || rec.model !== v.modelId) {
      this.engine.push({
        ...statusCard(rec ? 'YOUR VOICE: teach it again' : 'YOUR VOICE: not set', [rec ? 'the voice model changed' : 'tells your words from theirs', 'numbers only, on your server', '3 lines to read, about 15 s'], now, 70, 'decision'),
        kind: 'view',
        entityKey: 'voice',
        sticky: true,
        expiresAtMs: now + 60_000,
        actions: [teach, close],
      });
      return;
    }
    const variants = [
      { title: `YOUR VOICE: set ${shortDate(new Date(rec.createdAt))}`, lines: [voiceSummary(rec), 'numbers only, on your server'], actions: [{ gesture: 'click' as Gesture, label: 'test', intent: { type: 'custom' as const, name: 'voice_test' } }, close] },
      { title: 'TEACH IT AGAIN?', lines: ['replaces your voiceprint', '3 lines to read, about 15 s'], actions: [teach, close] },
      { title: 'DELETE YOUR VOICE?', lines: ['who spoke comes from the words again', 'teach it again anytime'], actions: [{ gesture: 'click' as Gesture, label: 'delete', intent: { type: 'custom' as const, name: 'voice_delete', payload: { executes: true } } }, { ...close, label: 'keep' }] },
    ];
    this.engine.push({ ...statusCard(variants[0]!.title, variants[0]!.lines, now, 70, 'attention'), kind: 'view', entityKey: 'voice', sticky: true, expiresAtMs: now + 60_000, actions: variants[0]!.actions, variants, variant: 0 });
  }

  private async runVoice(make: () => Promise<VoiceActivity | null>): Promise<void> {
    if (this.live) return this.toast('end the conversation first');
    this.endVoice('restarted');
    if (!this.s.voice.enabled) return this.result('VOICE ID OFF', ['VOICE_ID=0 on your server']);
    this.toast('● loading the voice model', 15_000);
    const activity = await make();
    this.refreshStatus(true);
    if (!activity) return;
    this.voice = activity;
    this.mic = 'enroll';
    this.sendState();
    void activity.done.then(() => {
      if (this.voice !== activity) return;
      this.voice = null;
      this.mic = 'off';
      this.sendState();
      this.refreshStatus(true);
    });
  }

  private async model() {
    const m = await withTimeout(this.s.voice.load(), 30_000, 'voice model').catch(() => null);
    if (!m) this.result('VOICE ID UNAVAILABLE', ['the local voice model did not load', 'npm run doctor shows why']);
    return m;
  }

  private teachVoice(): Promise<void> {
    return this.runVoice(async () => {
      const embedder = await this.model();
      if (!embedder) return null;
      return new VoiceTeacher({
        embedder,
        ui: this.voiceUi(),
        consentAt: new Date().toISOString(),
        wrap: (text, n) => wrapLines(text, n),
        save: (r) => {
          this.s.voice.prints.save(this.deviceId, r);
          this.log(`voice: voiceprint saved (${r.lines.length} lines, ${Math.round(r.speechMs / 1000)} s, match ${r.loo.mean})`);
        },
        log: (m) => this.log(m),
      });
    });
  }

  private testVoice(): Promise<void> {
    return this.runVoice(async () => {
      const print = this.s.voice.prints.print(this.deviceId, this.s.voice.modelId);
      if (!print) {
        await this.showVoice();
        return null;
      }
      const embedder = await this.model();
      return embedder ? new VoiceTester({ embedder, print, ui: this.voiceUi(), log: (m) => this.log(m) }) : null;
    });
  }

  private deleteVoice(): void {
    const had = this.s.voice.prints.remove(this.deviceId);
    this.log(`voice: voiceprint ${had ? 'deleted' : 'was not stored'}`);
    this.result(had ? 'VOICE DELETED' : 'NO VOICE STORED', ['who spoke comes from the words again', 'menu > My voice to teach it']);
  }

  /* ------------------------------ Telegram + views ------------------------------ */

  async onTelegram(m: InboxMessage): Promise<void> {
    const held = new Set((await this.positions()).map((p) => p.symbol));
    const end = this.sess?.meeting?.end?.getTime();
    const ctx: InboxContext = {
      live: this.live,
      counterpartIds: new Set(this.sess?.counterpartTgId ? [this.sess.counterpartTgId] : []),
      held,
      minutesLeft: end ? (end - Date.now()) / 60_000 : undefined,
    };
    const rel = relevance(m, ctx);
    this.s.inbox.add(m, rel.show);
    if (rel.show) this.engine.offer(messageCard(m, smartReplies(m, ctx), rel.priority, this.engine.nowMs));
    this.refreshStatus();
  }

  /**
   * `greeting`: the brief shown on connect is for an idle lens. Building it is
   * async (agenda, notes, positions from the venue), so a conversation may have
   * started meanwhile: then the conversation keeps the lens.
   */
  async showBrief(override?: Meeting, o: { greeting?: boolean } = {}): Promise<void> {
    const { card } = await buildBrief(
      { agenda: this.s.agenda, notes: this.s.notes, positions: this.exchange, recaps: () => this.s.recaps, telegram: this.s.tgUser },
      this.engine.nowMs,
      override,
    );
    if (o.greeting && (this.live || this.wrapping)) return;
    if (this.live) card.actions = card.actions.filter((a) => a.gesture !== 'click');
    this.engine.push(card);
  }

  private async cycleView(dir: 1 | -1): Promise<void> {
    const key = this.engine.current?.entityKey ?? '';
    const views = this.desk ? VIEWS : VIEWS.filter((v) => v !== 'desk');
    const of = (v: ViewName) => views.indexOf(v);
    const at = key === 'view:book' ? of('book') : key === 'view:desk' || key === JOURNAL_VIEW_KEY ? of('desk') : key.startsWith('tg:') || key === 'view:inbox' ? of('inbox') : key === 'brief' ? of('brief') : dir > 0 ? -1 : views.length;
    await this.showView(views[(at + dir + views.length) % views.length]!);
  }

  async showView(name: ViewName): Promise<void> {
    if (this.viewTimer) clearInterval(this.viewTimer);
    this.viewTimer = null;
    if (name === 'brief') return this.showBrief();
    if (name === 'desk') {
      if (!this.desk) return this.toast('the desk is off (DESK_OFF)');
      this.engine.push(await this.desk.view());
      return;
    }
    if (name === 'inbox') {
      const m = this.s.inbox.latest();
      if (m) this.engine.push({ ...messageCard(m, smartReplies(m, { live: this.live, counterpartIds: new Set(), held: new Set() }), 60, this.engine.nowMs), entityKey: `tg:${m.key}` });
      else this.engine.push({ ...statusCard('TELEGRAM', [this.s.tgUser?.ready ? 'nothing new from your chats' : 'account not connected', 'swipe: next view'], this.engine.nowMs, 50), entityKey: 'view:inbox' });
      return;
    }
    const draw = async () => {
      this.positionsCache = null;
      const card = bookCard(await this.positions(), this.exchange.label, this.engine.nowMs);
      const cur = this.engine.current;
      if (cur && cur.entityKey !== 'view:book' && this.viewTimer) return;
      this.engine.push(cur?.entityKey === 'view:book' ? { ...card, id: cur.id, rev: cur.rev + 1 } : card);
    };
    await draw();
    let ticks = 0;
    this.viewTimer = setInterval(() => {
      if (++ticks > 5 || this.engine.current?.entityKey !== 'view:book') {
        if (this.viewTimer) clearInterval(this.viewTimer);
        this.viewTimer = null;
        return;
      }
      void draw();
    }, 3000);
  }

  dispose(): void {
    this.endVoice('closed');
    for (const t of this.timers) clearInterval(t);
    if (this.viewTimer) clearInterval(this.viewTimer);
    void this.pipeline?.stop();
    this.pipeline = null;
  }
}
