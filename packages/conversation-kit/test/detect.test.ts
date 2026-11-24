import { describe, expect, it } from 'vitest';
import { detect, findAssets, findNumbers } from '../src/detect.js';

const kinds = (text: string, speaker: 'self' | 'other' = 'self') => detect(text, speaker).map((d) => d.kind);

describe('findAssets', () => {
  it('finds plain names and tickers in order', () => {
    expect(findAssets('Solana looks heavy but ETH is fine').map((a) => a.symbol)).toEqual(['SOL', 'ETH']);
  });

  it('ignores ambiguous English words without trading context', () => {
    expect(findAssets("We're near the office, send me the link").map((a) => a.symbol)).toEqual([]);
    expect(findAssets('the hype around this conference is wild')).toEqual([]);
  });

  it('accepts ambiguous words with $, upper case, or trading context', () => {
    expect(findAssets('I like $NEAR here').map((a) => a.symbol)).toEqual(['NEAR']);
    expect(findAssets('OP is underrated').map((a) => a.symbol)).toEqual(['OP']);
    expect(findAssets('the hype unlock is coming').map((a) => a.symbol)).toEqual(['HYPE']);
  });
});

describe('findNumbers', () => {
  it('parses k/m/b and percents', () => {
    const n = findNumbers('ETH at 3,412 or 4k, TVL is 2.5 billion and it is up 12%');
    expect(n.map((x) => x.value)).toEqual([3412, 4000, 2.5e9, 12]);
    expect(n[3]?.percent).toBe(true);
  });
});

describe('detect', () => {
  it('detects a self call with entry and stop', () => {
    const d = detect("Honestly I'm going long ETH here at 3,412, stop at 3,300.", 'self');
    const call = d.find((x) => x.kind === 'call');
    expect(call).toMatchObject({ kind: 'call', symbol: 'ETH', side: 'long', price: 3412, stop: 3300 });
  });

  it('does not treat a negated statement as a call', () => {
    expect(kinds("I'm not long SOL anymore")).not.toContain('call');
  });

  it('detects managing a position with a fraction', () => {
    const d = detect("I think I'll trim half my SOL", 'self');
    expect(d.find((x) => x.kind === 'manage')).toMatchObject({ symbol: 'SOL', op: 'trim', fraction: 0.5 });
  });

  it('detects close as full fraction', () => {
    const d = detect("I'm going to close my BTC", 'self');
    expect(d.find((x) => x.kind === 'manage')).toMatchObject({ op: 'close', fraction: 1 });
  });

  it('detects a question about your position', () => {
    const d = detect('Wait, are you still long Solana?', 'other');
    expect(d.find((x) => x.kind === 'position_question')).toMatchObject({ symbol: 'SOL' });
  });

  it('detects claims: unlock, funding, change, price', () => {
    expect(detect('The HYPE unlock is next week, everyone knows', 'other').find((x) => x.kind === 'claim')).toMatchObject({
      topic: 'unlock',
      symbol: 'HYPE',
      when: 'next week',
    });
    expect(detect('Funding on SOL is negative right now', 'other').find((x) => x.kind === 'claim')).toMatchObject({
      topic: 'funding',
      sign: -1,
    });
    expect(detect('BTC is down 8% today', 'other').find((x) => x.kind === 'claim')).toMatchObject({
      topic: 'change',
      value: 8,
      sign: -1,
    });
    expect(detect('ETH is trading at 2,900', 'other').find((x) => x.kind === 'claim')).toMatchObject({
      topic: 'price',
      value: 2900,
    });
  });

  it('captures follow-ups with due dates', () => {
    const d = detect("I'll send you the deck by Thursday.", 'self');
    expect(d.find((x) => x.kind === 'followup')).toMatchObject({ due: 'by thursday' });
  });

  it('does not read the stop as the entry price (regression)', () => {
    const d = detect("I'm going long ETH here, stop at 3,300.", 'self');
    const call = d.find((x) => x.kind === 'call');
    expect(call).toMatchObject({ stop: 3300 });
    expect(call && 'price' in call ? call.price : undefined).toBeUndefined();
  });

  it('captures imperative follow-ups like "intro me to Aisha" (regression)', () => {
    const d = detect('And intro me to Aisha next week.', 'other');
    expect(d.find((x) => x.kind === 'followup')).toMatchObject({ due: 'next week' });
  });
});
