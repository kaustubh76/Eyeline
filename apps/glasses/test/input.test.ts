import { describe, expect, it } from 'vitest';
import { Deduper, mapEvent, roleByte } from '../src/input.js';

describe('mapEvent (shapes recorded from the Even Hub simulator 0.9.5)', () => {
  it('a tap is a sysEvent without eventType (protobuf default 0)', () => {
    expect(mapEvent({ sysEvent: { eventSource: 1 } })).toEqual({ kind: 'gesture', gesture: 'click', source: 'right' });
    expect(mapEvent({ textEvent: {} })).toEqual({ kind: 'gesture', gesture: 'click', source: 'unknown' });
  });

  it('distinguishes ring and temple when the host says so', () => {
    expect(mapEvent({ sysEvent: { eventType: 3, eventSource: 2 } })).toEqual({ kind: 'gesture', gesture: 'double_click', source: 'ring' });
    expect(mapEvent({ sysEvent: { eventType: 3, eventSource: 'TOUCH_EVENT_FROM_GLASSES_L' } })).toEqual({ kind: 'gesture', gesture: 'double_click', source: 'left' });
  });

  it('swipes arrive as textEvents on the capture container', () => {
    expect(mapEvent({ textEvent: { eventType: 1 } })).toMatchObject({ gesture: 'up' });
    expect(mapEvent({ textEvent: { eventType: 2 } })).toMatchObject({ gesture: 'down' });
  });

  it('hold and release, menu open/close and menu choices', () => {
    expect(mapEvent({ sysEvent: { eventType: 9 } })).toMatchObject({ gesture: 'long_press' });
    expect(mapEvent({ sysEvent: { eventType: 10 } })).toMatchObject({ gesture: 'long_press_release' });
    expect(mapEvent({ sysEvent: { eventType: 4 } })).toEqual({ kind: 'lifecycle', event: 'foreground_enter' });
    expect(mapEvent({ sysEvent: { eventType: 5 } })).toEqual({ kind: 'lifecycle', event: 'foreground_exit' });
    expect(mapEvent({ sysEvent: { eventType: 7 } })).toEqual({ kind: 'lifecycle', event: 'exit' });
    expect(mapEvent({ menuItemClickEvent: { itemID: 2 } })).toEqual({ kind: 'menu', itemID: 2 });
  });

  it('ignores audio and IMU', () => {
    expect(mapEvent({ audioEvent: {} })).toBeNull();
    expect(mapEvent({ sysEvent: { eventType: 8 } })).toBeNull();
  });

  it('encodes speaker roles for the wire', () => {
    expect([roleByte('self'), roleByte('other'), roleByte('unknown'), roleByte(undefined)]).toEqual([1, 2, 0, 0]);
  });
});

describe('Deduper (regression: one tap, two envelopes)', () => {
  it('collapses the same tap arriving twice, whatever the source', () => {
    let t = 0;
    const d = new Deduper(250, 600, () => t);
    expect(d.accept({ kind: 'gesture', gesture: 'click', source: 'unknown' })).toBe(true);
    t = 40;
    expect(d.accept({ kind: 'gesture', gesture: 'click', source: 'ring' })).toBe(false);
    t = 400;
    expect(d.accept({ kind: 'gesture', gesture: 'click', source: 'ring' })).toBe(true);
  });

  it('counts the window from the accepted tap: a real second tap 300 ms later is never swallowed by repeats', () => {
    let t = 0;
    const d = new Deduper(250, 600, () => t);
    expect(d.accept({ kind: 'gesture', gesture: 'click', source: 'ring' })).toBe(true);
    t = 100;
    expect(d.accept({ kind: 'gesture', gesture: 'click', source: 'ring' })).toBe(false); // firmware repeat
    t = 200;
    expect(d.accept({ kind: 'gesture', gesture: 'click', source: 'ring' })).toBe(false); // repeat again
    t = 300;
    expect(d.accept({ kind: 'gesture', gesture: 'click', source: 'ring' })).toBe(true); // the wearer's second tap
  });

  it('different gestures are never merged; repeated system events are', () => {
    let t = 0;
    const d = new Deduper(250, 600, () => t);
    expect(d.accept({ kind: 'gesture', gesture: 'click', source: 'right' })).toBe(true);
    expect(d.accept({ kind: 'gesture', gesture: 'down', source: 'right' })).toBe(true);
    expect(d.accept({ kind: 'lifecycle', event: 'foreground_exit' })).toBe(true);
    t = 90;
    expect(d.accept({ kind: 'lifecycle', event: 'foreground_exit' })).toBe(false);
  });
});

describe('the OS menu', () => {
  it('keeps its order (the simulator driver counts on Cafe demo being 6th) and adds My voice last', async () => {
    const { MENU_ITEMS } = await import('@eyeline/conversation-kit/protocol');
    expect(MENU_ITEMS.map((m) => m.label)).toEqual(['Start / end', 'My book', 'Telegram', 'Next meeting', 'Mute 10 min', 'Cafe demo', 'My voice', 'My desk', 'Desk demo']);
    expect(new Set(MENU_ITEMS.map((m) => m.itemID)).size).toBe(MENU_ITEMS.length);
    expect(MENU_ITEMS.length).toBeLessThanOrEqual(10); // firmware limit
    for (const m of MENU_ITEMS) expect(new TextEncoder().encode(m.label).length).toBeLessThanOrEqual(16); // cut at ~16 on G2
  });
});
