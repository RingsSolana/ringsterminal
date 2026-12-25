// candles of a Rings Curve coin (src/lib/curve/candles.ts), offline:
//   npx tsx scripts/curve-chart-test.ts
import assert from "node:assert/strict";
import { TIMEFRAMES, candles, joined, type Candle } from "@/lib/curve/candles";

type T = { time: number; sol: string; marketCap: string; boost?: true };
const START = "300000000";
let seed = 7;
const rnd = () => ((seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647);
// n trades, oldest first, w/ quiet hours in between; some of them are the boost's
function feedOf(n: number): T[] {
  let time = 1_760_000_000, cap = 300_000_000;
  return Array.from({ length: n }, () => {
    time += rnd() < 0.02 ? Math.floor(rnd() * 90_000) : Math.floor(rnd() * 40);
    cap = Math.max(1_000, Math.floor(cap * (0.9 + rnd() * 0.205)));
    return { time, sol: String(Math.floor(rnd() * 5e9)), marketCap: String(cap), ...(rnd() < 0.05 ? { boost: true as const } : {}) };
  });
}
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const checks: [string, () => void][] = [];
const test = (name: string, run: () => void) => checks.push([name, run]);

test("each candle opens where the last one closed, holds its trades' caps and counts its boosts", () => {
  const feed = feedOf(3_000);
  for (const tf of Object.values(TIMEFRAMES)) {
    const bars = candles(feed, tf, START);
    let last = Number(START) / 1e9;
    for (const k of bars) {
      const own = feed.filter((t) => Math.floor(t.time / tf) * tf === k.time), caps = own.map((t) => Number(t.marketCap) / 1e9);
      assert.equal(k.open, last);
      assert.equal(k.high, Math.max(last, ...caps));
      assert.equal(k.low, Math.min(last, ...caps));
      assert.equal(k.close, caps.at(-1));
      assert.equal(k.boosts, own.filter((t) => t.boost).length);
      assert.ok(near(k.volume, own.reduce((s, t) => s + (t.boost ? 0 : Number(t.sol) / 1e9), 0)));
      last = k.close;
    }
    assert.deepEqual(bars.map((k) => k.time), [...new Set(feed.map((t) => Math.floor(t.time / tf) * tf))]);
  }
});

test("the newest ones alone are the end of them all", () => {
  const feed = feedOf(4_000);
  for (const tf of Object.values(TIMEFRAMES)) {
    const all = candles(feed, tf, START);
    for (const most of [1, 2, 37, 1_500, all.length - 1, all.length, all.length + 1]) if (most > 0) assert.deepEqual(candles(feed, tf, START, most), all.slice(-most), `${tf} s, ${most}`);
  }
});

test("no trades, no candles; one trade, one", () => {
  assert.deepEqual(candles([], 60, START), []);
  assert.deepEqual(candles([{ time: 125, sol: "1000000000", marketCap: "600000000" }], 60, START), [{ time: 120, open: 0.3, high: 0.6, low: 0.3, close: 0.6, volume: 1, boosts: 0 }]);
});

test("a trade whose time is before the last candle's counts in that one", () => {
  const t = (time: number, cap: number): T => ({ time, sol: "0", marketCap: String(cap * 1e9) });
  const bars = candles([t(60, 1), t(125, 2), t(119, 5), t(180, 3)], 60, START);
  assert.deepEqual(bars.map((k) => [k.time, k.high, k.close]), [[60, 1, 1], [120, 5, 5], [180, 5, 3]]);
});

// what the server answers: the newest `most` candles, from the one at since on if it's among them
const answer = (feed: T[], tf: number, since: number, most: number) => {
  const all = candles(feed, tf, START, most);
  return all.slice(Math.max(0, all.findIndex((k) => k.time === since)));
};

test("a page kept open holds every candle since its first, whatever came between two reads", () => {
  const feed = feedOf(6_000);
  for (const tf of Object.values(TIMEFRAMES)) {
    let held: Candle[] = [], sent = 0, reads = 0;
    for (let n = 600; n <= feed.length; n += 1 + Math.floor(rnd() * 25)) {
      const now = feed.slice(0, n), came = answer(now, tf, held.at(-1)?.time ?? 0, 1_500);
      held = joined(held, came);
      sent += came.length;
      reads++;
      const all = candles(now, tf, START);
      assert.deepEqual(held, all.slice(all.findIndex((k) => k.time === held[0].time)), `${tf} s, ${n} trades`);
      assert.ok(held.length >= Math.min(all.length, 1_500));
    }
    assert.ok((sent - 1_500) / reads < 27, "sends again what the page has");
  }
});

test("a page that slept past all the server keeps starts again from what came", () => {
  const feed = feedOf(5_000);
  const held = joined([], answer(feed.slice(0, 1_000), 1, 0, 300));
  const came = answer(feed, 1, held.at(-1)!.time, 300);
  assert.equal(came.length, 300);
  assert.deepEqual(joined(held, came), candles(feed, 1, START, 300));
});

let bad = 0;
for (const [name, run] of checks) {
  try {
    run();
    console.log("ok  ", name);
  } catch (e) {
    bad++;
    console.log("FAIL", name, "\n    ", (e as Error).message.slice(0, 400));
  }
}
console.log(bad ? `${bad} of ${checks.length} failed` : `all ${checks.length} good`);
process.exit(bad ? 1 : 0);
