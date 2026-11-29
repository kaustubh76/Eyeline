import { MENU_ITEMS, type FromGlasses, type MicMode, type ToGlasses } from '@eyeline/conversation-kit/protocol';
import { CallQueue, getBridge, storageFor } from './bridge.js';
import { BrowserMic } from './browser-mic.js';
import { sdkHub } from './hub.js';
import { Deduper, mapEvent, roleByte, type Gesture, type RawEvent } from './input.js';
import { Lens, type PageModel } from './lens.js';
import { Link, type LinkState } from './link.js';

const params = new URLSearchParams(location.search);
const DEBUG = params.has('debug');
const dbg = (...a: unknown[]) => DEBUG && console.log('[eyeline]', ...a);

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const ui = {
  server: $<HTMLInputElement>('server'),
  code: $<HTMLInputElement>('code'),
  connect: $<HTMLButtonElement>('connect'),
  toggle: $<HTMLButtonElement>('toggle'),
  brief: $<HTMLButtonElement>('brief'),
  book: $<HTMLButtonElement>('book'),
  inbox: $<HTMLButtonElement>('inbox'),
  demo: $<HTMLButtonElement>('demo'),
  voice: $<HTMLButtonElement>('voice'),
  keys: $('keys'),
  link: $('link'),
  session: $('session'),
  mode: $('mode'),
  venue: $('venue'),
  note: $('note'),
  transcript: $<HTMLUListElement>('transcript'),
  status: $('lens-status'),
  card: $('lens-card'),
  title: $('lens-title'),
  body: $('lens-body'),
  hint: $('lens-hint'),
  setup: $<HTMLDetailsElement>('setup'),
};

const pill = (el: HTMLElement, text: string, on: boolean) => {
  el.textContent = text;
  el.classList.toggle('on', on);
};

/** The phone screen mirrors the lens exactly. */
function mirror(m: PageModel): void {
  ui.status.textContent = m.status;
  const f = m.frame;
  ui.title.textContent = f?.title ?? '';
  ui.body.textContent = f?.body.join('\n') ?? '';
  ui.hint.textContent = f?.hint ?? '';
  ui.card.className = `card t-${f?.tone ?? 'ambient'}${f?.decision ? ' decision' : ''}`;
  dbg('lens', JSON.stringify({ status: m.status, title: f?.title ?? null, body: f?.body ?? [], hint: f?.hint ?? '', tone: f?.tone ?? null }));
}

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
/** Packaged builds bake in their server (npm run pack); dev builds use the page's host. */
const BUILT_SERVER = (import.meta.env['VITE_EYELINE_SERVER'] as string | undefined) ?? '';
const defaultServer = () => BUILT_SERVER || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname || 'localhost'}:8797/ws`;

async function boot(): Promise<void> {
  const bridge = await getBridge();
  const queue = new CallQueue();
  const hub = bridge ? sdkHub(bridge, queue) : null;
  const store = storageFor(bridge, queue);
  const lens = new Lens(hub, MENU_ITEMS.map((m) => ({ itemID: m.itemID, itemName: m.label })), mirror);
  void lens.setStatus('EYELINE | connecting');
  pill(ui.mode, hub ? 'G2' : 'browser preview', Boolean(hub));

  const deviceId = (await store.get('device')) || randomId();
  void store.set('device', deviceId);
  ui.server.value = params.get('server') || (await store.get('server')) || defaultServer();
  ui.code.value = params.get('code') || (await store.get('code'));
  let token = (await store.get('token')) || undefined;

  /* ------------------------------ microphone ------------------------------ */
  let mic: MicMode = 'off';
  let micOn = false;
  let paired = false;
  const browserMic = new BrowserMic((pcm) => sendAudio(pcm, 'unknown'));
  function sendAudio(pcm: Uint8Array, role: string | undefined): void {
    if (!micOn || !paired) return;
    const frame = new Uint8Array(pcm.byteLength + 1);
    frame[0] = roleByte(role);
    frame.set(pcm, 1);
    link.sendBinary(frame);
  }
  async function setMic(mode: MicMode): Promise<void> {
    const want = mode !== 'off';
    // Same mode and the mic already as wanted: nothing to do. A mic that failed to
    // start is not "on", so the next state message tries it again.
    if (mode === mic && want === micOn) return;
    mic = mode;
    if (want === micOn) return;
    micOn = want;
    const ok = want ? (hub ? await hub.mic(true) : await browserMic.start()) : (hub ? await hub.mic(false) : (browserMic.stop(), true));
    if (want && !ok) {
      micOn = false;
      ui.note.textContent = 'Microphone unavailable - allow microphone access, or use the café demo.';
    }
  }

  /* ------------------------------ server link ------------------------------ */
  let session: 'idle' | 'live' | 'wrapping' = 'idle';
  const setButtons = () => {
    for (const b of [ui.toggle, ui.brief, ui.book, ui.inbox]) b.disabled = !paired;
    ui.voice.disabled = !paired || session !== 'idle';
    ui.demo.disabled = !paired || session !== 'idle';
    ui.toggle.textContent = session === 'live' ? 'End conversation' : 'Start conversation';
  };
  const addTranscript = (speaker: string, text: string, final: boolean, label?: string) => {
    const last = ui.transcript.firstElementChild as HTMLLIElement | null;
    const li = last?.classList.contains('interim') ? last : document.createElement('li');
    li.className = final ? '' : 'interim';
    li.replaceChildren(Object.assign(document.createElement('b'), { textContent: label ?? (speaker === 'self' ? 'You' : speaker === 'other' ? 'Them' : '•') }), document.createTextNode(text));
    if (li !== last) ui.transcript.prepend(li);
    while (ui.transcript.children.length > 12) ui.transcript.lastElementChild?.remove();
  };
  function onServer(m: ToGlasses): void {
    switch (m.t) {
      case 'paired':
        ui.setup.open = false;
        break;
      case 'frame':
        void lens.setFrame(m.frame);
        break;
      case 'status':
        void lens.setStatus(m.text);
        break;
      case 'state':
        session = m.session;
        pill(ui.session, m.session, m.session === 'live');
        pill(ui.venue, `${m.exchange} | ${m.stt}`, false);
        ui.note.textContent = m.note ?? '';
        void setMic(m.mic);
        setButtons();
        break;
      case 'transcript':
        addTranscript(m.speaker, m.text, m.final, m.label);
        break;
      case 'error':
        ui.note.textContent = m.text;
        break;
    }
  }
  const link = new Link({
    message: onServer,
    state: (s: LinkState) => {
      paired = s === 'paired';
      pill(ui.link, s, paired);
      setButtons();
      if (!paired) void setMic('off');
      if (s === 'wrong code' || s === 'locked out') ui.setup.open = true;
      if (s !== 'paired') void lens.setStatus(s === 'connecting' ? 'EYELINE | connecting' : `EYELINE | ${s} - open the phone screen`);
    },
    token: (t) => {
      token = t;
      void store.set('token', t ?? '');
    },
  });
  const connect = () => {
    void store.set('server', ui.server.value.trim());
    void store.set('code', ui.code.value.trim());
    link.connect({ url: ui.server.value.trim(), deviceId, token, code: ui.code.value.trim() || undefined, host: hub ? 'g2' : 'browser' });
  };
  const send = (m: FromGlasses) => link.send(m);

  /* ------------------------------ input ------------------------------ */
  const dedupe = new Deduper();
  let exitPrompt = false;
  async function gesture(g: Gesture, source: 'ring' | 'right' | 'left' | 'unknown'): Promise<void> {
    const seen = lens.visible();
    if (g === 'double_click' && !seen.cardId) {
      // Root of the app: the system exit dialog (required by Even Hub review).
      exitPrompt = true;
      send({ t: 'lifecycle', event: 'exit_prompt' });
      if (hub) await hub.exitDialog();
      else if (session === 'live' && confirm('End the conversation and send the recap?')) send({ t: 'stop' });
      return;
    }
    if (!paired) {
      void lens.setStatus('EYELINE | not connected - open the phone screen');
      return;
    }
    send({ t: 'input', gesture: g, source, ...seen });
  }

  bridge?.onEvenHubEvent((event) => {
    const audio = event.audioEvent as { audioPcm?: Uint8Array; speakerRole?: string } | undefined;
    if (audio?.audioPcm) return sendAudio(audio.audioPcm, audio.speakerRole);
    dbg('event', JSON.stringify(event));
    const m = mapEvent(event as unknown as RawEvent);
    if (!m || !dedupe.accept(m)) return;
    if (m.kind === 'gesture') return void gesture(m.gesture, m.source);
    if (m.kind === 'menu') {
      const item = MENU_ITEMS.find((x) => x.itemID === m.itemID);
      if (item) send({ t: 'menu', item: item.id });
      return;
    }
    if (m.event === 'foreground_enter') {
      if (!exitPrompt) send({ t: 'lifecycle', event: 'menu_open' });
    } else if (m.event === 'foreground_exit') {
      if (exitPrompt) exitPrompt = false;
      else send({ t: 'lifecycle', event: 'menu_close' });
      void lens.redraw();
    } else if (m.event === 'exit') {
      send({ t: 'lifecycle', event: 'exit' });
      void setMic('off');
    }
  });

  /* ------------------------------ phone controls ------------------------------ */
  ui.connect.onclick = connect;
  ui.toggle.onclick = () => send({ t: session === 'live' ? 'stop' : 'start' });
  ui.brief.onclick = () => send({ t: 'brief' });
  ui.book.onclick = () => send({ t: 'view', name: 'book' });
  ui.inbox.onclick = () => send({ t: 'view', name: 'inbox' });
  ui.demo.onclick = () => send({ t: 'demo', speed: Number(params.get('speed')) || 1, autotap: params.has('autotap') });
  ui.voice.onclick = () => send({ t: 'menu', item: 'voice' });
  ui.keys.querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
    const g = b.dataset['g'] as Gesture;
    if (g === 'long_press') {
      b.onpointerdown = () => void gesture('long_press', 'unknown');
      b.onpointerup = () => void gesture('long_press_release', 'unknown');
    } else b.onclick = () => void gesture(g, 'unknown');
  });
  // Browser keys (IN-09): Enter tap, D double, ↑/↓ swipe, H hold, T start/end the conversation; any case.
  const keyMap: Record<string, Gesture> = { enter: 'click', d: 'double_click', arrowup: 'up', arrowdown: 'down' };
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.repeat) return;
    const key = e.key.toLowerCase();
    if (key === 'h') return void gesture('long_press', 'unknown');
    if (key === 't') {
      e.preventDefault();
      if (!ui.toggle.disabled) ui.toggle.click();
      return;
    }
    const g = keyMap[key];
    if (g) {
      e.preventDefault();
      void gesture(g, 'unknown');
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.key.toLowerCase() === 'h' && !(e.target instanceof HTMLInputElement)) void gesture('long_press_release', 'unknown');
  });

  setButtons();
  if (ui.server.value && (token || ui.code.value)) connect();
  else {
    ui.setup.open = true;
    void lens.setStatus('EYELINE | pair on the phone screen');
  }
  if (params.has('demo')) {
    const wait = setInterval(() => {
      if (!paired) return;
      clearInterval(wait);
      send({ t: 'demo', speed: Number(params.get('speed')) || 1, autotap: params.has('autotap') });
    }, 300);
  }
}

void boot();
