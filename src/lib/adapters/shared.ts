"use client";
// What the curve page adapters share: the coin list from /api/curve/coins, the server's SOL/USD rate and clock, SOL
// text, and small helpers used accross the pages. lamports come in as strings or bigints
import { useCallback, useEffect, useState } from "react";
import * as F from "@/lib/format";
import * as ring from "@/lib/curve/ring.mjs";
import * as pairs from "@/lib/curve/pairs.mjs";
import type { Reserves } from "@/lib/curve/ring.mjs";
import { errorText, NEW_CURVE } from "@/lib/curve/member";
import type { RedirectPaid } from "@/lib/curve/redirect";
import type { CoinRow } from "@/server/curve";
import { usePoll } from "@/lib/hooks";
import { NETWORK } from "@/lib/network";
import solLogo from "../../assets/sol.svg";
import usdcLogo from "../../assets/usdc.webp";

// a board row as /api/curve/coins sends it. redirect: who gets a creator coin's rewards instead, and what went out
// to them
export type ApiCoin = CoinRow & { redirect?: RedirectPaid };

export const solOf = (lamports: string | bigint) => Number(lamports) / 1e9;
export const solShort = (lamports: string | bigint) => `${F.compact(solOf(lamports))} SOL`;
// lamports in $ at `rate`, plain SOL while there's no rate yet
export const money = (lamports: string | bigint, rate: number | null) => (rate ? F.usd(solOf(lamports) * rate) : solShort(lamports));

// what a coin's curve counts in: lamports, or its pair coin's units. pairs are dollar coins (USDC) so theirs are in $
// without SOL's rate too. usd = $ per whole one, null while the rate isn't in
export type Unit = { symbol: string; decimals: number; usd: number | null };
export const SOL_UNIT: Unit = { symbol: "SOL", decimals: 9, usd: null };
export const pairUnit = (p: { symbol: string; decimals: number }): Unit => ({ symbol: p.symbol, decimals: p.decimals, usd: 1 });
// the pair coins this network trades, by mint
export const PAIRS = new Map(pairs.pairsOn(NETWORK).map((p) => [p.mint as string, p]));
export const unitOf = (pair: { symbol: string; decimals: number } | null | undefined, rate: number | null): Unit => (pair ? pairUnit(pair) : { ...SOL_UNIT, usd: rate });
// the coin a curve runs in w/ its logo, SOL for a coin w/o a pair. pair: it runs in a pair coin
const LOGOS: Record<string, string> = { SOL: solLogo.src, USDC: usdcLogo.src };
export const logoOf = (tk: string) => LOGOS[tk] ?? null;
export const quoteOf = (pair: { symbol: string } | null | undefined) => {
  const tk = pair ? pair.symbol : "SOL";
  return { tk, img: logoOf(tk), pair: !!pair };
};
export const inUnit = (v: string | bigint, u: Unit) => Number(v) / 10 ** u.decimals;
// solShort, money() and F.sol for any unit
export const unitShort = (v: string | bigint, u: Unit) => `${F.compact(inUnit(v, u))} ${u.symbol}`;
export const unitMoney = (v: string | bigint, u: Unit) => (u.usd ? F.usd(inUnit(v, u) * u.usd) : unitShort(v, u));
export const unitText = (v: string | bigint, u: Unit, max = 6) => `${F.amount(inUnit(v, u), max)} ${u.symbol}`;
// amounts in more than one coin, each coin's added up: "0.0012 SOL · 1.5 USDC"
export function sumsText(list: { amount: bigint; unit: Unit }[]) {
  const by = new Map<string, { unit: Unit; amount: bigint }>();
  for (const x of list) by.set(x.unit.symbol, { unit: x.unit, amount: (by.get(x.unit.symbol)?.amount ?? 0n) + x.amount });
  const shown = [...by.values()].filter((t) => t.amount > 0n);
  return shown.length ? shown.map((t) => unitText(t.amount, t.unit)).join(" · ") : unitText(0n, SOL_UNIT);
}
// one of c's amounts in $ to sort and filter coins by. no rate: SOL coins' in SOL, so those don't line up with pair coins'
export const worthOf = (c: ApiCoin, v: string, rate: number | null) => {
  const u = unitOf(c.pair, rate);
  return inUnit(v, u) * (u.usd ?? 1);
};

// SOL/USD from the server. only taken again once it moves 0.5%, so the figures dont jitter
export function useRate() {
  const [rate, setRate] = useState<number | null>(null);
  const take = useCallback((next: number | null | undefined) => setRate((p) => (!next ? null : p && Math.abs(next / p - 1) < 0.005 ? p : next)), []);
  return [rate, take] as const;
}
// server clock minus ours, in secs. opening fees run on the server's clock, a browser's can be minutes off
export function useSkew() {
  const [skew, setSkew] = useState(0);
  const take = useCallback((now: number) => setSkew((p) => (Math.abs(now - Date.now() / 1000 - p) < 1.5 ? p : now - Date.now() / 1000)), []);
  return [skew, take] as const;
}

const START_CAP = ring.marketCap(NEW_CURVE);
// start and pool caps of a coin made right now, for page copy
export const NEW_CURVE_TEXT = { curveStart: solShort(START_CAP), curveEnd: solShort(ring.endCap(NEW_CURVE, START_CAP)) };

type Answer = { coins: ApiCoin[]; solUsd?: number | null; now: number; at: number };
const FRESH = 2500; // ms, everyone asking within this shares one request
let asked: { at: number; answer: Promise<Answer> } | null = null;
let latest: Answer | null = null;
function readCoins() {
  if (asked && Date.now() - asked.at < FRESH) return asked.answer;
  const answer = fetch("/api/curve/coins", { credentials: "omit" }).then(async (r) => {
    if (!r.ok) throw new Error(String(r.status));
    latest = { ...((await r.json()) as Omit<Answer, "at">), at: Date.now() };
    return latest;
  });
  const mine = { at: Date.now(), answer };
  asked = mine;
  // failed reads aren't shared
  answer.catch(() => {
    if (asked === mine) asked = null;
  });
  return answer;
}

// start cap of a new coin in $, in SOL until the rate is in (read once)
export function useStartCap() {
  const [rate, takeRate] = useRate();
  useEffect(() => {
    let live = true;
    void readCoins().then(
      (got) => live && takeRate(got.solUsd),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [takeRate]);
  return money(START_CAP, rate);
}

export function useCurveCoins(everyMs = 5000, enabled = true) {
  const [coins, setCoins] = useState<ApiCoin[] | null>(null);
  const [rate, takeRate] = useRate();
  const [skew, takeSkew] = useSkew();
  const [failed, setFailed] = useState(false);
  const take = useCallback(
    (got: Answer) => {
      setCoins(got.coins);
      takeRate(got.solUsd);
      takeSkew(got.now + (Date.now() - got.at) / 1000);
    },
    [takeRate, takeSkew],
  );
  const load = useCallback(async () => {
    try {
      take(await readCoins());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [take]);
  // show the last list this page read until the next one is in
  useEffect(() => {
    if (enabled && latest) take(latest);
  }, [enabled, take]);
  usePoll(load, everyMs, [load], enabled);
  return { coins, rate, skew, failed, reload: load };
}
// a page's state for that list: stale keeps the last one up while the polls fail
export const listState = (coins: ApiCoin[] | null, failed: boolean) => (coins === null ? (failed ? "error" : "loading") : failed ? "stale" : "live");

// SOL out for selling `tokens` at r, before relay fees. 0 when the curve can't take it
export const sellsFor = (r: Reserves, tokens: bigint) => {
  try {
    return ring.quoteSell(r, tokens).solOut;
  } catch {
    return 0n;
  }
};
// always 4…4, F.shortAddress keeps short strings whole
export const cutAddress = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
// the pages' copy buttons. a browser that won't let us write the clipboard just doesnt copy
export const copyText = (v: string) => void navigator.clipboard?.writeText(v).catch(() => {});
// PayTerms.every, in minutes
export const everyText = (minutes: number) => (minutes === 60 ? "hour" : `${minutes} minutes`);

// the status line under a card's buttons, href links the action's tx
export type ActionStatus = { tone: "busy" | "done" | "failed"; text: string; href: string | null } | null;
// one action on a rewards card: busy on key + its status, the action's own end status (or the error's), then done()
// runs wether it landed or not
export async function runAction(
  o: { setBusy: (key: string | null) => void; setStatus: (s: ActionStatus) => void; done: () => void },
  key: string,
  text: string,
  work: () => Promise<NonNullable<ActionStatus>>,
) {
  o.setBusy(key);
  o.setStatus({ tone: "busy", text, href: null });
  try {
    o.setStatus(await work());
  } catch (e) {
    o.setStatus({ tone: "failed", text: errorText(e), href: null });
  } finally {
    o.setBusy(null);
    o.done();
  }
}
