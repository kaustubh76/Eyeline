import type { FromGlasses, MenuItemId, ViewName } from '@eyeline/conversation-kit';

const GESTURES = new Set(['click', 'double_click', 'up', 'down', 'long_press', 'long_press_release']);
const SOURCES = new Set(['ring', 'right', 'left', 'unknown']);
const MENU = new Set<MenuItemId>(['toggle', 'book', 'inbox', 'brief', 'mute', 'demo', 'voice', 'desk', 'desk_demo']);
const VIEWS = new Set<ViewName>(['book', 'inbox', 'brief', 'desk']);
const LIFECYCLE = new Set(['menu_open', 'menu_close', 'exit_prompt', 'exit', 'foreground']);

const str = (v: unknown, max = 200): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Parse one JSON text frame from the glasses; anything malformed is dropped. */
export function parseClient(raw: string): FromGlasses | null {
  let m: Record<string, unknown>;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    m = v as Record<string, unknown>;
  } catch {
    return null;
  }
  switch (m['t']) {
    case 'hello': {
      const deviceId = str(m['deviceId'], 64);
      if (!deviceId || !/^[A-Za-z0-9_-]+$/.test(deviceId)) return null;
      const app = m['app'] && typeof m['app'] === 'object' ? (m['app'] as Record<string, unknown>) : {};
      return {
        t: 'hello',
        deviceId,
        code: str(m['code'], 12),
        token: str(m['token'], 100),
        app: { version: str(app['version'], 20), host: app['host'] === 'g2' ? 'g2' : 'browser' },
        fresh: m['fresh'] === true,
      };
    }
    case 'input': {
      const gesture = m['gesture'];
      if (typeof gesture !== 'string' || !GESTURES.has(gesture)) return null;
      const source = typeof m['source'] === 'string' && SOURCES.has(m['source']) ? (m['source'] as 'ring') : 'unknown';
      return { t: 'input', gesture: gesture as 'click', source, cardId: str(m['cardId'], 80), rev: num(m['rev']), shownForMs: num(m['shownForMs']) };
    }
    case 'menu':
      return typeof m['item'] === 'string' && MENU.has(m['item'] as MenuItemId) ? { t: 'menu', item: m['item'] as MenuItemId } : null;
    case 'lifecycle':
      return typeof m['event'] === 'string' && LIFECYCLE.has(m['event']) ? { t: 'lifecycle', event: m['event'] as 'exit' } : null;
    case 'view':
      return typeof m['name'] === 'string' && VIEWS.has(m['name'] as ViewName) ? { t: 'view', name: m['name'] as ViewName } : null;
    case 'demo':
      return { t: 'demo', speed: num(m['speed']), autotap: m['autotap'] === true };
    case 'start':
    case 'stop':
    case 'brief':
    case 'ping':
      return { t: m['t'] };
    default:
      return null;
  }
}
