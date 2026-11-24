/**
 * Map raw Even Hub events to EYELINE gestures. Kept pure so it can be tested
 * without the bridge. Numeric values mirror the SDK's OsEventTypeList and
 * EventSourceType (PB enums).
 */
export type Gesture = 'click' | 'double_click' | 'up' | 'down' | 'long_press';
export type InputSource = 'ring' | 'right' | 'left' | 'unknown';

const EV = {
  CLICK: 0,
  SCROLL_TOP: 1,
  SCROLL_BOTTOM: 2,
  DOUBLE_CLICK: 3,
  FOREGROUND_ENTER: 4,
  FOREGROUND_EXIT: 5,
  ABNORMAL_EXIT: 6,
  SYSTEM_EXIT: 7,
  IMU: 8,
  LONG_PRESS: 9,
  LONG_PRESS_RELEASE: 10,
} as const;

export interface RawEvent {
  textEvent?: { eventType?: number | string };
  listEvent?: { eventType?: number | string };
  sysEvent?: { eventType?: number | string; eventSource?: number | string };
  audioEvent?: unknown;
}

export type Mapped =
  | { kind: 'gesture'; gesture: Gesture; source: InputSource }
  | { kind: 'lifecycle'; event: 'foreground' | 'background' | 'exit' }
  | null;

const NAMES: Record<string, number> = {
  CLICK_EVENT: EV.CLICK, CLICK: EV.CLICK,
  SCROLL_TOP_EVENT: EV.SCROLL_TOP, SCROLL_TOP: EV.SCROLL_TOP,
  SCROLL_BOTTOM_EVENT: EV.SCROLL_BOTTOM, SCROLL_BOTTOM: EV.SCROLL_BOTTOM,
  DOUBLE_CLICK_EVENT: EV.DOUBLE_CLICK, DOUBLE_CLICK: EV.DOUBLE_CLICK,
  FOREGROUND_ENTER_EVENT: EV.FOREGROUND_ENTER, FOREGROUND_EXIT_EVENT: EV.FOREGROUND_EXIT,
  ABNORMAL_EXIT_EVENT: EV.ABNORMAL_EXIT, SYSTEM_EXIT_EVENT: EV.SYSTEM_EXIT,
  IMU_DATA_REPORT: EV.IMU,
  LONG_PRESS_EVENT: EV.LONG_PRESS, LONG_PRESS: EV.LONG_PRESS,
  LONG_PRESS_RELEASE_EVENT: EV.LONG_PRESS_RELEASE, LONG_PRESS_RELEASE: EV.LONG_PRESS_RELEASE,
};

function eventType(raw: number | string | undefined): number {
  // Protobuf omits default values, so a click (0) can arrive with no eventType.
  if (raw === undefined || raw === null) return EV.CLICK;
  if (typeof raw === 'number') return raw;
  const n = Number(raw);
  if (Number.isFinite(n)) return n;
  return NAMES[raw] ?? -1;
}

function sourceOf(raw: number | string | undefined): InputSource {
  const v = typeof raw === 'string' ? raw.toUpperCase() : raw;
  if (v === 2 || v === 'TOUCH_EVENT_FROM_RING' || v === 'RING') return 'ring';
  if (v === 1 || v === 'TOUCH_EVENT_FROM_GLASSES_R' || v === 'GLASSES_R') return 'right';
  if (v === 3 || v === 'TOUCH_EVENT_FROM_GLASSES_L' || v === 'GLASSES_L') return 'left';
  return 'unknown';
}

export function mapEvent(e: RawEvent): Mapped {
  if (e.audioEvent) return null;
  const item = e.sysEvent ?? e.textEvent ?? e.listEvent;
  if (!item) return null;
  const t = eventType(item.eventType);
  const source = sourceOf(e.sysEvent?.eventSource);
  switch (t) {
    case EV.CLICK:
      return { kind: 'gesture', gesture: 'click', source };
    case EV.DOUBLE_CLICK:
      return { kind: 'gesture', gesture: 'double_click', source };
    case EV.SCROLL_TOP:
      return { kind: 'gesture', gesture: 'up', source };
    case EV.SCROLL_BOTTOM:
      return { kind: 'gesture', gesture: 'down', source };
    case EV.LONG_PRESS:
      return { kind: 'gesture', gesture: 'long_press', source };
    case EV.FOREGROUND_ENTER:
      return { kind: 'lifecycle', event: 'foreground' };
    case EV.FOREGROUND_EXIT:
      return { kind: 'lifecycle', event: 'background' };
    case EV.ABNORMAL_EXIT:
    case EV.SYSTEM_EXIT:
      return { kind: 'lifecycle', event: 'exit' };
    default:
      return null;
  }
}

/** Role byte used on the wire in front of every PCM frame. */
export function roleByte(role: string | undefined): number {
  if (role === 'self') return 1;
  if (role === 'other') return 2;
  return 0;
}
