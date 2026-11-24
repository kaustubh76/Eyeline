import { waitForEvenAppBridge, type EvenAppBridge } from '@evenrealities/even_hub_sdk';
import { BrowserMic } from './browser-mic.js';
import { mapEvent, roleByte, type Gesture, type InputSource, type RawEvent } from './input.js';
import { createLens, type Lens } from './lens.js';

type FromServer =
  | { t: 'paired' }
  | { t: 'card'; id: string; kind: string; text: string }
  | { t: 'clear' }
  | { t: 'state'; session: 'idle' | 'live' | 'wrapping'; stt: string; note?: string }
  | { t: 'transcript'; speaker: 'self' | 'other' | 'unknown'; text: string; final: boolean };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const ui = {
  server: $<HTMLInputElement>('server'),
  code: $<HTMLInputElement>('code'),
  connect: $<HTMLButtonElement>('connect'),
  toggle: $<HTMLButtonElement>('toggle'),
  brief: $<HTMLButtonElement>('brief'),
  demo: $<HTMLButtonElement>('demo'),
  link: $('link'),
  session: $('session'),
  mode: $('mode'),
  note: $('note'),
  transcript: $<HTMLUListElement>('transcript'),
  lensStatus: $('lens-status'),
  lensCard: $('lens-card'),
};

/* ------------------------------ settings ------------------------------ */

const store = {
  get(k: string): string {
    try {
      return localStorage.getItem(`eyeline.${k}`) ?? '';
    } catch {
      return '';
    }
  },
  set(k: string, v: string) {
    try {
      localStorage.setItem(`eyeline.${k}`, v);
    } catch {
      /* storage may be unavailable in some WebViews */
    }
  },
};

const defaultServer = () => {
  const host = location.hostname || 'localhost';
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${host}:8787/ws`;
};
ui.server.value = store.get('server') || defaultServer();
ui.code.value = store.get('code');

/* ------------------------------ bridge + lens ------------------------------ */

async function getBridge(): Promise<EvenAppBridge | null> {
  const timeout = new Promise<null>((r) => setTimeout(() => r(null), 1500));
  try {
    return await Promise.race([waitForEvenAppBridge(), timeout]);
  } catch {
    return null;
  }
}

let bridge: EvenAppBridge | null = null;
let lens: Lens;

/* ------------------------------ server link ------------------------------ */

let ws: WebSocket | null = null;
let paired = false;
let retry = 0;
let wantConnected = false;
let sessionState: 'idle' | 'live' | 'wrapping' = 'idle';
let sessionStart = 0;
let statusTimer: ReturnType<typeof setInterval> | null = null;
const browserMic = new BrowserMic((pcm) => sendAudio(pcm, 'unknown'));

function setPill(el: HTMLElement, text: string, on: boolean) {
  el.textContent = text;
  el.classList.toggle('on', on);
}

function sendJson(m: unknown) {
  if (ws && ws.readyState === WebSocket.OPEN && paired) ws.send(JSON.stringify(m));
}

function sendAudio(pcm: Uint8Array, role: string | undefined) {
  if (!ws || ws.readyState !== WebSocket.OPEN || !paired || sessionState !== 'live') return;
  const frame = new Uint8Array(pcm.byteLength + 1);
  frame[0] = roleByte(role);
  frame.set(pcm, 1);
  ws.send(frame);
}

function connect() {
  wantConnected = true;
  const url = ui.server.value.trim();
  const code = ui.code.value.trim();
  store.set('server', url);
  store.set('code', code);
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  setPill(ui.link, 'connecting', false);
  const sock = new WebSocket(url);
  sock.binaryType = 'arraybuffer';
  ws = sock;
  sock.onopen = () => {
    retry = 0;
    sock.send(JSON.stringify({ t: 'hello', code }));
  };
  sock.onmessage = (ev) => {
    if (typeof ev.data !== 'string') return;
    onServer(JSON.parse(ev.data) as FromServer);
  };
  sock.onclose = (ev) => {
    paired = false;
    setPill(ui.link, ev.code === 4003 ? 'wrong code' : 'offline', false);
    setButtons();
    void setSession('idle');
    if (wantConnected && ev.code !== 4003) {
      retry = Math.min(retry + 1, 6);
      setTimeout(connect, 500 * 2 ** retry);
    }
  };
}

function setButtons() {
  ui.toggle.disabled = !paired;
  ui.brief.disabled = !paired;
  ui.demo.disabled = !paired || sessionState !== 'idle';
  ui.toggle.textContent = sessionState === 'live' ? 'End conversation' : 'Start conversation';
}

function clock(): string {
  const s = Math.floor((Date.now() - sessionStart) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

async function setSession(state: 'idle' | 'live' | 'wrapping') {
  const was = sessionState;
  sessionState = state;
  setPill(ui.session, state, state === 'live');
  setButtons();
  if (state === 'live' && was !== 'live') {
    sessionStart = Date.now();
    const ok = lens.native ? await lens.mic(true) : await browserMic.start();
    if (!ok) ui.note.textContent = 'Microphone unavailable: cues will only come from the demo.';
    statusTimer = setInterval(() => void lens.status(`EYELINE  LIVE  ${clock()}`), 1000);
    void lens.status(`EYELINE  LIVE  ${clock()}`);
  }
  if (state !== 'live' && was === 'live') {
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = null;
    if (lens.native) await lens.mic(false);
    else browserMic.stop();
  }
  if (state === 'idle') void lens.status(paired ? 'EYELINE  ready' : 'EYELINE');
  if (state === 'wrapping') void lens.status('EYELINE  wrapping up');
}

function addTranscript(speaker: string, text: string) {
  const li = document.createElement('li');
  const b = document.createElement('b');
  b.textContent = speaker === 'self' ? 'You' : speaker === 'other' ? 'Them' : '...';
  li.append(b, document.createTextNode(text));
  ui.transcript.prepend(li);
  while (ui.transcript.children.length > 8) ui.transcript.lastElementChild?.remove();
}

function onServer(m: FromServer) {
  switch (m.t) {
    case 'paired':
      paired = true;
      setPill(ui.link, 'paired', true);
      setButtons();
      void lens.status('EYELINE  ready');
      break;
    case 'card':
      void lens.card(m.text);
      break;
    case 'clear':
      void lens.card(' ');
      break;
    case 'state':
      ui.note.textContent = m.note ?? '';
      ui.mode.textContent = `${lens.native ? 'G2' : 'browser'} | stt: ${m.stt}`;
      void setSession(m.session);
      break;
    case 'transcript':
      if (m.final) addTranscript(m.speaker, m.text);
      break;
  }
}

/* ------------------------------ input ------------------------------ */

let lastGesture = { g: '', at: 0 };
function gesture(g: Gesture, source: InputSource) {
  const now = Date.now();
  if (lastGesture.g === `${g}:${source}` && now - lastGesture.at < 150) return; // host may echo text+sys events
  lastGesture = { g: `${g}:${source}`, at: now };
  sendJson({ t: 'input', gesture: g, source });
}

window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement) return;
  const map: Record<string, [Gesture, InputSource]> = {
    Enter: ['click', 'ring'],
    d: ['double_click', 'ring'],
    ArrowUp: ['up', 'ring'],
    ArrowDown: ['down', 'ring'],
    h: ['long_press', 'ring'],
    t: ['double_click', 'right'],
  };
  const hit = map[e.key];
  if (hit) {
    e.preventDefault();
    gesture(hit[0], hit[1]);
  }
});

ui.connect.onclick = () => connect();
ui.toggle.onclick = () => sendJson({ t: sessionState === 'live' ? 'stop' : 'start' });
ui.brief.onclick = () => sendJson({ t: 'brief' });
ui.demo.onclick = () => sendJson({ t: 'demo' });

async function boot() {
  bridge = await getBridge();
  lens = await createLens(bridge, (status, card) => {
    ui.lensStatus.textContent = status;
    ui.lensCard.textContent = card;
  });
  ui.mode.textContent = lens.native ? 'G2 connected' : 'browser preview';
  bridge?.onEvenHubEvent((event) => {
    const audio = event.audioEvent as { audioPcm?: Uint8Array; speakerRole?: string } | undefined;
    if (audio?.audioPcm) {
      sendAudio(audio.audioPcm, audio.speakerRole);
      return;
    }
    const mapped = mapEvent(event as unknown as RawEvent);
    if (!mapped) return;
    if (mapped.kind === 'gesture') gesture(mapped.gesture, mapped.source);
  });
  if (ui.code.value) connect();
}

void boot();
