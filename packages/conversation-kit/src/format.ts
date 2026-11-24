import type { Card } from './types.js';

/**
 * Lens budget. The G2 firmware has one built-in font, wraps at container width
 * and silently drops glyphs it doesn't have. We stay well inside the ~10 lines
 * the display can show so a cue never floods the view mid-conversation.
 */
export const LENS = {
  /** Characters per line we allow (conservative for the 576 px canvas). */
  cols: 32,
  /** Max lines in a card body, including the title line. */
  maxLines: 5,
} as const;

const REPLACEMENTS: [RegExp, string][] = [
  [/[‘’‛]/g, "'"],
  [/[“”‟]/g, '"'],
  [/[–—−]/g, '-'],
  [/…/g, '...'],
  [/[▲↑]/g, '^'],
  [/[▼↓]/g, 'v'],
  [/·/g, '|'],
  [/→/g, '->'],
];

/** Make text safe for the firmware font: ASCII only, single spaces. */
export function lensSafe(text: string): string {
  let t = text;
  for (const [re, rep] of REPLACEMENTS) t = t.replace(re, rep);
  // eslint-disable-next-line no-control-regex
  t = t.replace(/[^\x20-\x7E]/g, '');
  return t.replace(/\s+/g, ' ').trim();
}

export function clip(text: string, cols: number = LENS.cols): string {
  const t = lensSafe(text);
  return t.length <= cols ? t : `${t.slice(0, Math.max(0, cols - 3)).trimEnd()}...`;
}

/** Render a card to the exact string sent to a G2 text container. */
export function renderCard(card: Card): string {
  const lines = [card.title, ...card.lines].map((l) => clip(l)).filter((l) => l.length > 0);
  const hint = card.actions
    .filter((a) => a.gesture === 'click' || a.gesture === 'double_click')
    .map((a) => `${a.gesture === 'click' ? 'tap' : '2x'}:${a.label}`)
    .join(' ');
  const budget = hint ? LENS.maxLines - 1 : LENS.maxLines;
  const body = lines.slice(0, budget);
  if (hint) body.push(clip(hint));
  return body.join('\n');
}

/* ------------------------------ number formatting ------------------------------ */

export function fmtPrice(p: number): string {
  if (!Number.isFinite(p)) return '-';
  if (p >= 1000) return p.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (p >= 1) return p.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
  if (p >= 0.01) return p.toFixed(4);
  return p.toPrecision(3);
}

export function fmtPct(p: number | undefined, digits = 1): string {
  if (p === undefined || !Number.isFinite(p)) return '-';
  const s = p.toFixed(digits);
  return p > 0 ? `+${s}%` : `${s}%`;
}

export function fmtUsd(v: number): string {
  const sign = v < 0 ? '-' : '+';
  const a = Math.abs(v);
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(1)}k`;
  return `${sign}$${a.toFixed(0)}`;
}
