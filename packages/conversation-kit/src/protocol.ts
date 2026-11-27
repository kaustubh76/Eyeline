/**
 * Wire protocol between a thin glasses client and the EYELINE server
 * (JSON text frames; audio as binary frames of [roleByte, ...pcm]).
 * Types only, so the glasses bundle imports nothing at runtime.
 */
import type { LensFrame } from './format.js';
import type { Gesture, SpeakerRole } from './types.js';

export type SessionState = 'idle' | 'live' | 'wrapping';
/** 'enroll': teaching EYELINE the wearer's voice, or testing it. */
export type MicMode = 'off' | 'conversation' | 'dictation' | 'enroll';
export type ViewName = 'book' | 'inbox' | 'brief' | 'desk';
export type InputSource = 'ring' | 'right' | 'left' | 'unknown';
export type MenuItemId = 'toggle' | 'book' | 'inbox' | 'brief' | 'mute' | 'demo' | 'voice' | 'desk' | 'desk_demo';

/** Contextual-menu entries (G2 menu labels are cut at ~16 characters). */
export const MENU_ITEMS: { id: MenuItemId; itemID: number; label: string }[] = [
  { id: 'toggle', itemID: 1, label: 'Start / end' },
  { id: 'book', itemID: 2, label: 'My book' },
  { id: 'inbox', itemID: 3, label: 'Telegram' },
  { id: 'brief', itemID: 4, label: 'Next meeting' },
  { id: 'mute', itemID: 5, label: 'Mute 10 min' },
  { id: 'demo', itemID: 6, label: 'Cafe demo' },
  { id: 'voice', itemID: 7, label: 'My voice' },
  { id: 'desk', itemID: 8, label: 'My desk' },
  { id: 'desk_demo', itemID: 9, label: 'Desk demo' },
];

export type ToGlasses =
  | { t: 'paired'; token: string; deviceId: string; serverVersion: string }
  /** What the lens shows; null = nothing (the status line stays). */
  | { t: 'frame'; frame: LensFrame | null }
  | { t: 'status'; text: string }
  | { t: 'state'; session: SessionState; mic: MicMode; stt: string; exchange: string; note?: string; demo?: boolean }
  /** `label`: who, as the phone shows it - "You", "Rahul", "You?" (not by voice), "•" (unknown). */
  | { t: 'transcript'; speaker: SpeakerRole; text: string; final: boolean; label?: string }
  | { t: 'error'; text: string };

export type FromGlasses =
  | {
      t: 'hello';
      deviceId: string;
      code?: string;
      token?: string;
      app?: { version?: string; host?: 'g2' | 'browser' };
      /** First hello since EYELINE was opened (not a reconnect): the lens shows the brief again. */
      fresh?: boolean;
    }
  | {
      t: 'input';
      gesture: Gesture | 'long_press_release';
      source?: InputSource;
      /** The card the wearer saw when the gesture happened. */
      cardId?: string;
      rev?: number;
      shownForMs?: number;
    }
  | { t: 'menu'; item: MenuItemId }
  | { t: 'lifecycle'; event: 'menu_open' | 'menu_close' | 'exit_prompt' | 'exit' | 'foreground' }
  | { t: 'start' }
  | { t: 'stop' }
  | { t: 'brief' }
  | { t: 'view'; name: ViewName }
  | { t: 'demo'; speed?: number; autotap?: boolean }
  | { t: 'ping' };

/** Role byte in front of every PCM frame. */
export const ROLE_BYTE: Record<SpeakerRole, number> = { unknown: 0, self: 1, other: 2 };
export const ROLE_OF_BYTE: Record<number, SpeakerRole> = { 0: 'unknown', 1: 'self', 2: 'other' };
