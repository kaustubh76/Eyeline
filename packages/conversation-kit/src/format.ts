import { getTextWidth, pxTruncate } from '@evenrealities/pretext';
import type { Card, Tone } from './types.js';

/**
 * How wide a string renders. The G2 firmware has one proportional LVGL font
 * (27 px line height); @evenrealities/pretext carries its glyph table, so we
 * fit text by pixels instead of guessing a column count.
 */
export interface LensMetrics {
  width(text: string): number;
  /** Shorten to fit `maxPx`, appending "..." when something was cut. */
  truncate(text: string, maxPx: number): string;
}

export const G2_METRICS: LensMetrics = {
  width: (t) => getTextWidth(t),
  truncate: (t, max) => pxTruncate(t, max),
};

/** Fixed-width fallback for adapters without font metrics. */
export function charMetrics(pxPerChar = 12): LensMetrics {
  return {
    width: (t) => [...t].length * pxPerChar,
    truncate: (t, max) => {
      const chars = [...t];
      const fit = Math.floor(max / pxPerChar);
      return chars.length <= fit ? t : `${chars.slice(0, Math.max(0, fit - 3)).join('').trimEnd()}...`;
    },
  };
}

/**
 * Lens budget on the 576 x 288 canvas: text containers are 560 px wide with
 * ~8 px inner padding; we keep a few px of slack below the 544 px wrap point
 * so nothing ever wraps or grows a scrollbar.
 */
export const LENS = {
  /** Max rendered width of any line, px. */
  maxPx: 530,
  /** Body lines under the title. */
  maxBodyLines: 3,
  /** Title + body + hint. */
  maxLines: 5,
  lineHeightPx: 27,
} as const;

/** Glyphs verified to render on G2 (Even design guidelines + simulator 0.9.5). */
export const LENS_GLYPHS = '●○▲▼△▽▶▷◀■□━─│★·•…→←↑↓°±×';

const REPLACEMENTS: [RegExp, string][] = [
  [/[‘’‛′]/g, "'"],
  [/[“”‟″]/g, '"'],
  [/[–—−]/g, '-'],
  [/[✓✔]/g, 'ok'],
  [/[✗✘]/g, 'x'],
];
const DISALLOWED = new RegExp(`[^\\x20-\\x7E${LENS_GLYPHS}]`, 'gu');

/** Make text safe for the firmware font: printable ASCII plus the verified glyphs. */
export function lensSafe(text: string): string {
  let t = text;
  for (const [re, rep] of REPLACEMENTS) t = t.replace(re, rep);
  t = t.replace(DISALLOWED, '');
  return t.replace(/\s+/g, ' ').trim();
}

export function fit(text: string, metrics: LensMetrics = G2_METRICS, maxPx: number = LENS.maxPx): string {
  const t = lensSafe(text);
  return metrics.width(t) <= maxPx ? t : metrics.truncate(t, maxPx);
}

/** Back-compat alias used by older callers. */
export function clip(text: string): string {
  return fit(text);
}

/** What one card looks like on the lens, split across the lens containers. */
export interface LensFrame {
  id: string;
  rev: number;
  kind: Card['kind'];
  tone: Tone;
  title: string;
  body: string[];
  hint: string;
  /** Waits for a tap; the glasses draw it framed and bright. */
  decision: boolean;
  /** Milliseconds until a decision withdraws itself, when known. */
  expiresInMs?: number;
}

export function hintFor(card: Card): string {
  const parts: string[] = [];
  const tap = card.actions.find((a) => a.gesture === 'click');
  const dbl = card.actions.find((a) => a.gesture === 'double_click');
  const hold = card.actions.find((a) => a.gesture === 'long_press');
  if (tap) parts.push(`tap ${tap.label}`);
  if (dbl) parts.push(`2x ${dbl.label}`);
  if (card.variants && card.variants.length > 1) parts.push(`swipe ${card.kind === 'message' ? 'next' : card.kind === 'call' || card.kind === 'manage' ? 'size' : 'more'}`);
  if (hold) parts.push(`hold ${hold.label}`);
  return parts.join(' | ');
}

export function layoutCard(card: Card, nowMs?: number, metrics: LensMetrics = G2_METRICS): LensFrame {
  const decision = card.tone === 'decision';
  const title = fit(decision ? `▶ ${card.title}` : card.title, metrics);
  const body = card.lines
    .map((l) => fit(l, metrics))
    .filter((l) => l.length > 0)
    .slice(0, LENS.maxBodyLines);
  return {
    id: card.id,
    rev: card.rev,
    kind: card.kind,
    tone: card.tone,
    title,
    body,
    hint: fit(hintFor(card), metrics),
    decision,
    expiresInMs: card.expiresAtMs !== undefined && nowMs !== undefined ? Math.max(0, card.expiresAtMs - nowMs) : undefined,
  };
}

/** The whole card as one string (console demo, logs, single-container lenses). */
export function renderCard(card: Card, metrics: LensMetrics = G2_METRICS): string {
  const f = layoutCard(card, undefined, metrics);
  return [f.title, ...f.body, ...(f.hint ? [f.hint] : [])].join('\n');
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

/** 24h change with a direction glyph: "▲3.1%", "▼9.8%". */
export function fmtChange(p: number | undefined): string {
  if (p === undefined || !Number.isFinite(p)) return '';
  return `${p >= 0 ? '▲' : '▼'}${Math.abs(p).toFixed(1)}%`;
}

/** Position size: "12", "6.5", "0.0293". */
export function fmtQty(q: number): string {
  if (!Number.isFinite(q)) return '-';
  const a = Math.abs(q);
  const digits = a >= 100 ? 0 : a >= 1 ? 2 : 4;
  return Number(q.toFixed(digits)).toString();
}

export function fmtUsd(v: number): string {
  const sign = v < 0 ? '-' : '+';
  const a = Math.abs(v);
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(1)}k`;
  return `${sign}$${a.toFixed(0)}`;
}
