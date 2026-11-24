import { describe, expect, it } from 'vitest';
import { mapEvent, roleByte } from '../src/input.js';

describe('mapEvent', () => {
  it('treats a missing eventType as a click (protobuf default)', () => {
    expect(mapEvent({ textEvent: {} })).toEqual({ kind: 'gesture', gesture: 'click', source: 'unknown' });
  });

  it('distinguishes ring and temple', () => {
    expect(mapEvent({ sysEvent: { eventType: 3, eventSource: 2 } })).toEqual({ kind: 'gesture', gesture: 'double_click', source: 'ring' });
    expect(mapEvent({ sysEvent: { eventType: 3, eventSource: 1 } })).toEqual({ kind: 'gesture', gesture: 'double_click', source: 'right' });
  });

  it('maps scrolls, long press and lifecycle', () => {
    expect(mapEvent({ sysEvent: { eventType: 'SCROLL_TOP_EVENT' } })?.kind).toBe('gesture');
    expect(mapEvent({ sysEvent: { eventType: 9, eventSource: 'TOUCH_EVENT_FROM_RING' } })).toEqual({ kind: 'gesture', gesture: 'long_press', source: 'ring' });
    expect(mapEvent({ sysEvent: { eventType: 5 } })).toEqual({ kind: 'lifecycle', event: 'background' });
    expect(mapEvent({ sysEvent: { eventType: 10 } })).toBeNull();
  });

  it('ignores audio events', () => {
    expect(mapEvent({ audioEvent: {} })).toBeNull();
  });

  it('encodes speaker roles for the wire', () => {
    expect([roleByte('self'), roleByte('other'), roleByte('unknown'), roleByte(undefined)]).toEqual([1, 2, 0, 0]);
  });
});
