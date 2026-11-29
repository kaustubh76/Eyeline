/**
 * Map raw Even Hub events to EYELINE inputs. Pure, so it is tested without
 * the bridge. Shapes verified in the Even Hub simulator 0.9.5:
 *   tap          sysEvent  { eventSource }             (eventType omitted = CLICK 0)
 *   double tap   sysEvent  { eventType: 3, eventSource }
 *   swipe up     textEvent { eventType: 1 }   on the capture container
 *   swipe down   textEvent { eventType: 2 }
 *   hold         sysEvent  { eventType: 9 }, release { eventType: 10 }
 *   menu opened  sysEvent  { eventType: 4 }, closed { eventType: 5 }
 *   menu choice  menuItemClickEvent { itemID }
 */
export type Gesture = 'click' | 'double_click' | 'up' | 'down' | 'long_press' | 'long_press_release';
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
  menuItemClickEvent?: { itemID?: number | string };
  audioEvent?: unknown;
}

export type Mapped =
  | { kind: 'gesture'; gesture: Gesture; source: InputSource }
  | { kind: 'lifecycle'; event: 'foreground_enter' | 'foreground_exit' | 'exit' }
  | { kind: 'menu'; itemID: number }
  | null;

const NAMES: Record<string, number> = {
  CLICK_EVENT: EV.CLICK,
  CLICK: EV.CLICK,
  SCROLL_TOP_EVENT: EV.SCROLL_TOP,
  SCROLL_TOP: EV.SCROLL_TOP,
  SCROLL_BOTTOM_EVENT: EV.SCROLL_BOTTOM,
  SCROLL_BOTTOM: EV.SCROLL_BOTTOM,
  DOUBLE_CLICK_EVENT: EV.DOUBLE_CLICK,
  DOUBLE_CLICK: EV.DOUBLE_CLICK,
  FOREGROUND_ENTER_EVENT: EV.FOREGROUND_ENTER,
  FOREGROUND_EXIT_EVENT: EV.FOREGROUND_EXIT,
  ABNORMAL_EXIT_EVENT: EV.ABNORMAL_EXIT,
  SYSTEM_EXIT_EVENT: EV.SYSTEM_EXIT,
  IMU_DATA_REPORT: EV.IMU,
  LONG_PRESS_EVENT: EV.LONG_PRESS,
  LONG_PRESS: EV.LONG_PRESS,
  LONG_PRESS_RELEASE_EVENT: EV.LONG_PRESS_RELEASE,
  LONG_PRESS_RELEASE: EV.LONG_PRESS_RELEASE,
};

function eventType(raw: number | string | undefined): number {
  // Protobuf omits default values: a tap (0) arrives with no eventType.
  if (raw === undefined || raw === null || raw === '') return EV.CLICK;
  if (typeof raw === 'number') return raw;
  const n = Number(raw);
  if (Number.isFinite(n)) return n;
  return NAMES[raw] ?? -1;
}

export function sourceOf(raw: number | string | undefined): InputSource {
  const v = typeof raw === 'string' ? raw.toUpperCase() : raw;
  if (v === 2 || v === 'TOUCH_EVENT_FROM_RING' || v === 'RING' || v === '2') return 'ring';
  if (v === 1 || v === 'TOUCH_EVENT_FROM_GLASSES_R' || v === 'GLASSES_R' || v === '1') return 'right';
  if (v === 3 || v === 'TOUCH_EVENT_FROM_GLASSES_L' || v === 'GLASSES_L' || v === '3') return 'left';
  return 'unknown';
}

export function mapEvent(e: RawEvent): Mapped {
  if (e.audioEvent) return null;
  if (e.menuItemClickEvent) {
    const id = Number(e.menuItemClickEvent.itemID);
    return Number.isFinite(id) && id > 0 ? { kind: 'menu', itemID: id } : null;
  }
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
    case EV.LONG_PRESS_RELEASE:
      return { kind: 'gesture', gesture: 'long_press_release', source };
    case EV.FOREGROUND_ENTER:
      return { kind: 'lifecycle', event: 'foreground_enter' };
    case EV.FOREGROUND_EXIT:
      return { kind: 'lifecycle', event: 'foreground_exit' };
    case EV.ABNORMAL_EXIT:
    case EV.SYSTEM_EXIT:
      return { kind: 'lifecycle', event: 'exit' };
    default:
      return null;
  }
}

/**
 * The same physical tap can reach us twice (a text and a system envelope;
 * firmware repeats system events 50-100 ms apart). Identical inputs inside
 * the window after the last accepted one collapse into it: the first wins,
 * whatever its source. The window counts from the accepted input, so a real
 * second tap 300 ms later is never swallowed by a chain of repeats.
 */
export class Deduper {
  private last = new Map<string, number>();
  constructor(
    private readonly gestureMs = 250,
    private readonly lifecycleMs = 600,
    private readonly now: () => number = () => Date.now(),
  ) {}

  accept(m: Exclude<Mapped, null>): boolean {
    const key = m.kind === 'gesture' ? `g:${m.gesture}` : m.kind === 'lifecycle' ? `l:${m.event}` : `m:${m.itemID}`;
    const window = m.kind === 'gesture' ? this.gestureMs : this.lifecycleMs;
    const t = this.now();
    const prev = this.last.get(key);
    if (prev !== undefined && t - prev < window) return false;
    this.last.set(key, t);
    return true;
  }
}

/** Role byte used on the wire in front of every PCM frame. */
export function roleByte(role: string | undefined): number {
  if (role === 'self') return 1;
  if (role === 'other') return 2;
  return 0;
}
