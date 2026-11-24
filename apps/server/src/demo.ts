import { readFileSync } from 'node:fs';
import { ScriptedStt, type Gesture, type SpeakerRole } from '@eyeline/conversation-kit';
import type { CalendarEvent } from './integrations/google.js';
import type { Recap } from './recap.js';
import type { Wearer } from './session.js';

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
  meeting?: { attendee: string; summary: string; inMinutes: number };
  steps: DemoStep[];
}

export function loadDemo(path: string): DemoScript {
  return JSON.parse(readFileSync(path, 'utf8')) as DemoScript;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Replays a scripted conversation through the real pipeline: detection, live
 * context, claim checks, the card pacing and the exchange actions are all real;
 * only the speech-to-text is replaced by the script.
 *
 * realtime: true moves the clock in small steps with real sleeps so the
 * glasses/simulator show each card for as long as they would live.
 */
export async function runDemo(
  wearer: Wearer,
  script: DemoScript,
  opts: { realtime?: boolean; speed?: number; onStep?: (s: DemoStep) => void } = {},
): Promise<Recap | null> {
  const stt = new ScriptedStt();
  const meeting: CalendarEvent | undefined = script.meeting
    ? {
        id: 'demo',
        summary: script.meeting.summary,
        attendees: [script.meeting.attendee],
        start: new Date(Date.now() + script.meeting.inMinutes * 60_000),
      }
    : undefined;

  if (opts.realtime) {
    await wearer.showBrief(meeting);
    await sleep(4000 / (opts.speed ?? 1));
  }
  const started = await wearer.start({ scripted: stt, meeting });
  if (!started) return null;

  let clock = 0;
  const speed = opts.speed ?? 1;
  const moveTo = async (target: number) => {
    if (!opts.realtime) {
      wearer.advance(Math.max(0, target - clock));
      clock = Math.max(clock, target);
      return;
    }
    while (clock < target) {
      const step = Math.min(250, target - clock);
      await sleep(step / speed);
      wearer.advance(step);
      clock += step;
    }
  };

  for (const s of script.steps) {
    await moveTo(s.at);
    opts.onStep?.(s);
    if (s.end) break;
    if (s.text && s.speaker) {
      const dur = Math.min(5000, 400 + s.text.length * 55);
      stt.say(s.text, s.at, s.at + dur, s.speaker);
      await wearer.drain();
    }
    if (s.gesture) await wearer.input(s.gesture, 'ring');
  }
  return wearer.stop();
}
