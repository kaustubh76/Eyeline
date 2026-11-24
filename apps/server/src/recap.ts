import { fmtPct, fmtPrice, type SessionLedger, type Quote } from '@eyeline/conversation-kit';
import type { Fill } from './exchange/types.js';
import { escapeHtml } from './integrations/telegram.js';

export interface RecapInput {
  ledger: SessionLedger;
  durationMs: number;
  startedAt: Date;
  /** Who the conversation was with (from the calendar), if known. */
  withWhom?: string;
  fills: Fill[];
  quotesNow: Map<string, Quote | null>;
  gist?: string[] | null;
}

export interface Recap {
  title: string;
  gist: string[];
  tokens: string[];
  actions: string[];
  claims: string[];
  questions: string[];
  calls: string[];
  followups: { text: string; due?: string }[];
  /** symbol -> price at first mention (for the follow-up nudge). */
  mentionPrices: Record<string, number>;
}

const mins = (ms: number) => Math.max(1, Math.round(ms / 60_000));

export function buildRecap(i: RecapInput): Recap {
  const { ledger } = i;
  const firstPrice = new Map<string, number>();
  for (const m of ledger.mentions) if (m.price !== undefined && !firstPrice.has(m.symbol)) firstPrice.set(m.symbol, m.price);
  const symbols = [...new Set(ledger.mentions.map((m) => m.symbol))];

  const tokens = symbols.map((s) => {
    const then = firstPrice.get(s);
    const now = i.quotesNow.get(s)?.price;
    if (then && now) return `${s}: ${fmtPrice(then)} when mentioned -> ${fmtPrice(now)} now (${fmtPct(((now - then) / then) * 100)})`;
    return `${s}: mentioned`;
  });

  const actions = i.fills.map((f) =>
    f.ok
      ? `${f.side === 'SELL' ? 'Sold' : 'Bought'} ${f.qty} ${f.symbol}${f.avgPrice ? ` @ ${fmtPrice(f.avgPrice)}` : ''} on ${f.venue}${f.orderId ? ` (order ${f.orderId})` : ''}`
      : `Failed ${f.symbol} order on ${f.venue}: ${f.error ?? 'unknown error'}`,
  );

  const claims = ledger.claims.map((c) => {
    const mark = c.item.check.verdict === 'contradicted' ? 'NO' : c.item.check.verdict === 'confirmed' ? 'OK' : '??';
    return `${mark} "${c.item.text}" -> ${c.item.check.detail}${c.item.check.source ? ` [${c.item.check.source}]` : ''}`;
  });

  const questions = ledger.questions.map((q) => `Asked about your ${q.item.symbol ?? 'book'}: "${q.item.text}"`);
  const calls = ledger.calls.map(
    (c) =>
      `${c.item.side.toUpperCase()} ${c.item.symbol}${c.item.price ? ` @ ${fmtPrice(c.item.price)}` : ''}${c.item.stop ? `, stop ${fmtPrice(c.item.stop)}` : ''}: "${c.item.text}"`,
  );
  const followups = ledger.followups.map((f) => ({ text: f.item.text, due: f.item.due }));

  const date = i.startedAt.toISOString().slice(0, 16).replace('T', ' ');
  return {
    title: `Conversation${i.withWhom ? ` with ${i.withWhom}` : ''} | ${date} UTC | ${mins(i.durationMs)} min`,
    gist: i.gist ?? [],
    tokens,
    actions,
    claims,
    questions,
    calls,
    followups,
    mentionPrices: Object.fromEntries(firstPrice),
  };
}

export function recapSections(r: Recap): { heading: string; bullets: string[] }[] {
  return [
    { heading: 'Gist', bullets: r.gist },
    { heading: 'Coins discussed (price at mention -> now)', bullets: r.tokens },
    { heading: 'Your actions', bullets: r.actions },
    { heading: 'Claims checked', bullets: r.claims },
    { heading: 'Your calls', bullets: r.calls },
    { heading: 'Questions about your book', bullets: r.questions },
    { heading: 'Follow-ups', bullets: r.followups.map((f) => `${f.text}${f.due ? ` (${f.due})` : ''}`) },
  ];
}

export function recapTelegramHtml(r: Recap): string {
  const parts = [`<b>${escapeHtml(r.title)}</b>`];
  for (const s of recapSections(r)) {
    if (s.bullets.length === 0) continue;
    parts.push(`\n<b>${escapeHtml(s.heading)}</b>`);
    for (const b of s.bullets) parts.push(`• ${escapeHtml(b)}`);
  }
  return parts.join('\n');
}

export function recapPlainText(r: Recap): string {
  const parts = [r.title];
  for (const s of recapSections(r)) {
    if (s.bullets.length === 0) continue;
    parts.push('', s.heading.toUpperCase(), ...s.bullets.map((b) => `- ${b}`));
  }
  return parts.join('\n');
}

/** Five lines for the lens when the session ends. */
export function recapLens(r: Recap, sentTo: string[]): { title: string; lines: string[] } {
  const contradicted = r.claims.filter((c) => c.startsWith('NO')).length;
  return {
    title: `RECAP | ${r.tokens.length} coins`,
    lines: [
      `${r.actions.length} action${r.actions.length === 1 ? '' : 's'} | ${r.calls.length} call${r.calls.length === 1 ? '' : 's'}`,
      `${r.claims.length} claims, ${contradicted} NO`,
      `${r.followups.length} follow-up${r.followups.length === 1 ? '' : 's'}`,
      sentTo.length ? `sent: ${sentTo.join(', ')}` : 'saved locally',
    ],
  };
}

/** The 24h nudge: what happened to the coins you talked about. */
export function followupHtml(r: Recap, quotesNow: Map<string, Quote | null>): string | null {
  const lines: string[] = [];
  for (const [sym, then] of Object.entries(r.mentionPrices)) {
    const now = quotesNow.get(sym)?.price;
    if (!now) continue;
    lines.push(`• ${sym}: ${fmtPrice(then)} -> ${fmtPrice(now)} (${fmtPct(((now - then) / then) * 100)}) since you discussed it`);
  }
  if (lines.length === 0 && r.followups.length === 0) return null;
  const todo = r.followups.map((f) => `• ${escapeHtml(f.text)}${f.due ? ` (${escapeHtml(f.due)})` : ''}`);
  return [
    `<b>Since: ${escapeHtml(r.title)}</b>`,
    ...lines.map(escapeHtml),
    ...(todo.length ? ['', '<b>Still open</b>', ...todo] : []),
  ].join('\n');
}
