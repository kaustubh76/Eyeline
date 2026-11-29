import {
  fmtPct,
  fmtPrice,
  resolveDue,
  shortDate,
  type Owner,
  type Quote,
  type SessionLedger,
  type SpeakerRole,
  WHEN_RE,
} from '@eyeline/conversation-kit';
import type { Fill } from './exchange/types.js';
import { escapeHtml } from './integrations/telegram-bot.js';

export interface Counterpart {
  name: string;
  email?: string;
  /** @username or numeric id, when known (notes or Telegram dialog match). */
  telegram?: string;
}

export interface RecapInput {
  ledger: SessionLedger;
  durationMs: number;
  startedAt: Date;
  meetingTitle?: string;
  counterpart?: Counterpart;
  fills: Fill[];
  quotesNow: Map<string, Quote | null>;
  venue: string;
  bookmarks?: string[];
  /** Optional AI wording; the deterministic text is always there first. */
  gistOverride?: string[] | null;
  messageOverride?: string | null;
  storeTranscript?: boolean;
}

export interface RecapFollowup {
  text: string;
  owner: Owner;
  /** Who said it (pronouns flip for the other person's requests). */
  speaker: SpeakerRole;
  dueText?: string;
  dueIso?: string;
}

export interface Recap {
  id: string;
  title: string;
  startedAt: string;
  durationMin: number;
  counterpart?: Counterpart;
  gist: string[];
  coins: string[];
  actions: string[];
  claims: string[];
  yourCalls: string[];
  theirCalls: string[];
  questions: string[];
  followups: RecapFollowup[];
  /** "✅ Follow-ups done" was pressed: the 24 h check leaves them out. */
  followupsDone?: boolean;
  unconfirmed: string[];
  bookmarks: string[];
  /** Draft for the person you met, ready to send with one tap. */
  followupMessage: string;
  /** symbol -> price at first mention (for the 24 h nudge). */
  mentionPrices: Record<string, number>;
  venue: string;
  stats: { coins: number; trades: number; calls: number; contradicted: number; youOwe: number };
  transcript?: string[];
}

const mins = (ms: number) => Math.max(1, Math.round(ms / 60_000));
const firstName = (n?: string) => (n ? (n.split(/[\s@]/)[0] ?? n) : '');

/** "Can you send me the deck by Thursday?" (them) -> "I'll send you the deck by Thursday". */
export function asCommitment(text: string, speaker: SpeakerRole): string {
  let t = text.trim().replace(/[.!?]+$/, '');
  for (let i = 0; i < 2; i++) t = t.replace(/^(done|ok|okay|sure|yes|yeah|and|also|so|great|perfect)[,.!]?\s+/i, '');
  if (speaker !== 'self') {
    t = t.replace(/^(can|could|would|will) (you|u)\s+/i, '').replace(/^please\s+/i, '');
    t = t.replace(/\bme\b/gi, 'you').replace(/\bmy\b/gi, 'your').replace(/\bus\b/gi, 'you');
  } else {
    t = t.replace(/^(i'll|i will|let me|i'm going to|im going to|i can)\s+/i, '');
  }
  return `I'll ${t}`;
}

function joinCommitments(items: string[]): string {
  const bare = items.map((s, i) => (i === 0 ? s : s.replace(/^I'll\s+/, '')));
  if (bare.length <= 1) return bare[0] ?? '';
  return `${bare.slice(0, -1).join(', ')} and ${bare[bare.length - 1]}`;
}

function fillLine(f: Fill): string {
  if (!f.ok) return `Not executed: ${f.symbol} on ${f.venue} - ${f.error ?? 'rejected'}`;
  const verb = f.side === 'SELL' ? 'Sold' : 'Bought';
  const px = f.avgPrice ? ` @ ${fmtPrice(f.avgPrice)}` : '';
  const stop = f.stop ? (f.stop.placed ? `, stop ${fmtPrice(f.stop.requested)} set` : `, STOP NOT SET (${f.stop.error ?? 'rejected'})`) : '';
  const ref = f.tx ? ` (tx ${f.tx.url})` : f.orderId ? ` (order ${f.orderId})` : '';
  return `${verb} ${f.qty} ${f.symbol}${px} on ${f.venue}${ref}${stop}`;
}

export function buildRecap(i: RecapInput): Recap {
  const { ledger } = i;
  const firstPrice = new Map<string, { price: number; source?: string }>();
  for (const m of ledger.mentions) if (m.price !== undefined && !firstPrice.has(m.symbol)) firstPrice.set(m.symbol, { price: m.price, source: m.source });
  const symbols = [...new Set(ledger.mentions.map((m) => m.symbol))];

  const coins = symbols.map((s) => {
    const then = firstPrice.get(s);
    const now = i.quotesNow.get(s);
    if (then && now) {
      return `${s}: ${fmtPrice(then.price)} when mentioned -> ${fmtPrice(now.price)} now (${fmtPct(((now.price - then.price) / then.price) * 100)})${now.source ? ` [${now.source}${now.synthetic ? ', not live' : ''}]` : ''}`;
    }
    return `${s}: mentioned`;
  });

  const actions = i.fills.map(fillLine);
  const claims = ledger.claims.map((c) => {
    const mark = c.item.check.verdict === 'contradicted' ? 'NO' : c.item.check.verdict === 'confirmed' ? 'OK' : '??';
    return `${mark} "${c.item.text}" -> ${c.item.check.detail}${c.item.check.source ? ` [${c.item.check.source}]` : ''}`;
  });
  const callLine = (c: SessionLedger['calls'][number]) =>
    `${c.item.side.toUpperCase()} ${c.item.symbol}${c.item.price ? ` @ ${fmtPrice(c.item.price)}` : ''}${c.item.stop ? `, stop ${fmtPrice(c.item.stop)}` : ''}: "${c.item.text}"`;
  const yourCalls = ledger.calls.filter((c) => c.speaker === 'self').map(callLine);
  const theirMoves = (ledger.moves ?? [])
    .filter((m) => m.speaker === 'other')
    .map((m) => `${m.item.op === 'close' || m.item.fraction >= 1 ? 'CLOSE' : `TRIM ${Math.round(m.item.fraction * 100)}%`} ${m.item.symbol}: "${m.item.text}"`);
  const theirCalls = [...ledger.calls.filter((c) => c.speaker !== 'self').map(callLine), ...theirMoves];
  const questions = ledger.questions.map((q) => `Asked about your ${q.item.symbol ?? 'book'}: "${q.item.text}"`);
  const followups: RecapFollowup[] = ledger.followups.map((f) => {
    const due = resolveDue(f.item.due, i.startedAt);
    return { text: f.item.text, owner: f.item.owner, speaker: f.speaker, dueText: f.item.due, dueIso: due?.toISOString() };
  });
  const unconfirmed = ledger.expired.map((e) => `Offered, not confirmed: ${e.item.title}`);

  const who = i.counterpart?.name;
  // RCP-02: the same clock as the recap's id (UTC), wherever the server runs.
  const date = `${i.startedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const title = `${i.meetingTitle ?? (who ? `Meeting with ${who}` : 'Conversation')} | ${date} | ${mins(i.durationMs)} min`;

  // Deterministic gist: what happened, in the order a reader cares about.
  const gist: string[] = [];
  if (symbols.length) gist.push(`Talked about ${symbols.join(', ')} (${mins(i.durationMs)} min).`);
  const done = i.fills.filter((f) => f.ok);
  // Routed fills (one exchange, several venues) carry their venue's label: name each one's venue.
  const routed = done.some((f) => f.label);
  const venues = new Set(done.map((f) => f.venue));
  const verbs = (onEach: boolean) => done.map((f) => `${f.side === 'SELL' ? 'sold' : 'bought'} ${f.qty} ${f.symbol}${onEach ? ` on ${f.label ?? f.venue}` : ''}`).join(' and ');
  if (done.length && routed && venues.size > 1) gist.push(`You ${verbs(true)}.`);
  else if (done.length) gist.push(`You ${verbs(false)} on ${routed ? done[0]!.venue : i.venue}.`);
  const nos = ledger.claims.filter((c) => c.item.check.verdict === 'contradicted');
  if (nos.length) gist.push(`${nos.length} claim${nos.length > 1 ? 's' : ''} contradicted by live data: ${nos.map((c) => `${c.item.symbol ?? ''} ${c.item.topic}`.trim()).join(', ')}.`);
  if (questions.length) gist.push(`${who ? firstName(who) : 'They'} asked about your ${[...new Set(ledger.questions.map((q) => q.item.symbol ?? 'book'))].join(', ')}.`);
  const owed = followups.filter((f) => f.owner === 'you');
  if (owed.length) gist.push(`You owe ${who ? firstName(who) : 'them'}: ${owed.map((f) => `${shortTask(f.text, f.speaker)}${f.dueIso ? ` (${shortDate(new Date(f.dueIso))})` : ''}`).join('; ')}.`);

  const mine = ledger.followups.filter((f) => f.item.owner === 'you').map((f) => asCommitment(f.item.text, f.speaker));
  const hello = who ? `Great to meet today, ${firstName(who)}.` : 'Great to meet today.';
  const followupMessage =
    i.messageOverride ?? (mine.length ? `${hello} As promised, ${joinCommitments(mine).replace(/^I'll/, "I'll")}.` : `${hello} Thanks for the time - talk soon.`);

  return {
    id: `${i.startedAt.toISOString().slice(0, 16).replace(/[:T]/g, '-')}${who ? `-${firstName(who).toLowerCase().replace(/[^a-z0-9]/g, '')}` : ''}`,
    title,
    startedAt: i.startedAt.toISOString(),
    durationMin: mins(i.durationMs),
    counterpart: i.counterpart,
    gist: i.gistOverride?.length ? i.gistOverride : gist,
    coins,
    actions,
    claims,
    yourCalls,
    theirCalls,
    questions,
    followups,
    unconfirmed,
    bookmarks: i.bookmarks ?? [],
    followupMessage,
    mentionPrices: Object.fromEntries([...firstPrice].map(([s, v]) => [s, v.price])),
    venue: i.venue,
    stats: { coins: symbols.length, trades: done.length, calls: yourCalls.length, contradicted: nos.length, youOwe: owed.length },
    transcript: i.storeTranscript ? ledger.transcript.map((t) => `${t.speaker === 'self' ? 'You' : t.speaker === 'other' ? 'Them' : '?'}: ${t.text}`) : undefined,
  };
}

function followupBullet(f: RecapFollowup): string {
  const who = f.owner === 'you' ? 'You owe' : f.owner === 'them' ? 'They owe' : 'Unclear';
  const due = f.dueIso ? ` - due ${shortDate(new Date(f.dueIso))}` : f.dueText ? ` - ${f.dueText}` : '';
  return `${who}: ${shortTask(f.text, f.speaker)}${due} ("${f.text.replace(/^(and|also|so)\s+/i, '')}")`;
}

export function recapSections(r: Recap): { heading: string; bullets: string[] }[] {
  return [
    { heading: 'Gist', bullets: r.gist },
    { heading: 'Follow-ups', bullets: r.followups.map(followupBullet) },
    { heading: 'Your actions', bullets: [...r.actions, ...r.unconfirmed] },
    { heading: 'Claims checked', bullets: r.claims },
    { heading: 'Coins discussed (price at mention -> now)', bullets: r.coins },
    { heading: 'Your calls', bullets: r.yourCalls },
    { heading: 'Their calls', bullets: r.theirCalls },
    { heading: 'Questions about your book', bullets: r.questions },
    { heading: 'Bookmarks', bullets: r.bookmarks },
    { heading: `Draft for ${r.counterpart?.name ?? 'them'}`, bullets: [r.followupMessage] },
  ];
}

export function recapTelegramHtml(r: Recap): string {
  const parts = [`<b>${escapeHtml(r.title)}</b>`];
  for (const s of recapSections(r)) {
    if (s.bullets.length === 0) continue;
    parts.push('', `<b>${escapeHtml(s.heading)}</b>`);
    for (const b of s.bullets) parts.push(`• ${escapeHtml(b)}`);
  }
  return parts.join('\n');
}

export function recapMarkdown(r: Recap): string {
  const parts = [`# ${r.title}`];
  for (const s of recapSections(r)) {
    if (s.bullets.length === 0) continue;
    parts.push('', `## ${s.heading}`, ...s.bullets.map((b) => `- ${b}`));
  }
  if (r.transcript?.length) parts.push('', '## Transcript', ...r.transcript.map((t) => `> ${t}`));
  return `${parts.join('\n')}\n`;
}

export function recapPlainText(r: Recap): string {
  const parts = [r.title];
  for (const s of recapSections(r)) {
    if (s.bullets.length === 0) continue;
    parts.push('', s.heading.toUpperCase(), ...s.bullets.map((b) => `- ${b}`));
  }
  return parts.join('\n');
}

/** "send you the deck by Thursday" -> "deck"; "intro you to Aisha next week" -> "intro Aisha". */
export function shortTask(text: string, speaker: SpeakerRole = 'self'): string {
  let t = asCommitment(text, speaker).replace(/^I'll\s+/, '');
  t = t.replace(new RegExp(`\\s*(by |on |before |until )?${WHEN_RE.source}.*$`, 'i'), '').trim();
  const intro = /^(intro|introduce)\s+(you|them|him|her)?\s*(to\s+)?(.+)$/i.exec(t);
  if (intro) return `intro ${intro[4]}`.trim();
  t = t.replace(/^(send|share|email|ping|forward|follow up( on| with)?|schedule|set up|book|loop in)\s+((you|them|him|her)\s+)?((to|on|with)\s+)?((the|a|an|our|your|my)\s+)?/i, '');
  return t.split(/\s+/).slice(0, 3).join(' ');
}

/** Lens summary when the session ends (title + up to 3 lines). */
export function recapLens(r: Recap, sentTo: string[]): { title: string; lines: string[] } {
  const owed = r.followups.filter((f) => f.owner === 'you');
  const owedText = owed.length
    ? `you owe: ${owed.map((f) => `${shortTask(f.text, f.speaker)}${f.dueIso ? ` ${shortDate(new Date(f.dueIso)).split(' ')[0]}` : ''}`).join(', ')}`
    : 'nothing owed';
  const s = r.stats;
  return {
    title: `RECAP ${r.durationMin}m | ${s.coins} coin${s.coins === 1 ? '' : 's'}`,
    lines: [
      `${s.trades} trade${s.trades === 1 ? '' : 's'} | ${s.calls} call${s.calls === 1 ? '' : 's'} | ${s.contradicted} NO`,
      owedText,
      sentTo.length ? `sent: ${sentTo.join(', ')}` : 'saved on this server',
    ],
  };
}

/** The 24 h nudge: what happened to the coins you talked about, and what is still open. */
export function followupHtml(r: Recap, quotesNow: Map<string, Quote | null>): string | null {
  const lines: string[] = [];
  for (const [sym, then] of Object.entries(r.mentionPrices)) {
    const now = quotesNow.get(sym)?.price;
    if (!now) continue;
    lines.push(`• ${sym}: ${fmtPrice(then)} -> ${fmtPrice(now)} (${fmtPct(((now - then) / then) * 100)}) since you discussed it`);
  }
  const open = r.followupsDone ? [] : r.followups.filter((f) => f.owner !== 'them');
  if (lines.length === 0 && open.length === 0) return null;
  return [
    `<b>Since: ${escapeHtml(r.title)}</b>`,
    ...lines.map(escapeHtml),
    ...(open.length ? ['', '<b>Still open</b>', ...open.map((f) => `• ${escapeHtml(followupBullet(f))}`)] : []),
  ].join('\n');
}
