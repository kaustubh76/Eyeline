import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomInt } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Gesture, SpeakerRole } from '@eyeline/conversation-kit';
import { config } from './config.js';
import { loadDemo, runDemo } from './demo.js';
import { FactChecker, loadUnlocks } from './facts.js';
import { buildServices } from './services.js';
import { Wearer, type InputSource, type ToGlasses } from './session.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dataDir = join(root, 'data');
const log = (m: string) => console.log(`[eyeline] ${m}`);

const services = buildServices(config, dataDir, log);
const pairCode = config.pairCode ?? String(randomInt(100_000, 1_000_000));

const ROLE: Record<number, SpeakerRole> = { 0: 'unknown', 1: 'self', 2: 'other' };
const GESTURES = new Set<Gesture>(['click', 'double_click', 'up', 'down', 'long_press']);
const SOURCES = new Set<InputSource>(['ring', 'right', 'left', 'unknown']);

function cors(res: ServerResponse) {
  res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Pair-Code');
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, exchange: services.exchange.venue, stt: services.sttName }));
    return;
  }
  res.writeHead(404).end();
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

wss.on('connection', (ws: WebSocket) => {
  let wearer: Wearer | null = null;
  let demoRunning = false;
  const send = (m: ToGlasses) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
  };
  const authTimer = setTimeout(() => wearer || ws.close(4001, 'pair first'), 10_000);

  ws.on('message', async (data, isBinary) => {
    try {
      if (isBinary) {
        if (!wearer) return;
        const buf = data as Buffer;
        if (buf.length < 3) return;
        const role = ROLE[buf[0] ?? 0] ?? 'unknown';
        wearer.pushAudio(new Uint8Array(buf.buffer, buf.byteOffset + 1, buf.length - 1), role);
        return;
      }
      const msg = JSON.parse(String(data)) as { t: string; code?: string; gesture?: Gesture; source?: InputSource; speed?: number };
      if (!wearer) {
        if (msg.t === 'hello' && msg.code === pairCode) {
          clearTimeout(authTimer);
          wearer = new Wearer(services, send, log);
          ws.send(JSON.stringify({ t: 'paired' }));
          await wearer.hello();
        } else {
          ws.close(4003, 'bad pairing code');
        }
        return;
      }
      switch (msg.t) {
        case 'input':
          if (msg.gesture && GESTURES.has(msg.gesture)) {
            await wearer.input(msg.gesture, msg.source && SOURCES.has(msg.source) ? msg.source : 'unknown');
          }
          break;
        case 'start':
          await wearer.start();
          break;
        case 'stop':
          await wearer.stop();
          break;
        case 'brief':
          await wearer.showBrief();
          break;
        case 'demo': {
          if (demoRunning || wearer.live) break;
          demoRunning = true;
          const demoServices = { ...services, facts: new FactChecker(services.exchange, loadUnlocks(join(dataDir, 'unlocks.demo.json'))) };
          const demoWearer = new Wearer(demoServices, send, log);
          await runDemo(demoWearer, loadDemo(join(dataDir, 'demo-script.json')), { realtime: true, speed: Math.min(10, Math.max(1, Number(msg.speed) || 1)) }).finally(() => {
            demoRunning = false;
          });
          break;
        }
      }
    } catch (e) {
      log(`message error: ${(e as Error).message}`);
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    wearer?.dispose();
  });
});

server.listen(config.port, () => {
  log(`listening on :${config.port}  (ws path /ws)`);
  log(`pairing code: ${pairCode}`);
});
