import { describe, expect, it } from 'vitest';
import { statusCard } from '../src/cards.js';
import { detect } from '../src/detect.js';
import { CueEngine } from '../src/engine.js';
import { resolveDue, windowFor } from '../src/time.js';
import type { Card, Detection } from '../src/types.js';

const one = <K extends Detection['kind']>(text: string, kind: K, speaker: 'self' | 'other' = 'self') =>
  detect(text, speaker).find((d) => d.kind === kind) as Extract<Detection, { kind: K }> | undefined;

describe('no false NO from claims (CLM-07)', () => {
  it('a number that does not follow "is now / currently" is no price claim', () => {
    expect(one('ETH is now the second biggest coin, top 2 for sure', 'claim', 'other')).toBeUndefined();
    expect(one('ETH is trading at 2,900', 'claim', 'other')).toMatchObject({ topic: 'price', value: 2900 }); // spec check
    expect(one('BTC is currently at 95k', 'claim', 'other')).toMatchObject({ topic: 'price', value: 95000 });
  });

  it('a change said over a week or a month is marked: 24h data cannot call it wrong', () => {
    expect(one('BTC is down 8% this week', 'claim', 'other')).toMatchObject({ topic: 'change', value: 8, sign: -1, window: 'other' });
    expect(one('BTC is down 8% today', 'claim', 'other')).toEqual(expect.not.objectContaining({ window: 'other' })); // spec check
    expect(one('SOL rallied 40% since launch', 'claim', 'other')).toMatchObject({ window: 'other' });
  });

  it('only a minus right before the percentage makes funding negative', () => {
    expect(one('funding on SOL is 0.01% and it pays 24-7', 'claim', 'other')).toMatchObject({ topic: 'funding', sign: 1 });
    expect(one('funding on SOL is -0.01% now', 'claim', 'other')).toMatchObject({ topic: 'funding', sign: -1 });
    expect(one('Funding on SOL is negative right now', 'claim', 'other')).toMatchObject({ topic: 'funding', sign: -1 }); // spec check
  });
});

describe('trim size comes from the trim, not any number nearby (DET-07)', () => {
  it('reads the size in the trim clause only', () => {
    expect(one("I'll trim my SOL, it's up 40% this week", 'manage')).toMatchObject({ op: 'trim', fraction: 0.5, defaulted: true });
    expect(one("I'll trim my SOL this quarter", 'manage')).toMatchObject({ fraction: 0.5, defaulted: true });
    expect(one("I'll trim 40% of my SOL", 'manage')).toMatchObject({ fraction: 0.4 });
    expect(one("I'll trim a quarter of my SOL", 'manage')).toMatchObject({ fraction: 0.25 });
    expect(one('I think I\'ll trim half my SOL', 'manage')).toMatchObject({ op: 'trim', fraction: 0.5 }); // spec check
    expect(one("I'm going to close my BTC", 'manage')).toMatchObject({ op: 'close', fraction: 1 }); // spec check
  });
});

describe('phrases that are not trades make no decision card', () => {
  it('"close to buying" and "short on time" are neither a close nor a trade', () => {
    expect(detect("I'm close to buying more ETH", 'self').filter((d) => d.kind === 'manage' || d.kind === 'call')).toEqual([]);
    expect(detect("I'm short on time today, ETH looks fine", 'self').filter((d) => d.kind === 'call')).toEqual([]);
  });
});

describe('entry and stop (DET-06)', () => {
  it('reads "@ 3,412", any "at" before the number, and a hyphenated stop-loss', () => {
    expect(one("I'm going long ETH @ 3,412, stop at 3,300", 'call')).toMatchObject({ side: 'long', price: 3412, stop: 3300 });
    expect(one("Looking at ETH, I'm going long here at 3,412", 'call')).toMatchObject({ price: 3412 });
    expect(one("I'm going long ETH here, stop-loss 3,300", 'call')).toMatchObject({ stop: 3300, price: undefined });
    expect(one("Honestly I'm going long ETH here at 3,412, stop at 3,300.", 'call')).toMatchObject({ price: 3412, stop: 3300 }); // spec check
    expect(one("I'm going long ETH here, stop at 3,300.", 'call')).toMatchObject({ price: undefined, stop: 3300 }); // spec check
  });
});

describe('"end of the day/week/month" (CLM-05)', () => {
  const now = new Date('2026-11-29T10:00:00Z'); // a Sunday
  const DAY = 86_400_000;
  it('gets the same window and due date as "end of day/week/month"', () => {
    expect(windowFor('end of the day', now)).toEqual([now.getTime(), now.getTime() + DAY]);
    expect(windowFor('end of the week', now)).toEqual([now.getTime(), now.getTime() + 8 * DAY]);
    expect(windowFor('end of the month', now)).toEqual([now.getTime(), now.getTime() + 31 * DAY]);
    expect(resolveDue('end of the day', now)?.getDate()).toBe(new Date(now).getDate());
    expect(resolveDue('end of the week', now)).not.toBeNull();
  });
});

describe('stale cards leave the queue on every tick (ENG-06)', () => {
  it('a context card that waited 30 s behind a decision is not shown when the decision expires', () => {
    let t = 0;
    const e = new CueEngine({ providers: {}, now: () => t });
    const decision: Card = { ...statusCard('▶ TRIM 50% SOL?', ['reduce-only market order'], 0, 92, 'decision'), sticky: true, expiresAtMs: 30_000 };
    e.push(decision);
    e.offer({ ...statusCard('SOL 241.30 ▼2.1%', ['you LONG 3x +13.4%'], 0, 45), kind: 'context', entityKey: 'ctx:SOL', symbol: 'SOL' });
    expect(e.current?.title).toBe('▶ TRIM 50% SOL?');
    t = 31_000;
    e.pump();
    expect(e.current).toBeNull();
  });
});
