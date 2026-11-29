import type { LensFrame, Tone } from '@eyeline/conversation-kit';

/**
 * The lens: six containers on the 576 x 288 canvas.
 *   capture  full screen, invisible, receives taps and swipes
 *   frame    a rounded border, drawn only around decisions
 *   status   dim top line: "● LIVE 4m | TG +2" - never blank
 *   title    the one thing that matters now
 *   body     up to three lines of context
 *   hint     dim: what tap / double tap / swipe will do
 * Brightness follows the card's tone: ambient context is dim, a decision is
 * framed and bright.
 */
export interface TextSpec {
  id: number;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  content: string;
  color: number;
  capture?: boolean;
  border?: { width: number; color: number; radius: number };
}

export interface PageSpec {
  texts: TextSpec[];
  menu: { itemID: number; itemName: string }[];
}

export interface PageModel {
  status: string;
  frame: LensFrame | null;
}

/** What the glasses can do; implemented over the Even Hub SDK, faked in tests. */
export interface HubLike {
  create(page: PageSpec): Promise<boolean>;
  rebuild(page: PageSpec): Promise<boolean>;
  upgrade(id: number, name: string, content: string, color?: number): Promise<boolean>;
}

export const IDS = { capture: 1, frame: 2, status: 3, title: 4, body: 5, hint: 6 } as const;

const BRIGHTNESS: Record<Tone, { title: number; body: number; hint: number }> = {
  ambient: { title: 3, body: 2, hint: 1 },
  attention: { title: 4, body: 3, hint: 2 },
  decision: { title: 4, body: 4, hint: 3 },
};

export function pageFor(m: PageModel, menu: PageSpec['menu']): PageSpec {
  const f = m.frame;
  const b = BRIGHTNESS[f?.tone ?? 'ambient'];
  return {
    menu,
    texts: [
      { id: IDS.capture, name: 'capture', x: 0, y: 0, w: 576, h: 288, z: 1, content: ' ', color: 0, capture: true },
      {
        id: IDS.frame,
        name: 'frame',
        x: 2,
        y: 32,
        w: 572,
        h: 254,
        z: 2,
        content: ' ',
        color: 0,
        border: f?.decision ? { width: 2, color: 15, radius: 10 } : { width: 0, color: 0, radius: 0 },
      },
      { id: IDS.status, name: 'status', x: 8, y: 0, w: 560, h: 30, z: 3, content: m.status || 'EYELINE', color: 2 },
      { id: IDS.title, name: 'title', x: 8, y: 38, w: 560, h: 34, z: 4, content: f?.title || ' ', color: b.title },
      { id: IDS.body, name: 'body', x: 8, y: 74, w: 560, h: 112, z: 5, content: f?.body.join('\n') || ' ', color: b.body },
      { id: IDS.hint, name: 'hint', x: 8, y: 240, w: 560, h: 36, z: 6, content: f?.hint || ' ', color: b.hint },
    ],
  };
}

const frameKey = (f: LensFrame | null) => (f ? `${f.id}:${f.rev}:${f.tone}:${f.title}|${f.body.join('|')}|${f.hint}` : '');

export interface Visible {
  cardId?: string;
  rev?: number;
  shownForMs?: number;
}

/**
 * Renders the latest page model with as few BLE writes as possible:
 *  - a card change is ONE rebuild (all containers, brightness, the frame
 *    border and the menu atomically - never a half-updated card);
 *  - a status-only change is one text upgrade;
 *  - while a write is in flight, newer models replace older ones (latest wins).
 */
export class Lens {
  private desired: PageModel = { status: 'EYELINE', frame: null };
  private applied: PageModel | null = null;
  private created = false;
  private flushing: Promise<void> | null = null;
  private force = false;
  private shownAt = new Map<string, number>();
  private visibleFrame: LensFrame | null = null;

  constructor(
    private readonly hub: HubLike | null,
    private readonly menu: PageSpec['menu'],
    private readonly mirror: (m: PageModel) => void,
    private readonly now: () => number = () => performance.now(),
  ) {}

  get native(): boolean {
    return this.hub !== null;
  }

  setStatus(text: string): Promise<void> {
    this.desired = { ...this.desired, status: text };
    return this.kick();
  }

  setFrame(frame: LensFrame | null): Promise<void> {
    this.desired = { ...this.desired, frame };
    return this.kick();
  }

  /** Redraw everything (after the exit dialog or a menu cleared the page). */
  redraw(): Promise<void> {
    this.force = true;
    return this.kick();
  }

  /** The card the wearer is looking at, and for how long it has been on the glasses. */
  visible(): Visible {
    const f = this.visibleFrame;
    if (!f) return {};
    const at = this.shownAt.get(`${f.id}:${f.rev}`);
    return { cardId: f.id, rev: f.rev, shownForMs: at === undefined ? 0 : Math.round(this.now() - at) };
  }

  private kick(): Promise<void> {
    this.mirror(this.desired);
    if (!this.hub) {
      this.markShown(this.desired.frame);
      return Promise.resolve();
    }
    this.flushing ??= this.flush().finally(() => (this.flushing = null));
    return this.flushing;
  }

  private markShown(f: LensFrame | null): void {
    this.visibleFrame = f;
    if (f && !this.shownAt.has(`${f.id}:${f.rev}`)) this.shownAt.set(`${f.id}:${f.rev}`, this.now());
    if (this.shownAt.size > 50) this.shownAt.delete(this.shownAt.keys().next().value!);
  }

  /**
   * Write the desired page to the glasses. Only a write the glasses accepted
   * counts: a failed one leaves `applied` (and the visible card) as they were,
   * so it is written again, and a tap meanwhile names the card the wearer can
   * really see - the server refuses it as stale instead of confirming a card
   * that never reached the lens.
   */
  private async flush(): Promise<void> {
    const hub = this.hub!;
    let failures = 0;
    for (let guard = 0; guard < 20; guard++) {
      const want = this.desired;
      const had = this.applied;
      const frameChanged = !had || frameKey(had.frame) !== frameKey(want.frame);
      if (!this.force && had && !frameChanged && had.status === want.status) return;
      const page = pageFor(want, this.menu);
      let ok: boolean;
      if (!this.created) {
        ok = await hub.create(page);
        this.created = ok;
      } else if (this.force || frameChanged) {
        ok = await hub.rebuild(page);
      } else {
        ok = await hub.upgrade(IDS.status, 'status', want.status || 'EYELINE');
      }
      if (ok) {
        this.force = false;
        this.applied = want;
        this.markShown(want.frame);
        failures = 0;
        continue;
      }
      if (!this.created) return; // page creation failed; the phone preview still works
      if (++failures >= 3) {
        // Give up for now; try again shortly (and on the next change).
        this.retry ??= setTimeout(() => {
          this.retry = null;
          void this.kick();
        }, 2000);
        return;
      }
      await new Promise((r) => setTimeout(r, 200 * failures));
    }
  }

  private retry: ReturnType<typeof setTimeout> | null = null;
}
