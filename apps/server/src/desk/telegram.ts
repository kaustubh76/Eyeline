/**
 * The Desk in Telegram: read-only by design. /carry, /desk and /journal tell
 * you everything; alerts reach you away from the glasses; money only ever
 * moves from a tap on the lens. /pilot sells the $5 pilot in Telegram Stars.
 */
import { escapeHtml, type TelegramBot } from '../integrations/telegram-bot.js';
import { journalCsv, type Journal } from '../journal.js';
import type { Store } from '../store.js';
import { cardWorthy, per8hPct, signedPct } from './carry.js';
import { held, usd } from './cards.js';
import type { Desk, DeskEvent } from './desk.js';
import { VENUE_LABEL } from './types.js';

export const PILOT_PAYLOAD = 'eyeline-pilot-30d';

interface PilotState {
  members: { userId?: number; name?: string; chargeId: string; stars: number; at: string; until?: string; recurring?: boolean }[];
}

const when = (ms: number) => new Date(ms).toISOString().slice(11, 16) + 'Z';

export function carryReport(list: Awaited<ReturnType<Desk['opportunities']>>, sizeUsd: number): string {
  if (!list.length) return 'No carry right now: no two tradable venues disagree enough on funding.';
  const lines = [`<b>Best funding carries</b> | $${sizeUsd}/leg, 7-day hold, after taker fees and the live book both ways`];
  for (const c of list) {
    lines.push(
      `${cardWorthy(c) ? '●' : '○'} <b>${escapeHtml(c.symbol)}</b> ${c.netAprPct.toFixed(0)}% net (${c.grossAprPct.toFixed(0)}% gross) | breakeven ${Number.isFinite(c.breakevenH) ? c.breakevenH.toFixed(0) : '-'}h\n` +
        `   short ${VENUE_LABEL[c.short.venue]} ${signedPct(per8hPct(c.short.hourly))}/8h | long ${VENUE_LABEL[c.long.venue]} ${signedPct(per8hPct(c.long.hourly))}/8h | ${escapeHtml(c.short.source)} ${when(c.short.at)}, ${escapeHtml(c.long.source)} ${when(c.long.at)}`,
    );
  }
  lines.push('', '● clears the lens bar: net >= 15% APR and breakeven <= 72 h. Data, not advice: nothing trades without your tap on the lens.');
  return lines.join('\n');
}

export async function deskReport(desk: Desk, journal: Journal): Promise<string> {
  const hs = await desk.health();
  const exp = desk.experiment();
  const lines = [`<b>Desk</b> | ${hs.length} open pair${hs.length === 1 ? '' : 's'} | funding booked today ${usd(desk.fundingToday())}`];
  for (const h of hs) {
    const p = h.pair;
    lines.push(
      `• <b>${escapeHtml(p.symbol)}</b> short ${escapeHtml(p.short.label)} / long ${escapeHtml(p.long.label)} | ${p.short.qty} each | held ${held(Date.now() - p.openedAt)}${p.tag ? ' | experiment' : ''}\n` +
        `   funding ${usd(h.fundingUsd)} | fees ${usd(-h.feesUsd)} | price ${usd(h.upnlUsd + p.realizedUsd)} | <b>net ${usd(h.netUsd)}</b>\n` +
        `   carry now ${h.carryNowAprPct !== undefined ? `${h.carryNowAprPct.toFixed(0)}% APR` : 'n/a'} | nearest liquidation ${h.worst.distPct !== undefined ? `${h.worst.distPct.toFixed(0)}% away (${escapeHtml(h.worst.leg.label)})` : 'n/a'}${h.level !== 'ok' ? ` | <b>${h.level.toUpperCase()}</b>` : ''}${h.flipped ? ' | <b>FLIPPED</b>' : ''}`,
    );
  }
  if (exp) lines.push('', `Experiment since ${exp.startedAt.slice(0, 16).replace('T', ' ')} UTC: up to ${exp.n} pairs at $${exp.usd}/leg, chosen by the engine's fixed rule.`);
  const v = journal.verify();
  lines.push(`Journal today: ${v.entries} entries, chain ${v.ok ? 'intact' : `BROKEN at line ${v.brokenAtLine}`}${v.head ? ` | head ${v.head.slice(0, 12)}` : ''}`);
  return lines.join('\n');
}

export function alertText(e: DeskEvent): string {
  if (e.type === 'guard') {
    const w = e.h.worst;
    return `<b>${e.level === 'urgent' ? 'URGENT' : 'Heads-up'}: ${escapeHtml(e.h.pair.symbol)} ${w.leg.side} leg ${w.distPct?.toFixed(1)}% from liquidation</b> on ${escapeHtml(w.leg.label)}.\nThe other leg is fine. Trim both together from the lens (tap the card), so the hedge stays a hedge.`;
  }
  if (e.type === 'flip') return `<b>${escapeHtml(e.h.pair.symbol)} carry flipped</b>: now ${e.h.carryNowAprPct?.toFixed(1)}% APR. Net so far ${usd(e.h.netUsd)}. Unwind both legs from the lens, or keep.`;
  return `<b>UNHEDGED: ${escapeHtml(e.pair.symbol)}</b> - ${escapeHtml(e.error)}. Check both venues now.`;
}

export function registerDeskBot(bot: TelegramBot, desk: Desk, journal: Journal, store: Store, o: { pilotStars: number; log: (m: string) => void }): void {
  bot.onCommand('carry', async () => carryReport(await desk.opportunities(5), desk.sizeUsd));
  bot.onCommand('desk', async () => deskReport(desk, journal));
  bot.onCommand('journal', async () => {
    const entries = journal.read();
    const v = journal.verify();
    if (!entries.length) return 'No decisions recorded today (UTC).';
    const day = new Date().toISOString().slice(0, 10);
    await bot.sendDocument(`eyeline-journal-${day}.csv`, journalCsv(entries), `<b>Decision journal ${day}</b>: ${entries.length} entries, hash chain ${v.ok ? 'intact' : `BROKEN at line ${v.brokenAtLine}`}${v.head ? `, head <code>${v.head.slice(0, 16)}</code>` : ''}. Check it any time: npm run journal:verify`);
  });
  bot.onCommand('pilot', async () => {
    const st = store.read<PilotState>('pilot.json', { members: [] });
    const link = await bot.invoiceLink({
      title: 'EYELINE pilot',
      description: 'Cross-exchange funding desk + meeting copilot on Even G2: carry board, leg guard, two-leg execution on testnets, decision journal, Telegram recaps. 30 days, renews monthly; cancel any time in Telegram.',
      payload: PILOT_PAYLOAD,
      stars: o.pilotStars,
      subscription: true,
    });
    await bot.send(
      `<b>EYELINE pilot: ${o.pilotStars} Stars / 30 days</b> (about $5)\nEverything in the pilot, renews monthly, cancel any time from Telegram's subscriptions.${st.members.length ? `\nPilot members so far: ${st.members.length}.` : ''}`,
      [[{ text: `Join for ${o.pilotStars} ⭐`, url: link }]],
    );
  });
  bot.onPayment(
    (q) => (q.payload === PILOT_PAYLOAD && q.currency === 'XTR' && q.total === o.pilotStars ? undefined : 'This invoice is out of date - send /pilot for a fresh one.'),
    async (p, from) => {
      const st = store.read<PilotState>('pilot.json', { members: [] });
      st.members.push({ userId: from.id, name: from.name, chargeId: p.telegram_payment_charge_id, stars: p.total_amount, at: new Date().toISOString(), until: p.subscription_expiration_date ? new Date(p.subscription_expiration_date * 1000).toISOString() : undefined, recurring: p.is_recurring });
      store.write('pilot.json', st);
      o.log(`pilot: ${p.total_amount} Stars from ${from.name ?? from.id}${p.is_recurring ? ' (subscription)' : ''}`);
      return `<b>Welcome to the EYELINE pilot.</b> ${p.total_amount} Stars received${p.subscription_expiration_date ? `; renews ${new Date(p.subscription_expiration_date * 1000).toISOString().slice(0, 10)}` : ''}. Send /desk or /carry any time.`;
    },
  );
  desk.on((e) => {
    void bot.send(alertText(e)).catch((err) => o.log(`telegram: desk alert failed (${(err as Error).message})`));
  });
}
