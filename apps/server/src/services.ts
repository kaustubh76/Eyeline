import { join } from 'node:path';
import { DeepgramStt, ChunkedStt, ASSETS, type SttEngine } from '@eyeline/conversation-kit';
import type { Config } from './config.js';
import { BinanceFutures } from './exchange/binance.js';
import { MockExchange } from './exchange/mock.js';
import type { Exchange } from './exchange/types.js';
import { FactChecker, loadUnlocks } from './facts.js';
import { GoogleWorkspace } from './integrations/google.js';
import { Llm } from './integrations/llm.js';
import { Notion, NotesSource } from './integrations/notion.js';
import { TelegramBot } from './integrations/telegram.js';

export interface Services {
  exchange: Exchange;
  facts: FactChecker;
  notes: NotesSource;
  google: GoogleWorkspace | null;
  notion: Notion | null;
  telegram: TelegramBot | null;
  llm: Llm | null;
  makeStt: (() => SttEngine) | null;
  sttName: string;
  config: Config;
  dataDir: string;
}

export function buildServices(config: Config, dataDir: string, log: (m: string) => void = console.log): Services {
  const exchange: Exchange =
    !config.forceMock && config.binance.key && config.binance.secret
      ? new BinanceFutures({
          apiKey: config.binance.key,
          apiSecret: config.binance.secret,
          accountBase: config.binance.testnetBase,
          publicBase: config.binance.publicBase,
          maxNotionalUsd: config.binance.maxNotionalUsd,
        })
      : new MockExchange();

  const unlockPath = join(dataDir, 'unlocks.json');
  const unlocks = loadUnlocks(unlockPath);
  const facts = new FactChecker(exchange, unlocks, () => new Date(), exchange instanceof MockExchange ? 'mock' : 'binance');

  const notion = config.notion.token
    ? new Notion({ token: config.notion.token, recapDatabaseId: config.notion.recapDatabaseId, notesDatabaseId: config.notion.notesDatabaseId })
    : null;
  const notes = new NotesSource(notion, join(dataDir, 'notes.json'));

  const google =
    config.google.clientId && config.google.clientSecret && config.google.refreshToken
      ? new GoogleWorkspace({ clientId: config.google.clientId, clientSecret: config.google.clientSecret, refreshToken: config.google.refreshToken })
      : null;

  const telegram = config.telegram.botToken ? new TelegramBot({ botToken: config.telegram.botToken, chatId: config.telegram.chatId, log }) : null;
  telegram?.startLinking();

  const llm = config.llm.openrouterKey ? new Llm({ apiKey: config.llm.openrouterKey, model: config.llm.model }) : null;

  const coinWords = ASSETS.flatMap((a) => [...a.aliases, ...(a.ambiguous ?? [])]).filter((w) => w.length > 3);
  let makeStt: (() => SttEngine) | null = null;
  let sttName = 'none';
  if (config.stt.deepgramKey) {
    const key = config.stt.deepgramKey;
    makeStt = () => new DeepgramStt({ apiKey: key, keyterms: coinWords.slice(0, 50) });
    sttName = 'Deepgram streaming';
  } else if (config.stt.openaiKey) {
    const key = config.stt.openaiKey;
    makeStt = () => new ChunkedStt({ apiKey: key, prompt: `Crypto conversation. Coins: ${coinWords.join(', ')}.` });
    sttName = 'OpenAI transcription (chunked)';
  }

  log(
    [
      `exchange: ${exchange.venue}`,
      `speech-to-text: ${sttName}`,
      `google: ${google ? 'on' : 'off'} | notion: ${notion ? 'on' : 'off'} | telegram: ${telegram ? (telegram.linked ? 'linked' : 'waiting for /start') : 'off'} | llm: ${llm ? config.llm.model : 'off'}`,
      `unlock data: ${unlocks.events.length} events (${unlocks.label})`,
    ].join('\n'),
  );

  return { exchange, facts, notes, google, notion, telegram, llm, makeStt, sttName, config, dataDir };
}
