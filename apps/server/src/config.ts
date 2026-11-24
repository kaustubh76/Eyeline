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

export const config = {
  port: num('PORT', 8787),
  /** Origins allowed by CORS (the Even Hub WebView / simulator dev server). */
  corsOrigin: env('CORS_ORIGIN') ?? '*',
  /** Fixed pairing code; random per boot when unset. */
  pairCode: env('PAIR_CODE'),

  stt: {
    deepgramKey: env('DEEPGRAM_API_KEY'),
    openaiKey: env('OPENAI_API_KEY'),
  },

  llm: {
    openrouterKey: env('OPENROUTER_API_KEY'),
    model: env('OPENROUTER_MODEL') ?? 'anthropic/claude-sonnet-4.5',
  },

  binance: {
    key: env('BINANCE_TESTNET_API_KEY'),
    secret: env('BINANCE_TESTNET_API_SECRET'),
    /** Account endpoints are hard-wired to testnet. See exchange/binance.ts. */
    testnetBase: 'https://testnet.binancefuture.com',
    /** Public market data (no key) used for quotes in conversation. */
    publicBase: env('BINANCE_PUBLIC_BASE') ?? 'https://fapi.binance.com',
    defaultNotionalUsd: num('DEFAULT_NOTIONAL_USD', 100),
    maxNotionalUsd: num('MAX_NOTIONAL_USD', 500),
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
  },

  /** Delay before the "price since mention" follow-up. 24h by default. */
  followupDelayMs: num('FOLLOWUP_DELAY_MS', 24 * 3600 * 1000),
  /** Use the in-memory mock exchange even if keys exist. */
  forceMock: env('EYELINE_MOCK') === '1',
};

export type Config = typeof config;
