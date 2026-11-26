import { join } from 'node:path';
import WebSocket from 'ws';
import { ASSETS, ChunkedStt, DeepgramStt, FallbackStt, sttKeyterms, type SpeakerEmbedder, type SttEngine, type Transcriber, type WsCtor } from '@eyeline/conversation-kit';
import type { Config } from './config.js';
import { loadRecaps, Nudges } from './delivery.js';
import { BinanceFutures, TESTNET_CANDIDATES } from './exchange/binance.js';
import { BybitTestnet } from './exchange/bybit.js';
import { DemoExchange } from './exchange/demo.js';
import { HyperliquidTestnet } from './exchange/hyperliquid.js';
import type { Exchange } from './exchange/types.js';
import { FactChecker, loadUnlocks } from './facts.js';
import { AgendaChain, LocalAgenda, type AgendaSource } from './integrations/agenda.js';
import { GoogleWorkspace } from './integrations/google.js';
import { Notion, NotesSource } from './integrations/notion.js';
import { TelegramBot } from './integrations/telegram-bot.js';
import { Inbox } from './integrations/telegram-inbox.js';
import { TelegramUser } from './integrations/telegram-user.js';
import { localSpeakerModel, voiceModelStatus } from './integrations/voice-model.js';
import { localWhisper } from './integrations/whisper.js';
import { MarketChain } from './market/chain.js';
import { buildSources, SnapshotSource, TestnetSource } from './market/sources.js';
import type { Recap } from './recap.js';
import { Store } from './store.js';
import { VoicePrints } from './voice-store.js';

export interface Services {
  config: Config;
  dataDir: string;
  store: Store;
  market: MarketChain;
  exchange: Exchange;
  /** The labelled demo book, for the café demo (or when no keys are set). */
  demoExchange: Exchange;
  facts: FactChecker;
  demoFacts: FactChecker;
  notes: NotesSource;
  agenda: AgendaSource;
  google: GoogleWorkspace | null;
  notion: Notion | null;
  bot: TelegramBot | null;
  tgUser: TelegramUser | null;
  inbox: Inbox;
  nudges: Nudges;
  recaps: Recap[];
  makeStt: (extraTerms?: string[]) => Promise<SttEngine | null>;
  sttName: () => string;
  /** Voice separation: the local speaker model (loaded on first use) and the stored voiceprints. */
  voice: VoiceService;
  log: (m: string) => void;
  /** Resolves when background setup (exchange detect, Whisper load, Telegram login) settled. */
  ready: Promise<void>;
}

export interface VoiceService {
  enabled: boolean;
  /** `<model>@<dtype>`: a voiceprint made by another model is ignored. */
  modelId: string;
  prints: VoicePrints;
  /** The speaker model, loaded once on first use; null when off or unavailable. */
  load(): Promise<SpeakerEmbedder | null>;
  /** One line for /health and the doctor. */
  status(): string;
}

const COIN_WORDS = ASSETS.flatMap((a) => [...a.aliases, ...(a.ambiguous ?? [])]).filter((w) => w.length > 3);

export async function buildServices(config: Config, rootDir: string, log: (m: string) => void = console.log): Promise<Services> {
  const dataDir = join(rootDir, 'data');
  const store = new Store(config.dataDir ?? join(rootDir, '.data'));
  // Models are big and the same for every data dir (tests and e2e runs use temporary ones).
  const modelsDir = config.modelsDir ?? join(rootDir, '.data', 'models');

  /* market data: real venues first, synthetic fallbacks clearly marked */
  const sources = config.market.offline ? [] : buildSources(config.market.sources, { timeoutMs: config.market.timeoutMs });
  const fallbacks = config.market.offline ? [new SnapshotSource()] : [new TestnetSource({ base: TESTNET_CANDIDATES[0]!, timeoutMs: config.market.timeoutMs }), new SnapshotSource()];
  const market = new MarketChain(sources, fallbacks, { log });

  const demoExchange = new DemoExchange(market, { maxNotionalUsd: config.binance.maxNotionalUsd, leverage: config.binance.leverage });
  let exchange: Exchange = demoExchange;

  const facts = new FactChecker(market, loadUnlocks(join(dataDir, 'unlocks.json')));
  const demoFacts = new FactChecker(market, loadUnlocks(join(dataDir, 'unlocks.demo.json')));

  const notion = config.notion.token ? new Notion({ token: config.notion.token, recapDatabaseId: config.notion.recapDatabaseId, notesDatabaseId: config.notion.notesDatabaseId }) : null;
  const notes = new NotesSource(notion, join(dataDir, 'notes.json'));
  const google =
    config.google.clientId && config.google.clientSecret && config.google.refreshToken
      ? new GoogleWorkspace({ clientId: config.google.clientId, clientSecret: config.google.clientSecret, refreshToken: config.google.refreshToken })
      : null;
  const agenda = new AgendaChain([...(google ? [google] : []), new LocalAgenda(join(dataDir, 'agenda.json'))]);

  const bot = config.telegram.botToken ? new TelegramBot({ botToken: config.telegram.botToken, chatId: config.telegram.chatId, store, log }) : null;
  const tgUser =
    config.telegram.apiId && config.telegram.apiHash && config.telegram.session
      ? new TelegramUser({ apiId: config.telegram.apiId, apiHash: config.telegram.apiHash, session: config.telegram.session, watch: config.telegram.watch, myNames: config.telegram.myNames, log })
      : null;

  /* speech-to-text: Deepgram (streaming) > OpenAI (chunked) > local Whisper (private, free) */
  let sttName = 'none';
  let whisper: Promise<Transcriber | null> | null = null;
  let makeStt: (extra?: string[]) => Promise<SttEngine | null> = async () => null;
  if (config.stt.deepgramKey) {
    const key = config.stt.deepgramKey;
    const { deepgramModel: model, deepgramLanguage: language, deepgramEndpointingMs: endpointingMs } = config.stt;
    const label = `Deepgram streaming (${model}, ${language})`;
    sttName = label;
    // Local Whisper as a standby: loaded only the first time Deepgram can't start, then shared.
    let standby: Promise<Transcriber | null> | null = null;
    const loadStandby = () => (standby ??= localWhisper(config.stt.whisperModel, modelsDir, log));
    makeStt = async (extra = []) => {
      const deepgram = new DeepgramStt({
        apiKey: key,
        model,
        language,
        endpointingMs,
        keyterms: sttKeyterms(extra),
        WebSocketImpl: WebSocket as unknown as WsCtor,
        onStatus: (s, d) => {
          if (s === 'open') sttName = label;
          else log(`deepgram: ${s}${d ? ` (${d})` : ''}`);
        },
      });
      if (!config.stt.whisper) return deepgram;
      const stt: FallbackStt = new FallbackStt({
        primary: deepgram,
        fallback: async () => {
          const t = await loadStandby();
          if (!t) throw new Error(`${stt.reason}; local Whisper unavailable`);
          return new ChunkedStt({ transcribe: t });
        },
        onFallback: (reason) => {
          sttName = `local Whisper (Deepgram unavailable: ${reason})`;
          log(`speech-to-text: ${reason} - using local Whisper for this conversation`);
        },
      });
      return stt;
    };
  } else if (config.stt.openaiKey) {
    const key = config.stt.openaiKey;
    sttName = 'OpenAI transcription';
    makeStt = async (extra = []) => new ChunkedStt({ apiKey: key, prompt: `Crypto conversation. Names: ${extra.join(', ')}. Coins: ${COIN_WORDS.join(', ')}.` });
  } else if (config.stt.whisper) {
    sttName = 'local Whisper (loading)';
    whisper = localWhisper(config.stt.whisperModel, modelsDir, log).then((t) => {
      sttName = t ? 'local Whisper' : 'none';
      return t;
    });
    makeStt = async () => {
      const t = await whisper;
      return t ? new ChunkedStt({ transcribe: t }) : null;
    };
  }

  /**
   * Testnet venues in a fixed order - Hyperliquid API wallet, Bybit AI
   * sub-account, Binance - else the labelled demo book. A venue is used only
   * when its self-check passes (keys valid, trading not blocked).
   */
  const pickExchange = async () => {
    if (config.forceMock) return;
    const limits = { maxNotionalUsd: config.binance.maxNotionalUsd, leverage: config.binance.leverage };
    const { hyperliquid: hl, bybit, binance } = config;
    const candidates: { name: string; detail?: string; make: () => Promise<Exchange | null> }[] = [];
    if (hl.agentKey) candidates.push({ name: 'Hyperliquid', make: async () => new HyperliquidTestnet({ privateKey: hl.agentKey!, account: hl.account, ...limits }) });
    if (bybit.key && bybit.secret) {
      candidates.push({ name: 'Bybit', detail: bybit.subUid ? ` (AI sub-account ${bybit.subUid})` : '', make: async () => new BybitTestnet({ apiKey: bybit.key!, apiSecret: bybit.secret!, base: bybit.base, ...limits }) });
    }
    if (binance.key && binance.secret) {
      candidates.push({
        name: 'Binance',
        make: async () => {
          const opts = { apiKey: binance.key!, apiSecret: binance.secret!, ...limits };
          const base = binance.testnetBase ?? (await BinanceFutures.detectBase(opts));
          if (base) return new BinanceFutures({ ...opts, accountBase: base });
          log('exchange: Binance keys were rejected by both the futures testnet and demo trading');
          return null;
        },
      });
    }
    for (const [i, c] of candidates.entries()) {
      const next = i < candidates.length - 1 ? 'trying the next venue' : 'using the demo book';
      try {
        const real = await c.make();
        if (!real) continue;
        const check = await real.selfCheck();
        log(`exchange: ${real.venue}${c.detail ?? ''} | ${check.lines.join(' | ')}${check.todo ? ` | TODO: ${check.todo}` : ''}`);
        if (check.ok) {
          exchange = real;
          return;
        }
        log(`exchange: ${c.name} self-check failed - ${next}`);
      } catch (e) {
        log(`exchange: ${c.name}: ${(e as Error).message} - ${next}`);
      }
    }
  };

  const ready = (async () => {
    const jobs: Promise<unknown>[] = [market.warm(), pickExchange().catch((e) => log(`exchange: ${(e as Error).message}`))];
    if (tgUser) jobs.push(tgUser.start().catch((e) => log(`telegram account: ${(e as Error).message}`)));
    if (whisper) jobs.push(whisper);
    await Promise.all(jobs);
  })();

  // The bot only sends from here. Polling (which answers /start and buttons) is
  // started by the server once its handlers exist, so the doctor and the
  // terminal demo never consume or answer an update.
  const nudges = new Nudges(store, bot, market, log);

  /* voice separation: the model loads on first use (a session with a voiceprint, or teaching one) */
  const { model: voiceModel, dtype: voiceDtype } = config.voice;
  let speaker: Promise<SpeakerEmbedder | null> | null = null;
  let speakerState: 'not loaded' | 'loading' | 'ready' | 'unavailable' = 'not loaded';
  const prints = new VoicePrints(store);
  const voice: VoiceService = {
    enabled: config.voice.enabled,
    modelId: `${voiceModel}@${voiceDtype}`,
    prints,
    load: () => {
      if (!config.voice.enabled) return Promise.resolve(null);
      speakerState = speakerState === 'not loaded' ? 'loading' : speakerState;
      return (speaker ??= localSpeakerModel(voiceModel, voiceDtype, modelsDir, log).then((m) => {
        speakerState = m ? 'ready' : 'unavailable';
        return m;
      }));
    },
    status: () => {
      if (!config.voice.enabled) return 'off (VOICE_ID=0)';
      const n = prints.count();
      const { runtime, cached } = voiceModelStatus(voiceModel, voiceDtype, modelsDir);
      const model = !runtime ? 'runtime missing (npm install --include=optional)' : speakerState === 'not loaded' ? (cached ? 'cached' : 'downloads on first use') : speakerState;
      return `WeSpeaker ResNet34 ${voiceDtype}, local, ${model} | voiceprints: ${n}`;
    },
  };

  const services: Services = {
    config,
    dataDir,
    store,
    market,
    get exchange() {
      return exchange;
    },
    demoExchange,
    facts,
    demoFacts,
    notes,
    agenda,
    google,
    notion,
    bot,
    tgUser,
    inbox: new Inbox(),
    nudges,
    recaps: loadRecaps(store),
    makeStt,
    sttName: () => sttName,
    voice,
    log,
    ready,
  };
  return services;
}
