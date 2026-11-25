import { join } from 'node:path';
import WebSocket from 'ws';
import { ASSETS, ChunkedStt, DeepgramStt, type SttEngine, type Transcriber, type WsCtor } from '@eyeline/conversation-kit';
import type { Config } from './config.js';
import { loadRecaps, Nudges } from './delivery.js';
import { BinanceFutures, TESTNET_CANDIDATES } from './exchange/binance.js';
import { BybitTestnet } from './exchange/bybit.js';
import { DemoExchange } from './exchange/demo.js';
import type { Exchange } from './exchange/types.js';
import { FactChecker, loadUnlocks } from './facts.js';
import { AgendaChain, LocalAgenda, type AgendaSource } from './integrations/agenda.js';
import { GoogleWorkspace } from './integrations/google.js';
import { Notion, NotesSource } from './integrations/notion.js';
import { TelegramBot } from './integrations/telegram-bot.js';
import { Inbox } from './integrations/telegram-inbox.js';
import { TelegramUser } from './integrations/telegram-user.js';
import { localWhisper } from './integrations/whisper.js';
import { MarketChain } from './market/chain.js';
import { buildSources, SnapshotSource, TestnetSource } from './market/sources.js';
import type { Recap } from './recap.js';
import { Store } from './store.js';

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
  log: (m: string) => void;
  /** Resolves when background setup (exchange detect, Whisper load, Telegram login) settled. */
  ready: Promise<void>;
}

const COIN_WORDS = ASSETS.flatMap((a) => [...a.aliases, ...(a.ambiguous ?? [])]).filter((w) => w.length > 3);

export async function buildServices(config: Config, rootDir: string, log: (m: string) => void = console.log): Promise<Services> {
  const dataDir = join(rootDir, 'data');
  const store = new Store(config.dataDir ?? join(rootDir, '.data'));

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
    sttName = 'Deepgram streaming';
    makeStt = async (extra = []) =>
      new DeepgramStt({
        apiKey: key,
        keyterms: [...new Set([...extra, ...COIN_WORDS])].slice(0, 60),
        WebSocketImpl: WebSocket as unknown as WsCtor,
        onStatus: (s, d) => s !== 'open' && log(`deepgram: ${s}${d ? ` (${d})` : ''}`),
      });
  } else if (config.stt.openaiKey) {
    const key = config.stt.openaiKey;
    sttName = 'OpenAI transcription';
    makeStt = async (extra = []) => new ChunkedStt({ apiKey: key, prompt: `Crypto conversation. Names: ${extra.join(', ')}. Coins: ${COIN_WORDS.join(', ')}.` });
  } else if (config.stt.whisper) {
    sttName = 'local Whisper (loading)';
    whisper = localWhisper(config.stt.whisperModel, join(store.dir, 'models'), log).then((t) => {
      sttName = t ? 'local Whisper' : 'none';
      return t;
    });
    makeStt = async () => {
      const t = await whisper;
      return t ? new ChunkedStt({ transcribe: t }) : null;
    };
  }

  /** Testnet venues in a fixed order - Bybit AI sub-account, then Binance - else the labelled demo book. */
  const pickExchange = async () => {
    if (config.forceMock) return;
    if (config.bybit.key && config.bybit.secret) {
      try {
        const real = new BybitTestnet({ apiKey: config.bybit.key, apiSecret: config.bybit.secret, base: config.bybit.base, maxNotionalUsd: config.binance.maxNotionalUsd, leverage: config.binance.leverage });
        const check = await real.selfCheck();
        log(`exchange: ${real.venue}${config.bybit.subUid ? ` (AI sub-account ${config.bybit.subUid})` : ''} | ${check.lines.join(' | ')}`);
        if (check.ok) {
          exchange = real;
          return;
        }
        log('exchange: Bybit self-check failed - trying the next venue');
      } catch (e) {
        log(`exchange: Bybit: ${(e as Error).message}`);
      }
    }
    if (config.binance.key && config.binance.secret) {
      const opts = { apiKey: config.binance.key, apiSecret: config.binance.secret, maxNotionalUsd: config.binance.maxNotionalUsd, leverage: config.binance.leverage };
      const base = config.binance.testnetBase ?? (await BinanceFutures.detectBase(opts));
      if (!base) {
        log('exchange: Binance keys were rejected by both the futures testnet and demo trading - using the demo book');
        return;
      }
      const real = new BinanceFutures({ ...opts, accountBase: base });
      const check = await real.selfCheck();
      log(`exchange: ${real.venue} (${base}) | ${check.lines.join(' | ')}`);
      if (check.ok) exchange = real;
      else log('exchange: self-check failed - using the demo book');
    }
  };

  const ready = (async () => {
    const jobs: Promise<unknown>[] = [market.warm(), pickExchange().catch((e) => log(`exchange: ${(e as Error).message}`))];
    if (tgUser) jobs.push(tgUser.start().catch((e) => log(`telegram account: ${(e as Error).message}`)));
    if (whisper) jobs.push(whisper);
    await Promise.all(jobs);
  })();

  bot?.start();
  const nudges = new Nudges(store, bot, market, log);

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
    log,
    ready,
  };
  return services;
}
