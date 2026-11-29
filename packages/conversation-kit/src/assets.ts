/**
 * Spoken-name dictionary for crypto assets.
 *
 * `ambiguous` aliases are ordinary English words ("near", "link", "ton",
 * "hype", "op"...). They only count as an asset when written with a `$`,
 * in upper case, or when a trading word sits within a few words of them.
 */
export interface AssetDef {
  symbol: string;
  aliases: string[];
  ambiguous?: string[];
  /** Per-venue market ids where they differ from the defaults (see venueSymbol). */
  venues?: Partial<Record<Venue, { id: string; mult?: number }>>;
}

export type Venue = 'binance' | 'bybit' | 'hyperliquid' | 'spot';

export const ASSETS: AssetDef[] = [
  { symbol: 'BTC', aliases: ['bitcoin', 'btc', 'bit coin'] },
  // Deepgram has heard a spoken "ETH" as 'EDH'; like 'sole' for SOL, it only counts next to trading words
  { symbol: 'ETH', aliases: ['ethereum', 'eth', 'ether'], ambiguous: ['edh'] },
  // speech-to-text often hears SOL as 'sole'/'soul'; they only count next to trading words
  { symbol: 'SOL', aliases: ['solana', 'sol'], ambiguous: ['sole', 'soul'] },
  { symbol: 'BNB', aliases: ['bnb', 'binance coin'] },
  { symbol: 'XRP', aliases: ['xrp', 'ripple'] },
  { symbol: 'DOGE', aliases: ['dogecoin', 'doge'] },
  // Deepgram writes the spoken ticker as 'HYP'; like 'soul' for SOL it only counts next to trading words
  { symbol: 'HYPE', aliases: ['hyperliquid'], ambiguous: ['hype', 'hyp'] },
  { symbol: 'ARB', aliases: ['arbitrum'], ambiguous: ['arb'] },
  { symbol: 'OP', aliases: [], ambiguous: ['op', 'optimism'] },
  { symbol: 'AVAX', aliases: ['avax'], ambiguous: ['avalanche'] },
  { symbol: 'LINK', aliases: ['chainlink'], ambiguous: ['link'] },
  { symbol: 'SUI', aliases: ['sui'] },
  { symbol: 'APT', aliases: ['aptos'], ambiguous: ['apt'] },
  { symbol: 'TON', aliases: ['toncoin'], ambiguous: ['ton'] },
  {
    symbol: 'PEPE',
    aliases: ['pepe'],
    venues: {
      binance: { id: '1000PEPEUSDT', mult: 1000 },
      bybit: { id: '1000PEPEUSDT', mult: 1000 },
      hyperliquid: { id: 'kPEPE', mult: 1000 },
    },
  },
  { symbol: 'WIF', aliases: ['dogwifhat', 'wif'] },
  { symbol: 'TIA', aliases: ['celestia', 'tia'] },
  { symbol: 'INJ', aliases: ['injective', 'inj'] },
  { symbol: 'NEAR', aliases: [], ambiguous: ['near'] },
  { symbol: 'ENA', aliases: ['ethena', 'ena'] },
  { symbol: 'JUP', aliases: ['jup'], ambiguous: ['jupiter'] },
  { symbol: 'TAO', aliases: ['bittensor'], ambiguous: ['tao'] },
  { symbol: 'ADA', aliases: ['cardano'], ambiguous: ['ada'] },
  { symbol: 'DOT', aliases: ['polkadot'], ambiguous: ['dot'] },
  { symbol: 'TRX', aliases: ['tron', 'trx'] },
  { symbol: 'LTC', aliases: ['litecoin', 'ltc'] },
  { symbol: 'SEI', aliases: ['sei'] },
  { symbol: 'AAVE', aliases: ['aave'] },
  { symbol: 'UNI', aliases: ['uniswap'], ambiguous: ['uni'] },
  { symbol: 'PENDLE', aliases: ['pendle'] },
  { symbol: 'ONDO', aliases: ['ondo'] },
  { symbol: 'WLD', aliases: ['worldcoin', 'wld'] },
  { symbol: 'XLM', aliases: ['stellar', 'xlm'] },
];

/** Words that make an ambiguous alias count as an asset when nearby. */
export const TRADING_CONTEXT = new Set([
  'long', 'short', 'longs', 'shorts', 'longing', 'shorting', 'price', 'token', 'tokens', 'coin',
  'coins', 'bought', 'buy', 'buying', 'sold', 'sell', 'selling', 'position', 'unlock', 'unlocks',
  'chart', 'pump', 'pumped', 'dump', 'dumped', 'bag', 'bags', 'perp', 'perps', 'funding',
  'tvl', 'listing', 'listed', 'airdrop', 'stop', 'entry', 'leverage', 'bid', 'ask', 'holders',
  'mcap', 'marketcap', 'fdv', 'staking', 'staked', 'rally', 'rallied', 'breakout', 'support',
  'resistance', 'ath', 'trading', 'longed', 'shorted', 'onchain', 'dex', 'cex', 'trim', 'exposure',
  'carry', 'hedge', 'hedging', 'unwind', 'leg', 'legs', 'basis',
]);

const BY_SYMBOL = new Map(ASSETS.map((a) => [a.symbol, a]));

/**
 * Market id of `symbol` on a venue, and the multiplier between that market's
 * price and the price of one coin (1000PEPEUSDT quotes 1,000 PEPE).
 */
export function venueSymbol(symbol: string, venue: Venue): { id: string; mult: number } {
  const special = BY_SYMBOL.get(symbol)?.venues?.[venue];
  if (special) return { id: special.id, mult: special.mult ?? 1 };
  return { id: venue === 'hyperliquid' ? symbol : `${symbol}USDT`, mult: 1 };
}

/** Symbol -> Binance USDⓈ-M perpetual symbol. */
export function toPerpSymbol(symbol: string): string {
  return venueSymbol(symbol, 'binance').id;
}

/** Inverse of venueSymbol for Binance perps ("1000PEPEUSDT" -> "PEPE"). */
export function fromPerpSymbol(perp: string): string {
  for (const a of ASSETS) if (a.venues?.binance?.id === perp) return a.symbol;
  return perp.replace(/USDT$/, '');
}

/** The words EYELINE's cues hinge on; misheard, they lose a card ("trim" -> "try"). */
const STT_ACTION_TERMS = ['trim', 'take profit', 'stop loss', 'funding', 'shorts', 'longs', 'unlock', 'liquidation', 'leverage', 'perps', 'carry', 'hedge', 'unwind', 'position', 'desk', 'deck', 'EYELINE'];

/**
 * Vocabulary to boost in speech-to-text (Deepgram keyterm prompting): the
 * people you are meeting first, then the action words, then every ticker
 * (in capitals, so it is also written that way) and coin name. Tickers of two
 * letters and the known mishearings ("soul") are left out: boosting them would
 * make the errors more likely, not less. Live, without tickers and verbs,
 * "I'll trim half my SOL" came back as "I'll try half my soul".
 */
export function sttKeyterms(extra: string[] = [], max = 90): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (term: string) => {
    const t = term.trim();
    if (t && !seen.has(t.toLowerCase())) {
      seen.add(t.toLowerCase());
      out.push(t);
    }
  };
  extra.forEach(add);
  STT_ACTION_TERMS.forEach(add);
  for (const a of ASSETS) {
    if (a.symbol.length >= 3) add(a.symbol);
    for (const alias of a.aliases) if (alias.length > 3) add(alias);
  }
  return out.slice(0, max);
}
