// Market cap candles for a coin. The page and the server build them the same way, the server does it for coins with
// more trades than a page loads.

// chart timeframes, in seconds
export const TIMEFRAMES: Record<string, number> = { "1s": 1, "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14_400, "1d": 86_400 };

// lamports, or a pair coin's units. boost = a buy of the pool's own
type Trade = { time: number; sol: string; marketCap: string; boost?: true };
// caps and volume in SOL (or the pair coin), time = the bucket's start in seconds, boosts = how many boost buys are in it
export type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number; boosts: number };

// trades oldest first, start = the cap the coin started at. empty buckets get no candle. a boost moves the price but
// isn't anyone's trade, so it's not volume. most = only the newest that many, decimals = the curve coin's
export function candles(trades: readonly Trade[], tf: number, start: string, most = Infinity, decimals = 9): Candle[] {
  const whole = (v: string) => Number(v) / 10 ** decimals;
  const bucket = (t: Trade) => Math.floor(t.time / tf) * tf;
  // back from the newest trade, counting buckets: from ends on the first trade of the newest `most` of them
  let from = trades.length;
  for (let n = 0, at = NaN; from > 0; from--) {
    const b = bucket(trades[from - 1]);
    if (b === at) continue;
    if (n === most) break;
    n++;
    at = b;
  }
  const out: Candle[] = [];
  let last = whole(from ? trades[from - 1].marketCap : start);
  for (const t of trades.slice(from)) {
    const v = whole(t.marketCap);
    const at = bucket(t);
    let c = out.at(-1);
    if (!c || at > c.time) {
      c = { time: at, open: last, high: last, low: last, close: last, volume: 0, boosts: 0 };
      out.push(c);
    }
    c.high = Math.max(c.high, v);
    c.low = Math.min(c.low, v);
    c.close = last = v;
    if (t.boost) c.boosts++;
    else c.volume += whole(t.sol);
  }
  return out;
}

// held candles up to the first fresh one, then the fresh ones. if there's a gap between them just the fresh ones
export function joined(held: Candle[], came: Candle[]): Candle[] {
  const i = held.findIndex((k) => k.time === came[0]?.time);
  return i < 0 ? came : [...held.slice(0, i), ...came];
}
