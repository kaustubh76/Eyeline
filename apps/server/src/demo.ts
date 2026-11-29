import { readFileSync } from 'node:fs';
import { ScriptedStt, type Gesture, type MarketProvider, type SpeakerRole } from '@eyeline/conversation-kit';
import type { Meeting } from './integrations/agenda.js';
import type { Recap } from './recap.js';
import type { Wearer } from './wearer.js';

export interface DemoStep {
  at: number;
  speaker?: SpeakerRole;
  text?: string;
  gesture?: Gesture;
  note?: string;
  end?: boolean;
}

export interface DemoScript {
  title: string;
  meeting?: { with: string; title: string; inMinutes: number; telegram?: string };
  steps: DemoStep[];
}

export function loadDemo(path: string): DemoScript {
  return JSON.parse(readFileSync(path, 'utf8')) as DemoScript;
}

/** A price the way people say it: 1,607.3 -> "1,610"; 68.84 -> "68.5". */
export function speakable(p: number): string {
  if (p >= 1000) return (Math.round(p / 10) * 10).toLocaleString('en-US');
  if (p >= 100) return String(Math.round(p));
  if (p >= 10) return String(Math.round(p * 2) / 2);
  if (p >= 1) return p.toFixed(2);
  return p.toPrecision(3);
}

/**
 * Fill a script's {tokens} from the live market, so a scripted line never
 * contradicts today's prices:
 *   {px:ETH}             current price, speakable
 *   {stop:ETH:-3%}       3% below it, speakable
 *   {funding:SOL:wrong}  the opposite of live funding ("negative" when it's positive)
 *   {crowd:SOL:wrong}    the side that would pay that wrong funding ("shorts"/"longs")
 * The line is scripted; the verdict on the lens is computed from real data.
 */
export async function renderScript(script: DemoScript, market: MarketProvider): Promise<DemoScript> {
  const quotes = new Map<string, Awaited<ReturnType<MarketProvider['getQuote']>>>();
  const q = async (sym: string) => {
    if (!quotes.has(sym)) quotes.set(sym, await market.getQuote(sym).catch(() => null));
    return quotes.get(sym) ?? null;
  };
  const steps: DemoStep[] = [];
  for (const st of script.steps) {
    if (!st.text) {
      steps.push(st);
      continue;
    }
    let text = st.text;
    for (const m of [...text.matchAll(/\{(px|stop|funding|crowd):([A-Z0-9]+)(?::([^}]+))?\}/g)]) {
      const [token, kind, sym, arg] = m;
      const quote = await q(sym!);
      let rep = '';
      if (kind === 'px') rep = quote ? speakable(quote.price) : 'here';
      else if (kind === 'stop') {
        const pct = Number(String(arg ?? '-3%').replace('%', '')) / 100;
        rep = quote ? speakable(quote.price * (1 + pct)) : 'the lows';
      } else if (kind === 'funding' || kind === 'crowd') {
        const positive = (quote?.fundingPct ?? 0) >= 0;
        const wrongNegative = arg === 'wrong' ? positive : !positive;
        rep = kind === 'funding' ? (wrongNegative ? 'negative' : 'positive') : wrongNegative ? 'shorts' : 'longs';
      }
      text = text.replace(token!, rep);
    }
    steps.push({ ...st, text });
  }
  return { ...script, steps };
}

export interface DemoOptions {
  /** Real time with real sleeps (glasses/simulator) vs. as fast as possible (CLI, tests). */
  realtime?: boolean;
  speed?: number;
  /** Tap automatically (CLI, e2e). Otherwise the demo waits for your real tap. */
  autotap?: boolean;
  /** Place real testnet orders instead of using the demo book. */
  liveExchange?: boolean;
  counterpartTelegram?: string;
  onStep?: (s: DemoStep) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Replays a scripted conversation through the real pipeline: detection, live
 * market data, fact checks, card pacing, the confirm checks and the orders are
 * all real; only speech-to-text is replaced by the script. In interactive mode
 * every decision waits for the wearer's own tap.
 */
export async function runDemo(w: Wearer, script: DemoScript, market: MarketProvider, o: DemoOptions = {}): Promise<Recap | null> {
  const live = await renderScript(script, market);
  const speed = o.speed ?? 1;
  const realtime = Boolean(o.realtime);
  const stt = new ScriptedStt();
  const meeting: Meeting | undefined = live.meeting
    ? {
        id: 'demo',
        title: live.meeting.title,
        with: live.meeting.with,
        start: new Date(Date.now() + live.meeting.inMinutes * 60_000),
        end: new Date(Date.now() + (live.meeting.inMinutes + 30) * 60_000),
        telegram: o.counterpartTelegram ?? live.meeting.telegram,
      }
    : undefined;

  if (!realtime) {
    // The replay starts on the meeting brief too (F1), then goes straight on.
    await w.showBrief(meeting);
  } else {
    await w.showBrief(meeting);
    if (o.autotap) await sleep(3000 / speed);
    else {
      // "tap: start" on the brief continues the demo (it must not start a live session)
      await new Promise<void>((resolve) => {
        w.demoGate = resolve;
        setTimeout(resolve, 25_000);
      });
      w.demoGate = null;
    }
  }
  const started = await w.start({ scripted: stt, meeting, clock: realtime ? 'wall' : 'manual', demo: true, liveExchange: o.liveExchange });
  if (!started) return null;
  // The replay owns only the conversation it started. Ended early (2x close, Start / end) or
  // replaced by a live one, it stops right there: no more scripted lines, no taps, and never
  // a stop() of someone else's conversation.
  const mine = w.conversation;
  const ours = () => mine !== null && w.conversation === mine;

  let clock = 0;
  const moveTo = async (target: number) => {
    const delta = Math.max(0, target - clock);
    clock = Math.max(clock, target);
    if (realtime) await sleep(delta / speed);
    else w.advance(delta);
  };

  for (const st of live.steps) {
    await moveTo(st.at);
    if (!ours()) return null;
    o.onStep?.(st);
    if (st.end) break;
    if (st.text && st.speaker) {
      const dur = Math.min(5000, 400 + st.text.length * 55);
      stt.say(st.text, st.at, st.at + dur, st.speaker);
      await w.drain();
    }
    if (st.gesture) {
      if (o.autotap) {
        if (realtime) await sleep(1500 / speed);
        else w.advance(1500);
        if (!ours()) return null;
        const c = w.engine.current;
        await w.input(st.gesture, { cardId: c?.id, rev: c?.rev, shownForMs: 1500 });
      } else if (st.gesture !== 'long_press') {
        await w.waitForCardChange(25_000);
      }
    }
  }
  return ours() ? w.stop('demo finished') : null;
}

