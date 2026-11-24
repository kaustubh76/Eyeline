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
}

export const ASSETS: AssetDef[] = [
  { symbol: 'BTC', aliases: ['bitcoin', 'btc', 'bit coin'] },
  { symbol: 'ETH', aliases: ['ethereum', 'eth', 'ether'] },
  { symbol: 'SOL', aliases: ['solana', 'sol'] },
  { symbol: 'BNB', aliases: ['bnb', 'binance coin'] },
  { symbol: 'XRP', aliases: ['xrp', 'ripple'] },
  { symbol: 'DOGE', aliases: ['dogecoin', 'doge'] },
  { symbol: 'HYPE', aliases: ['hyperliquid'], ambiguous: ['hype'] },
  { symbol: 'ARB', aliases: ['arbitrum'], ambiguous: ['arb'] },
  { symbol: 'OP', aliases: [], ambiguous: ['op', 'optimism'] },
  { symbol: 'AVAX', aliases: ['avax'], ambiguous: ['avalanche'] },
  { symbol: 'LINK', aliases: ['chainlink'], ambiguous: ['link'] },
  { symbol: 'SUI', aliases: ['sui'] },
  { symbol: 'APT', aliases: ['aptos'], ambiguous: ['apt'] },
  { symbol: 'TON', aliases: ['toncoin'], ambiguous: ['ton'] },
  { symbol: 'PEPE', aliases: ['pepe'] },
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
];

/** Words that make an ambiguous alias count as an asset when nearby. */
export const TRADING_CONTEXT = new Set([
  'long', 'short', 'longs', 'shorts', 'longing', 'shorting', 'price', 'token', 'tokens', 'coin',
  'coins', 'bought', 'buy', 'buying', 'sold', 'sell', 'selling', 'position', 'unlock', 'unlocks',
  'chart', 'pump', 'pumped', 'dump', 'dumped', 'bag', 'bags', 'perp', 'perps', 'funding',
  'tvl', 'listing', 'listed', 'airdrop', 'stop', 'entry', 'leverage', 'bid', 'ask', 'holders',
  'mcap', 'marketcap', 'fdv', 'staking', 'staked', 'rally', 'rallied', 'breakout', 'support',
  'resistance', 'ath', 'trading', 'longed', 'shorted', 'onchain', 'dex', 'cex',
]);

/** Symbol -> Binance USDⓈ-M perpetual symbol. */
export function toPerpSymbol(symbol: string): string {
  const special: Record<string, string> = { PEPE: '1000PEPEUSDT' };
  return special[symbol] ?? `${symbol}USDT`;
}
