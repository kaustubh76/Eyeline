/**
 * The decision journal in Telegram, desk on or off: /journal sends today's
 * record (CSV) with where it stands on Base, /proof checks the newest anchor
 * against the chain. Read-only: nothing here signs or sends a transaction.
 */
import { verifyLatest } from './anchor.js';
import type { AnchorService, AnchorStatus } from './anchor-service.js';
import { addressUrl, publicRpc, type Rpc } from './integrations/base-sepolia.js';
import { escapeHtml, type TelegramBot } from './integrations/telegram-bot.js';
import { journalCsv, type Journal } from './journal.js';

const num = (n: number) => n.toLocaleString('en-US');

/** One HTML line: what of today is pinned, by which wallet, with a link to the newest anchor. */
export function pinLine(s: AnchorStatus): string {
  if (s.mode === 'off') return `Not pinned on Base: ${escapeHtml(s.reason ?? 'off')}.`;
  if (!s.last) return 'Not pinned on Base yet.';
  const who = s.mode === 'demo' ? 'the demo wallet (a throwaway)' : "EYELINE's Coinbase wallet";
  const today = s.today.pinned ? `today's entries 1-${s.today.pinned} pinned` : 'nothing from today pinned yet';
  const link = `<a href="${s.last.url}">${s.last.block !== undefined ? `block ${num(s.last.block)}` : 'the newest anchor'}</a>`;
  return `Pinned on Base Sepolia (testnet) by ${who}: ${today}, latest ${link}${s.pending ? `; ${s.pending} newer waiting (every ${s.everyMin} min)` : ''}.`;
}

/** The /proof answer: the newest anchor on chain, the journal against it, and (real wallet) nothing else sent. */
export async function proofText(o: { dir: string; rpc: Rpc; status: AnchorStatus }): Promise<{ text: string; url?: string }> {
  const demo = o.status.mode === 'demo';
  const r = await verifyLatest({ dir: o.dir, rpc: o.rpc, demo });
  if (!r.records) return { text: 'No anchors yet: the journal has not been pinned on Base.' };
  const lines = [r.ok ? '<b>Journal proof: OK</b>' : '<b>Journal proof: PROBLEM</b>'];
  const l = r.latest;
  if (l) lines.push(`Newest anchor: block ${num(l.block)}, ${l.time.slice(0, 16).replace('T', ' ')} UTC, pins ${l.heads.map((h) => `${h.day} 1-${h.seq}`).join(', ')}. Every entry it pins matches the journal.`);
  else if (r.pending) lines.push('The newest anchor is sent and not mined yet.');
  if (r.sent !== undefined) lines.push(`The wallet has sent ${r.sent} transaction${r.sent === 1 ? '' : 's'}; ${r.records} ${r.records === 1 ? 'is a listed anchor' : 'are listed anchors'}${r.ok ? ', nothing else' : ''}.`);
  if (demo) lines.push('Demo wallet: it pins throwaway journals, so this is not the proof of the real one.');
  for (const p of r.problems) lines.push(`• ${escapeHtml(p)}`);
  lines.push('', 'Every anchor, no keys: npm run journal:proof');
  return { text: lines.join('\n'), url: l?.url ?? (r.address ? addressUrl(r.address) : undefined) };
}

export function registerJournalBot(bot: TelegramBot, journal: Journal, anchors: AnchorService, o: { log: (m: string) => void; rpc?: Rpc }): void {
  const rpc = o.rpc ?? publicRpc();
  bot.onCommand('journal', async () => {
    const entries = journal.read();
    const v = journal.verify();
    if (!entries.length) return `No decisions recorded today (UTC). ${pinLine(anchors.status())}`;
    const day = new Date().toISOString().slice(0, 10);
    const caption = [
      `<b>Decision journal ${day}</b>: ${entries.length} entries, hash chain ${v.ok ? 'intact' : `BROKEN at line ${v.brokenAtLine}`}${v.head ? `, head <code>${v.head.slice(0, 16)}</code>` : ''}.`,
      pinLine(anchors.status()),
      'Check it any time: npm run journal:verify (the chain) and npm run journal:proof (the pins).',
    ].join('\n');
    await bot.sendDocument(`eyeline-journal-${day}.csv`, journalCsv(entries), caption);
  });
  bot.onCommand('proof', async () => {
    // Updates are handled one at a time (and a Stars checkout must be answered within 10 s):
    // answer now, then send the result when the chain has answered - in that order, even when
    // the result is instant ("No anchors yet").
    void bot
      .send('Checking the journal against Base Sepolia...')
      .then(() => proofText({ dir: journal.dir, rpc, status: anchors.status() }))
      .then((r) => bot.send(r.text, r.url ? [[{ text: 'View on BaseScan', url: r.url }]] : undefined))
      .catch((e: unknown) => {
        const why = (e as Error).message;
        o.log(`telegram: /proof failed (${why})`);
        // Never leave the chat at "Checking...".
        return bot.send(`Couldn't reach Base Sepolia (${escapeHtml(why.slice(0, 120))}). Nothing is wrong with the journal for that; try /proof again in a minute.`).catch(() => undefined);
      });
  });
}
