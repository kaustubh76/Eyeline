import { findAssets, nextCardId, type Card, type CardAction, type CardVariant } from '@eyeline/conversation-kit';
import type { InboxMessage } from './telegram-user.js';

export interface InboxContext {
  /** A conversation is live on the glasses. */
  live: boolean;
  /** Telegram ids of the person you are meeting. */
  counterpartIds: Set<string>;
  /** Coins you hold right now. */
  held: Set<string>;
  /** Minutes until the current meeting ends, when known. */
  minutesLeft?: number;
}

export interface Relevance {
  show: boolean;
  priority: number;
  reason: string;
}

/**
 * Calm policy. Outside a conversation every message from a picked chat may
 * show. During one, only what is worth breaking eye contact for: the person
 * you are meeting, someone talking to you, or a coin you hold. The rest is a
 * count on the status line. Messages never interrupt (priority < 80).
 */
export function relevance(m: InboxMessage, ctx: InboxContext): Relevance {
  const coins = findAssets(m.text).map((a) => a.symbol);
  const heldHit = coins.find((c) => ctx.held.has(c));
  if (ctx.counterpartIds.has(m.chatId)) return { show: true, priority: 70, reason: 'from the person you are meeting' };
  if (m.mentionsMe) return { show: true, priority: ctx.live ? 55 : 60, reason: 'mentions you' };
  if (heldHit) return { show: true, priority: ctx.live ? 45 : 55, reason: `about your ${heldHit}` };
  if (!ctx.live) return { show: true, priority: 40, reason: 'from a chat you picked' };
  return { show: false, priority: 0, reason: 'held until after the conversation' };
}

/**
 * Smart defaults from our own context (calendar, session, the message's
 * shape) - computed locally, so no message text leaves for an AI.
 */
export function smartReplies(m: InboxMessage, ctx: InboxContext): string[] {
  const out: string[] = [];
  const question = /\?\s*$/.test(m.text);
  if (ctx.live) {
    const mins = ctx.minutesLeft && ctx.minutesLeft > 0 ? Math.min(90, Math.max(5, Math.round(ctx.minutesLeft / 5) * 5)) : 20;
    out.push(`In a meeting - back in ~${mins} min`);
  }
  if (question) {
    out.push('Yes, go ahead');
    out.push('No, hold off for now');
  } else {
    out.push('Seen, on it');
  }
  out.push('Call you after');
  if (!ctx.live) out.push('Will reply properly soon');
  return [...new Set(out)].slice(0, 4);
}

const clipQuote = (s: string, max = 64) => (s.length > max ? `"${s.slice(0, max - 3).trimEnd()}..."` : `"${s}"`);

/** A message on the lens: who, what, and one reply ready to send with a tap. */
export function messageCard(m: InboxMessage, replies: string[], priority: number, nowMs: number, ttlMs = 45_000): Card {
  const where = m.isPrivate ? 'DM' : m.chatTitle;
  const title = `TG ${m.sender.split(' ')[0]} | ${where}`;
  const quote = clipQuote(m.text.replace(/\s+/g, ' '));
  const dictate: CardAction = { gesture: 'long_press', label: 'speak', intent: { type: 'custom', name: 'dictate', payload: { key: m.key } } };
  const later: CardAction = { gesture: 'double_click', label: 'later', intent: { type: 'dismiss' } };
  const variants: CardVariant[] = replies.map((r) => ({
    title,
    lines: [quote, `> ${r}`],
    actions: [
      { gesture: 'click', label: 'send', intent: { type: 'custom', name: 'send_reply', payload: { key: m.key, text: r, executes: true } } },
      later,
      dictate,
    ],
  }));
  const v = variants[0]!;
  return {
    id: nextCardId('tg'),
    rev: 0,
    kind: 'message',
    tone: 'attention',
    priority: Math.min(79, priority),
    entityKey: `tg:${m.key}`,
    title: v.title,
    lines: v.lines,
    actions: v.actions,
    variants,
    variant: 0,
    sticky: true,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };
}

/** Swap in a dictated reply as the card's first, selected variant. */
export function withDictation(card: Card, key: string, text: string): Card {
  const base = card.variants?.[0];
  if (!base) return card;
  const v: CardVariant = {
    title: base.title,
    lines: [base.lines[0] ?? '', `> ${text}`],
    actions: base.actions.map((a) =>
      a.gesture === 'click' ? { ...a, intent: { type: 'custom', name: 'send_reply', payload: { key, text, executes: true } } } : a,
    ),
  };
  const variants = [v, ...(card.variants ?? [])];
  return { ...card, title: v.title, lines: v.lines, actions: v.actions, variants, variant: 0, rev: card.rev + 1 };
}

/** Recent messages from picked chats, newest first, for the Inbox view. */
export class Inbox {
  private items: InboxMessage[] = [];
  private held = 0;

  add(m: InboxMessage, shown: boolean): void {
    this.items = [m, ...this.items.filter((x) => x.key !== m.key)].slice(0, 30);
    if (!shown) this.held++;
  }

  get(key: string): InboxMessage | undefined {
    return this.items.find((x) => x.key === key);
  }

  latest(): InboxMessage | undefined {
    return this.items[0];
  }

  /** Messages held back during a conversation (status-line count). */
  get heldCount(): number {
    return this.held;
  }

  clearHeld(): void {
    this.held = 0;
  }
}
