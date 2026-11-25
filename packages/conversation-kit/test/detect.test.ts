import { describe, expect, it } from 'vitest';
import { detect, findAssets, findNumbers, fractionOf, sentences } from '../src/detect.js';
import { followupOwner, resolveSpeaker } from '../src/speaker.js';

const kinds = (text: string, speaker: 'self' | 'other' = 'self') => detect(text, speaker).map((d) => d.kind);
const find = <K extends string>(text: string, kind: K, speaker: 'self' | 'other' | 'unknown' = 'self') =>
  detect(text, speaker).find((d) => d.kind === kind) as Record<string, unknown> | undefined;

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

describe('sentences (regression: decimals)', () => {
  it('does not split on a decimal point', () => {
    expect(sentences('Funding on SOL is 0.01% right now. Shorts are paying?')).toEqual([
      { text: 'Funding on SOL is 0.01% right now.', question: false },
      { text: 'Shorts are paying?', question: true },
    ]);
    expect(sentences('SOL at 68.99 looks heavy')).toHaveLength(1);
  });

  it('keeps a decimal value inside a claim', () => {
    expect(find('ETH is trading at 1,681.50 now', 'claim', 'other')).toMatchObject({ topic: 'price', value: 1681.5 });
  });
});

describe('detect: calls', () => {
  it('detects a self call with entry and stop', () => {
    expect(find("Honestly I'm going long ETH here at 3,412, stop at 3,300.", 'call')).toMatchObject({
      symbol: 'ETH',
      side: 'long',
      price: 3412,
      stop: 3300,
    });
  });

  it('does not read the stop as the entry price', () => {
    const call = find("I'm going long ETH here, stop at 3,300.", 'call');
    expect(call).toMatchObject({ stop: 3300 });
    expect(call?.['price']).toBeUndefined();
  });

  it('does not treat a negated statement as a call', () => {
    expect(kinds("I'm not long SOL anymore")).not.toContain('call');
  });

  it('never turns the past tense into a trade (regression)', () => {
    expect(kinds('I bought SOL at 120 back in 2023')).not.toContain('call');
    expect(kinds('I was long ETH last week')).not.toContain('call');
    expect(kinds('We went long BTC in March')).not.toContain('call');
  });

  it('ignores idioms that contain trading words (regression)', () => {
    expect(kinds("I'll stay in SOL as long as it holds 60")).not.toContain('call');
    expect(kinds("I'll buy you a coffee, ETH can wait")).not.toContain('call');
    expect(kinds('In short, I think SOL is fine')).not.toContain('call');
  });

  it('picks the coin the verb is about, not just the first coin', () => {
    expect(find("I bought some SOL and now I'm going long ETH here", 'call')).toMatchObject({ symbol: 'ETH', side: 'long' });
  });
});

describe('detect: managing a position', () => {
  it('detects a trim with a fraction', () => {
    expect(find("I think I'll trim half my SOL", 'manage')).toMatchObject({ symbol: 'SOL', op: 'trim', fraction: 0.5, defaulted: false });
  });

  it('close means everything', () => {
    expect(find("I'm going to close my BTC", 'manage')).toMatchObject({ op: 'close', fraction: 1 });
  });

  it('"close half" is a 50% trim, not a full close (regression)', () => {
    expect(find("I'll close half my SOL", 'manage')).toMatchObject({ op: 'trim', fraction: 0.5 });
  });

  it('marks an unspecified size as a default so the card can say so', () => {
    expect(find("I'll take some off SOL here", 'manage')).toMatchObject({ fraction: 0.5, defaulted: true });
    expect(find("I'll sell a third of my ETH", 'manage')).toMatchObject({ fraction: 1 / 3 });
  });

  it('parses fractions', () => {
    expect(fractionOf('trim 25 percent')).toEqual({ fraction: 0.25, explicit: true });
    expect(fractionOf('three quarters of it')).toEqual({ fraction: 0.75, explicit: true });
    expect(fractionOf('some of it')).toEqual({ fraction: 0.5, explicit: false });
  });
});

describe('detect: questions, claims, follow-ups', () => {
  it('detects questions about your position in several phrasings', () => {
    expect(find('Wait, are you still long Solana?', 'position_question', 'other')).toMatchObject({ symbol: 'SOL' });
    expect(find("What's your exposure to SOL?", 'position_question', 'other')).toMatchObject({ symbol: 'SOL' });
    expect(find('How much ETH do you have?', 'position_question', 'other')).toMatchObject({ symbol: 'ETH' });
  });

  it('detects claims: unlock, funding, change, price', () => {
    expect(find('The HYPE unlock is next week, everyone knows', 'claim', 'other')).toMatchObject({ topic: 'unlock', symbol: 'HYPE', when: 'next week' });
    expect(find('Funding on SOL is negative right now', 'claim', 'other')).toMatchObject({ topic: 'funding', sign: -1 });
    expect(find('BTC is down 8% today', 'claim', 'other')).toMatchObject({ topic: 'change', value: 8, sign: -1 });
    expect(find('ETH is trading at 2,900', 'claim', 'other')).toMatchObject({ topic: 'price', value: 2900 });
  });

  it('captures follow-ups with due dates and who owes them', () => {
    expect(find("I'll send you the deck by Thursday.", 'followup', 'self')).toMatchObject({ due: 'by thursday', owner: 'you' });
    expect(find('Can you send me the deck by Thursday?', 'followup', 'other')).toMatchObject({ owner: 'you' });
    expect(find('And intro me to Aisha next week.', 'followup', 'other')).toMatchObject({ due: 'next week', owner: 'you' });
    expect(find("I'll intro you to Aisha next week.", 'followup', 'other')).toMatchObject({ owner: 'them' });
  });
});

describe('speaker inference when the audio has no role', () => {
  it('a question about "your" position comes from the other person', () => {
    const q = detect('Are you still long SOL?', 'unknown').find((d) => d.kind === 'position_question')!;
    expect(resolveSpeaker(q, 'unknown')).toBe('other');
  });

  it('first-person intents are the wearer, still tap-gated downstream', () => {
    const m = detect("I'll trim half my SOL", 'unknown').find((d) => d.kind === 'manage')!;
    expect(resolveSpeaker(m, 'unknown')).toBe('self');
  });

  it('known roles always win', () => {
    const m = detect("I'll trim half my SOL", 'other').find((d) => d.kind === 'manage')!;
    expect(resolveSpeaker(m, 'other')).toBe('other');
  });

  it('owner of a follow-up with an unknown speaker', () => {
    expect(followupOwner('Can you send me the deck?', 'unknown')).toBe('you');
    expect(followupOwner("I'll send you the deck", 'unknown')).toBe('unknown');
  });
});

describe('what Deepgram actually returns (live, 2026-11-25)', () => {
  // Verbatim nova-3 transcripts of synthesized speech: tickers come back as words ("soul", "HYP").
  it('still finds the question, the claim and the trim', () => {
    expect(detect('Wait, are you still long solana?', 'unknown').find((d) => d.kind === 'position_question')).toMatchObject({ symbol: 'SOL' });
    expect(detect('Funding on HYP is negative right now, shots are crowded.', 'unknown').find((d) => d.kind === 'claim')).toMatchObject({ topic: 'funding', symbol: 'HYPE', sign: -1 });
    expect(detect("I'll trim half my soul into this bounce.", 'unknown').find((d) => d.kind === 'manage')).toMatchObject({ symbol: 'SOL' });
  });

  it('a misheard ticker never counts without trading context', () => {
    expect(findAssets('bless your soul, what a week')).toEqual([]);
    expect(findAssets('hyp hyp hooray')).toEqual([]);
  });
});
