import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { ROLE_OF_BYTE, type ToGlasses } from '@eyeline/conversation-kit';
import { config } from './config.js';
import { loadDemo, runDemo } from './demo.js';
import { describeAnchoring } from './anchor-service.js';
import { registerDeskBot } from './desk/telegram.js';
import { registerJournalBot } from './journal-bot.js';
import { escapeHtml } from './integrations/telegram-bot.js';
import { MENU, registerMeetingBot } from './meeting-bot.js';
import { Pairing } from './pairing.js';
import { Registry } from './registry.js';
import { buildServices, preloadCoinbaseSdk } from './services.js';
import { parseClient } from './validate.js';
import type { Wearer } from './wearer.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const log = (m: string) => console.log(`[eyeline] ${m}`);

// First, while nothing is in flight: the Coinbase SDK blocks the event loop for seconds while it loads.
await preloadCoinbaseSdk(config, log);
const services = await buildServices(config, root, log);
const pairing = new Pairing(services.store, config.pairCode);
const registry = new Registry(services);
const demoScript = () => loadDemo(join(services.dataDir, 'demo-script.json'));
const demoRunning = new WeakSet<Wearer>();

async function startDemo(w: Wearer, o: { speed?: number; autotap?: boolean } = {}): Promise<void> {
  if (w.live) return w.toast('end the conversation first');
  if (demoRunning.has(w)) return;
  demoRunning.add(w);
  try {
    const speed = Math.min(10, Math.max(1, o.speed ?? 1));
    await runDemo(w, demoScript(), services.market, {
      // Fast replays run on the script's clock so the calm timers scale with it.
      realtime: speed < 4 || !o.autotap,
      speed,
      autotap: o.autotap ?? false,
      liveExchange: process.env['DEMO_EXCHANGE'] === 'live',
      counterpartTelegram: process.env['DEMO_COUNTERPART_TELEGRAM'],
    });
  } catch (e) {
    log(`demo: ${(e as Error).message}`);
  } finally {
    demoRunning.delete(w);
  }
}

/* ------------------------------ Desk ------------------------------ */

if (services.desk) {
  const desk = services.desk;
  // Guard, flip and unhedged alerts reach every open lens (and Telegram, registered below).
  desk.on((e) => {
    for (const w of registry.all()) w.deskAlert(e);
  });
  void desk.start().then(
    (owner) => log(`desk: ${owner ? 'running' : 'read-only (another process owns it)'} | legs: ${desk.realLegs().join(', ') || 'paper twins'} | ${desk.openPairs().length} open pair(s)`),
    (e) => log(`desk: ${(e as Error).message}`),
  );
}

/* ------------------------------ Journal on Base ------------------------------ */

// The Coinbase wallet pins the decision journal (or follows the process that does, e.g. journal:anchor --watch).
void services.anchors.start().then(
  (st) => log(`journal: ${describeAnchoring(st)}`),
  (e) => log(`journal: ${(e as Error).message}`),
);

/* ------------------------------ Telegram ------------------------------ */

services.tgUser?.onMessage((m) => {
  for (const w of registry.all()) void w.onTelegram(m);
});

if (services.bot) {
  const bot = services.bot;
  // /book /last /recap /brief /note /notes and the recap's Follow-ups done / Skip 24h buttons.
  registerMeetingBot(bot, {
    exchange: () => services.exchange,
    notes: services.notes,
    recaps: services.recaps,
    store: services.store,
    nudges: services.nudges,
    brief: () => ({ agenda: services.agenda, notes: services.notes, positions: services.exchange, recaps: () => services.recaps, telegram: services.tgUser }),
    canSendFollowup: (r) => Boolean(services.tgUser?.ready && r.counterpart?.telegram),
  });
  bot.onCommand('mute', async (args) => {
    const minutes = Math.min(240, Math.max(1, Number(args) || 30));
    for (const w of registry.all()) {
      w.engine.mute(minutes * 60_000);
      w.toast(`cues muted ${minutes} min`);
    }
    return `Cues muted for ${minutes} min.`;
  });
  bot.onCommand('forget', async (args) => {
    const what = (args ?? '').trim().toLowerCase();
    const done: string[] = [];
    if (what === '' || what === 'recaps' || what === 'all') {
      services.store.remove('recaps');
      services.recaps.length = 0;
      done.push('every stored recap');
    }
    if (what === 'voice' || what === 'all') {
      const n = services.voice.prints.removeAll();
      done.push(n ? `your voiceprint (${n} device${n === 1 ? '' : 's'})` : 'no voiceprint was stored');
    }
    if (!done.length) return 'Use /forget (recaps), /forget voice (your voiceprint) or /forget all.';
    return `Deleted ${done.join(' and ')} on this server.`;
  });
  bot.onCallback('fu', async (data, messageId) => {
    const recapId = data.slice(3);
    const w = registry.primary();
    if (!w) return 'Open EYELINE on the glasses first';
    const result = await w.sendFollowup(recapId);
    if (messageId && result.startsWith('Sent')) {
      const r = services.recaps.find((x) => x.id === recapId);
      if (r) await bot.edit(messageId, `<b>${escapeHtml(r.title)}</b>\n\nFollow-up sent to ${escapeHtml(r.counterpart?.name ?? 'them')}:\n<i>${escapeHtml(r.followupMessage)}</i>`);
    }
    return result;
  });
  if (services.desk) registerDeskBot(bot, services.desk, services.journal, services.store, { pilotStars: config.pilot.stars, log });
  registerJournalBot(bot, services.journal, services.anchors, { log });
  // The command menu (and the /start and /help text): only commands that now have a handler.
  void bot.setMenu(MENU);
  // Poll only now that every handler exists: an early /book or button tap is never "unknown".
  bot.start();
  void bot.webhookUrl().then((url) => url && log(`telegram bot: a webhook is set (${new URL(url).host}), so polling gets no updates - remove it with deleteWebhook or use another bot`), () => undefined);
}

/* ------------------------------ HTTP + WebSocket ------------------------------ */

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return void res.writeHead(204).end();
  if ((req.url ?? '').split('?')[0] === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        exchange: services.exchange.venue,
        stt: services.sttName(),
        market: services.market.health(),
        telegram: { bot: services.bot?.linked ?? false, account: services.tgUser?.ready ?? false },
        voice: services.voice.status(),
      }),
    );
    return;
  }
  res.writeHead(404).end();
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
  const ip = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ?? req.socket.remoteAddress ?? '?';
  const token = {};
  let wearer: Wearer | null = null;
  let deviceId = '';
  let alive = true;
  const send = (m: ToGlasses) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
  };
  const authTimer = setTimeout(() => wearer || ws.close(4001, 'pair first'), 10_000);
  const heartbeat = setInterval(() => {
    if (!alive) return void ws.terminate();
    alive = false;
    ws.ping();
  }, 20_000);
  ws.on('pong', () => (alive = true));

  ws.on('message', (data, isBinary) => {
    alive = true;
    if (isBinary) {
      const buf = data as Buffer;
      // [role byte][PCM s16le]: only whole 16-bit samples reach speech-to-text.
      const samples = (buf.length - 1) & ~1;
      if (wearer && samples >= 2) wearer.pushAudio(new Uint8Array(buf.buffer, buf.byteOffset + 1, samples), ROLE_OF_BYTE[buf[0] ?? 0] ?? 'unknown');
      return;
    }
    const msg = parseClient(String(data));
    if (!msg) return;
    if (!wearer) {
      if (msg.t !== 'hello') return;
      const r = pairing.pair(ip, msg.deviceId, { code: msg.code, token: msg.token });
      if (!r.ok) {
        log(`pairing refused for ${ip}: ${r.reason}`);
        ws.close(r.reason === 'locked' ? 4029 : 4003, r.reason);
        return;
      }
      clearTimeout(authTimer);
      deviceId = r.deviceId;
      send({ t: 'paired', token: r.token, deviceId, serverVersion: '0.2.0' });
      wearer = registry.attach(deviceId, token, send, { fresh: msg.fresh });
      wearer.runDemoHook = () => startDemo(wearer!);
      log(`paired ${deviceId.slice(0, 6)} from ${ip} (${msg.app?.host ?? 'browser'})`);
      return;
    }
    const w = wearer;
    const run = (p: Promise<unknown> | void) => void Promise.resolve(p).catch((e) => log(`${msg.t}: ${(e as Error).message}`));
    switch (msg.t) {
      case 'input':
        return run(w.input(msg.gesture, { cardId: msg.cardId, rev: msg.rev, shownForMs: msg.shownForMs }));
      case 'menu':
        return run(w.menu(msg.item));
      case 'lifecycle':
        return w.lifecycle(msg.event);
      case 'start':
        return run(w.start());
      case 'stop':
        return run(w.stop());
      case 'brief':
        return run(w.showBrief());
      case 'view':
        return run(w.showView(msg.name));
      case 'demo':
        return run(startDemo(w, { speed: msg.speed, autotap: msg.autotap }));
      default:
        return;
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    clearInterval(heartbeat);
    if (wearer) registry.detach(deviceId, token);
  });
});

function lanIp(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal) return i.address;
  }
  return 'localhost';
}

server.listen(config.port, () => {
  const ip = lanIp();
  log(`listening on :${config.port} (ws path /ws)`);
  log(`pairing code: ${pairing.code}`);
  log(`glasses dev URL: http://${ip}:5173/?server=${encodeURIComponent(`ws://${ip}:${config.port}/ws`)}&code=${pairing.code}`);
  if (config.publicUrl) log(`public: ${config.publicUrl} -> wss://${new URL(config.publicUrl).host}/ws`);
  void services.ready.then(() => log(`ready | exchange: ${services.exchange.venue} | speech: ${services.sttName()} | voice: ${services.voice.enabled ? `${services.voice.prints.count()} voiceprint(s)` : 'off'} | telegram bot: ${services.bot ? (services.bot.linked ? 'linked' : 'send /start') : 'off'} | account: ${services.tgUser?.ready ? 'on' : 'off'}`));
  // With a voiceprint on file, load the speaker model now so the first conversation doesn't wait for it.
  if (services.voice.enabled && services.voice.prints.count() > 0) void services.voice.load();
});

const shutdown = async () => {
  log('shutting down: wrapping up live conversations');
  await Promise.all(registry.all().map((w) => (w.live ? w.stop('server stopped').catch(() => null) : null)));
  services.bot?.stop();
  services.desk?.stop();
  await services.anchors.stop().catch(() => undefined); // a send in flight is recorded first
  await services.tgUser?.stop();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
