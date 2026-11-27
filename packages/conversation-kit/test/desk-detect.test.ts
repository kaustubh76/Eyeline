import { describe, expect, it } from 'vitest';
import { detect } from '../src/detect.js';

const desk = (text: string) => detect(text, 'unknown').filter((d) => d.kind === 'desk');
const kinds = (text: string) => detect(text, 'unknown').map((d) => d.kind);

describe('desk intents from your own words', () => {
  it('opens a carry, with the size per leg when said', () => {
    expect(desk('Put on the SOL carry, 200 a leg.')).toEqual([expect.objectContaining({ kind: 'desk', op: 'open', symbol: 'SOL', usd: 200 })]);
    expect(desk("I'll put on the ETH carry, $300 per leg")).toEqual([expect.objectContaining({ op: 'open', symbol: 'ETH', usd: 300 })]);
    expect(desk("Let's open a funding trade on BTC, 1k each side")).toEqual([expect.objectContaining({ op: 'open', symbol: 'BTC', usd: 1000 })]);
    expect(desk("I'm going to run the delta-neutral on SOL")[0]).toMatchObject({ op: 'open', symbol: 'SOL', usd: undefined });
  });

  it('closes a carry as a two-leg close, never as a position close', () => {
    expect(desk('Unwind the SOL carry.')).toEqual([expect.objectContaining({ op: 'close', symbol: 'SOL' })]);
    expect(kinds("I'm closing the SOL carry")).not.toContain('manage');
    expect(desk("I'm closing the SOL carry")[0]).toMatchObject({ op: 'close' });
  });

  it('hedges: half when said, all when not', () => {
    expect(desk('I should hedge half my SOL')[0]).toMatchObject({ op: 'hedge', symbol: 'SOL', fraction: 0.5 });
    expect(desk('Hedge my ETH')[0]).toMatchObject({ op: 'hedge', symbol: 'ETH', fraction: 1 });
  });

  it('ignores questions, negations and other people talking about carry', () => {
    expect(desk('Are you running the SOL carry?')).toEqual([]);
    expect(desk("I'm not putting on the SOL carry")).toEqual([]);
    expect(desk('Funding on SOL is crazy right now')).toEqual([]);
    expect(desk('He put on a carry trade on SOL last year')).toEqual([]); // not first person, not imperative
  });

  it('hears "soul" as SOL next to carry words (a common speech-to-text slip)', () => {
    expect(desk('Put on the soul carry, 200 a leg')[0]).toMatchObject({ op: 'open', symbol: 'SOL', usd: 200 });
  });

  it('leaves trims and calls alone', () => {
    expect(kinds("I'll trim half my SOL")).toContain('manage');
    expect(kinds("I'm going long ETH here, stop at 1,610")).toContain('call');
  });
});
