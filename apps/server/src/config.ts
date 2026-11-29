/** All configuration comes from environment variables (see .env.example). */

const env = (k: string): string | undefined => {
  const v = process.env[k];
  return v && v.trim().length > 0 ? v.trim() : undefined;
};
const num = (k: string, d: number): number => {
  const v = env(k);
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) ? n : d;
};
const list = (k: string): string[] =>
  (env(k) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
const flag = (k: string, d = false): boolean => {
  const v = env(k);
  return v === undefined ? d : v === '1' || v.toLowerCase() === 'true' || v.toLowerCase() === 'on';
};
/** An http(s) origin on this machine only (a local test double), else undefined. */
export const loopbackOrigin = (v: string | undefined): string | undefined => {
  if (!v) return undefined;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ? u.origin : undefined;
  } catch {
    return undefined;
  }
};

export function loadConfig() {
  return {
    port: num('PORT', 8797),
    /** Origins allowed by CORS (the Even Hub WebView / simulator dev server). */
    corsOrigin: env('CORS_ORIGIN') ?? '*',
    /** Fixed pairing code; random per boot when unset. Paired devices keep a token. */
    pairCode: env('PAIR_CODE'),
    /** Where runtime state lives (recaps, device tokens, scheduled nudges). */
    dataDir: env('DATA_DIR'),
    /** Public https origin (tunnel) - printed for QR codes and used when packing. */
    publicUrl: env('EYELINE_PUBLIC_URL'),
    /** Downloaded speech and voice models. Default <root>/.data/models, whatever DATA_DIR is. */
    modelsDir: env('MODELS_DIR'),

    /**
     * Voice separation: tells the wearer's voice from others' with a local
     * speaker model (WeSpeaker ResNet34, CC-BY-4.0), once the wearer taught it
     * their voice (glasses menu > My voice). VOICE_ID=0 turns it off.
     */
    voice: {
      enabled: flag('VOICE_ID', true),
      model: env('VOICE_MODEL') ?? 'onnx-community/wespeaker-voxceleb-resnet34-LM',
      /** int8: same separation as fp32 on our evaluation, 4x smaller and 2-3x faster. */
      dtype: env('VOICE_DTYPE') ?? 'int8',
    },

    stt: {
      deepgramKey: env('DEEPGRAM_API_KEY'),
      /** Deepgram model and language; 'multi' handles code-switching (e.g. English + Hindi). */
      deepgramModel: env('DEEPGRAM_MODEL') ?? 'nova-3',
      deepgramLanguage: env('DEEPGRAM_LANGUAGE') ?? 'en',
      /** Silence (ms) that ends an utterance; unset = the kit's measured default (500). */
      deepgramEndpointingMs: env('DEEPGRAM_ENDPOINTING_MS') ? num('DEEPGRAM_ENDPOINTING_MS', 500) : undefined,
      openaiKey: env('OPENAI_API_KEY'),
      /** Local Whisper (private, free). On by default when no cloud key is set. */
      whisper: flag('WHISPER', true),
      whisperModel: env('WHISPER_MODEL') ?? 'onnx-community/whisper-base.en',
    },

    market: {
      /** Real-data sources in order; testnet is never used for facts. */
      sources: list('MARKET_SOURCES').length ? list('MARKET_SOURCES') : ['binance-futures', 'bybit', 'hyperliquid', 'binance-spot'],
      /** Use a built-in price snapshot only (tests, offline demos). */
      offline: flag('MARKET_OFFLINE'),
      timeoutMs: num('MARKET_TIMEOUT_MS', 2000),
    },

    binance: {
      key: env('BINANCE_TESTNET_API_KEY'),
      secret: env('BINANCE_TESTNET_API_SECRET'),
      /** Account endpoints: testnet or demo trading only. Auto-detected when unset. */
      testnetBase: env('BINANCE_TESTNET_BASE'),
      defaultNotionalUsd: num('DEFAULT_NOTIONAL_USD', 100),
      maxNotionalUsd: num('MAX_NOTIONAL_USD', 500),
      leverage: num('OPEN_LEVERAGE', 3),
      maxActionsPerSession: num('MAX_ACTIONS_PER_SESSION', 6),
      maxSessionNotionalUsd: num('MAX_SESSION_NOTIONAL_USD', 1000),
      cooldownMs: num('ACTION_COOLDOWN_MS', 3000),
    },

    /**
     * Hyperliquid. A TESTNET API wallet trades (it cannot withdraw) and is tried first.
     * A MAINNET one is only ever read: taps fill on paper against the live mainnet book.
     */
    hyperliquid: {
      agentKey: env('HYPERLIQUID_TESTNET_AGENT_KEY'),
      /** The account holding the positions; looked up from the API wallet when unset. */
      account: env('HYPERLIQUID_TESTNET_ACCOUNT'),
      /**
       * Your MAINNET API wallet key. EYELINE only derives its address from it (to
       * find your account) and never hands it to a signer: nothing is signed for mainnet.
       */
      apiWalletKey: env('HYPERLIQUID_API_WALLET_PRIVATE_KEY'),
      /** Or just your mainnet account's address: the same read-only mode with no key on disk. */
      mainnetAccount: env('HYPERLIQUID_MAINNET_ACCOUNT'),
      /** Paper balance (USDC) for fills on the mainnet book; `npm run testnet:seed reset` starts over. */
      paperUsd: num('HL_PAPER_USD', 1000),
    },

    /**
     * SAFE-04 pre-trade rules, shown on every decision ("within rules" /
     * "BLOCKED: …"). The size cap is MAX_NOTIONAL_USD above.
     */
    rules: {
      /** Opens are blocked once today's PnL (realised + unrealised) is down this much (USD). 0 = off. */
      dailyLossLimitUsd: num('DAILY_LOSS_LIMIT_USD', 0),
      /** Comma list, e.g. BTC,ETH; empty = every coin. */
      allowedSymbols: (env('ALLOWED_SYMBOLS') ?? '')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean),
    },

    /**
     * Your Coinbase trading wallet (npm run trader:setup): ETH taps become real
     * Uniswap swaps on Base Sepolia (testnet), from a CDP server account of its
     * own that a Coinbase policy limits to swaps. Every other coin stays on the
     * venue picked above. Off unless COINBASE_TRADING=1.
     */
    coinbaseTrading: {
      enabled: flag('COINBASE_TRADING'),
      /** Most one swap may spend (test USDC: the faucets give about 10 a day). */
      maxUsd: num('COINBASE_MAX_USD', 5),
    },

    /** Bybit AI sub-account on the testnet (npm run bybit:login). Used before Binance when set. */
    bybit: {
      key: env('BYBIT_TESTNET_API_KEY'),
      secret: env('BYBIT_TESTNET_API_SECRET'),
      /** Account endpoints: Bybit testnet or demo trading only. */
      base: env('BYBIT_TESTNET_BASE') ?? 'https://api-testnet.bybit.com',
      subUid: env('BYBIT_TESTNET_SUB_UID'),
    },

    /** EYELINE Desk: cross-exchange funding carry (public data from 5 venues; legs on testnets or paper twins). */
    desk: {
      enabled: !flag('DESK_OFF'),
      /** Notional per leg offered on the lens. */
      legUsd: num('DESK_LEG_USD', 200),
      /** Hard cap per leg, whatever was said or swiped. */
      maxLegUsd: num('DESK_MAX_LEG_USD', 500),
    },

    /** Deribit TESTNET (test.deribit.com) API key for real desk legs; without it Deribit legs trade on paper. */
    deribit: {
      clientId: env('DERIBIT_TESTNET_CLIENT_ID'),
      clientSecret: env('DERIBIT_TESTNET_CLIENT_SECRET'),
    },

    /** The $5/month pilot, sold in the bot as a 30-day Telegram Stars subscription. */
    pilot: {
      stars: num('PILOT_STARS', 250),
    },

    google: {
      clientId: env('GOOGLE_CLIENT_ID'),
      clientSecret: env('GOOGLE_CLIENT_SECRET'),
      refreshToken: env('GOOGLE_REFRESH_TOKEN'),
    },

    notion: {
      token: env('NOTION_TOKEN'),
      recapDatabaseId: env('NOTION_RECAP_DATABASE_ID'),
      notesDatabaseId: env('NOTION_NOTES_DATABASE_ID'),
    },

    telegram: {
      botToken: env('TELEGRAM_BOT_TOKEN'),
      chatId: env('TELEGRAM_CHAT_ID'),
      /**
       * Tests only (npm run e2e:telegram): a local Bot API double. Honoured only on
       * this machine (127.0.0.1, localhost, [::1]), so the token never goes anywhere
       * but api.telegram.org or here.
       */
      apiBase: loopbackOrigin(env('TELEGRAM_API_BASE')),
      /** Your own account (MTProto). App registered as "EYELINE (Unofficial)". */
      apiId: num('TELEGRAM_API_ID', 0),
      apiHash: env('TELEGRAM_API_HASH'),
      session: env('TELEGRAM_SESSION'),
      /** Chats whose new messages may reach the lens: @usernames, titles or ids. */
      watch: list('TELEGRAM_WATCH'),
      /** Words that mean someone is talking to you (your name, nickname). */
      myNames: list('TELEGRAM_MY_NAMES'),
    },

    /** Delay before the "price since you discussed it" nudge. 24 h by default. */
    followupDelayMs: num('FOLLOWUP_DELAY_MS', 24 * 3600 * 1000),
    /** Keep full transcripts in stored recaps (off: only the derived recap is stored). */
    storeTranscript: flag('STORE_TRANSCRIPT'),
    /** Use the demo book even if Binance keys exist. */
    forceMock: flag('EYELINE_MOCK'),
  };
}

export type Config = ReturnType<typeof loadConfig>;

export const config = loadConfig();
