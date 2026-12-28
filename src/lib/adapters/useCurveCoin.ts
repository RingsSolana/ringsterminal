"use client";
// One coin's page: public trades from the server, reserves straight from the chain for prices and quotes, and buys
// and sells out of the member's ring through the relay.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { address, type Address } from "@solana/kit";
import { TIMEFRAMES, candles, joined, type Candle } from "@/lib/curve/candles";
import * as ring from "@/lib/curve/ring.mjs";
import type { Reserves } from "@/lib/curve/ring.mjs";
import * as pairs from "@/lib/curve/pairs.mjs";
import type { Pool } from "@/lib/curve/pairs.mjs";
import type { OpeningNow } from "@/components/terminal/Opening";
import type { PnlData } from "@/components/terminal/PnlCard";
import type { CoinPage as Served, Trade } from "@/server/curve";
import { beforeBuy, beforeSell, curveConfig, curveSdk, readCoin, readPairPool, type MemberRing, type PieceUpdate, type PiecesResult, type RingTrade } from "@/lib/curve/member";
import { SOL_MINT } from "@/core/chain";
import { clockText, feeText, spanText } from "@/lib/curve/opening";
import { feeProps, feeSplit, openingTo, rewardsTo } from "@/lib/curve/fees";
import { useRing } from "@/lib/curve/useRing";
import * as F from "@/lib/format";
import { baseOf, heldText, lamportsOf, partOf, TOKEN } from "@/lib/curve/amounts";
import { useInUse, usePoll } from "@/lib/hooks";
import { useRingInstantButtons } from "@/components/terminal/InstantTrade";
import { solscanTx } from "@/lib/network";
import { copyText, inUnit, quoteOf, sellsFor, solOf, solShort, unitMoney, unitOf, unitText, useRate, useSkew, type ApiCoin, type Unit } from "./shared";
import { useCurveRewards, type CoinPayout, type PayTerms } from "./useCurveRewards";

// what /api/curve/coins/<mint> answers; redirect, payouts and pays only when the rewards go to someone else
type CoinPage = Served & { coin: ApiCoin; payouts?: CoinPayout[]; pays?: PayTerms };
type Side = "buy" | "sell";
type Tx = {
  state: "idle" | "proving" | "sending" | "done" | "partial" | "failed";
  summary: string;
  error: string | null;
  pieces: { n: number; state: PieceUpdate["state"]; text: string; href: string | null }[];
};

const IDLE: Tx = { state: "idle", summary: "", error: null, pieces: [] };

const tokensText = (base: bigint | string) => F.compact(Number(base) / TOKEN);
// side panel presets go by the start cap, small for a devnet coin (it starts at a hundredth)
const sidePresets = (small: boolean) => ({ buy: small ? ["0.01", "0.05", "0.1"] : ["0.1", "0.5", "1"], sell: ["25%", "50%", "100%"] });
// percent -> bps, capped at 50%. 0 or junk counts as 1%
const slipBps = (pct: number) => BigInt(Math.round(Math.max(0, Math.min(50, pct || 1)) * 100));
const pctBps = (slippage: string) => slipBps(Number(slippage.replace("%", "")));
// the instant panel's sizes: SOL rounded to lamports, a % sell to the hundredth of a percent (100 at most)
const panelLamports = (sol: number) => BigInt(Math.round(sol * 1e9));
const panelPart = (have: bigint, pct: number) => (have * BigInt(Math.round(Math.min(100, pct) * 100))) / 10_000n;
// what a side panel % preset puts in the amount field, whole percents of `have`
const presetText = (have: bigint, pct: number) => String(Number((have * BigInt(Math.round(pct))) / 100n) / TOKEN);
const lastSlot = (res: PiecesResult) => res.landed.reduce((m, l) => Math.max(m, l.slot), 0) || undefined;
const them = (n: number) => (n === 1 ? "it" : "them");
// says "nothing was spent" once, unless the message already does
const unspentText = (message: string) => (/nothing was spent/i.test(message) ? message : `Nothing was spent: ${message}`);

// a trade's pieces so far, in a few words
function progressOf(states: (PieceUpdate["state"] | undefined)[]) {
  const n = states.length;
  const count = (s: PieceUpdate["state"]) => states.filter((x) => x === s).length;
  const asked = count("unknown");
  if (asked) return n > 1 ? `${count("landed")} of ${n} landed; checking ${asked === 1 ? "one" : asked} with the chain…` : "Sent; checking with the chain whether it landed…";
  if (count("landed")) return `${count("landed")} of ${n} landed…`;
  // all refused means the trade is about to end, no new words for that moment
  if (count("sending") || (n && count("refused") === n)) return n > 1 ? `Sending ${n} pieces…` : "Sending…";
  return n > 1 ? `Proving ${n} pieces…` : "Proving…";
}

// the curve as the last piece left it, from the pieces' logs. undefined if any landed piece's logs had no curve
function curveAfter(res: PiecesResult, side: Side) {
  const ends = res.landed.flatMap((l) => (l.curve ? [{ slot: l.slot, curve: l.curve }] : []));
  if (!ends.length || ends.length < res.landed.length) return undefined;
  // same block: the last buy leaves the most SOL in the curve, the last sell the least
  return ends.reduce((a, b) => (b.slot !== a.slot ? (b.slot > a.slot ? b : a) : (b.curve.sol_reserve > a.curve.sol_reserve) === (side === "buy") ? b : a));
}

// what a buy's landed pieces really took from the ring (relay fees incl.), only when it's under 98% of `asked`:
// notes not worth their fee stay put, and the buy that fills the curve gets change back
function spentLess(member: MemberRing, mint: string, res: PiecesResult, asked: bigint) {
  const sigs = new Set(res.landed.map((l) => l.sig));
  const own = member.trades(mint).filter((t) => sigs.has(t.sig));
  const sol = own.reduce((s, t) => s + t.sol, 0n);
  return own.length === sigs.size && sol * 100n < asked * 98n ? `${F.sol(sol, 4)}; the rest stays in your ring` : null;
}

// a pair coin's bonding buy swaps all its SOL, what the curve didn't take is back in the ring in the pair coin
function pairBack(member: MemberRing, pairMint: Address, before: bigint, unit: Unit) {
  const back = member.held(pairMint) - before;
  return back > 0n ? `the ${unitText(back, unit)} it didn't need is in your ring` : null;
}

// a pair coin's hand ins paid in its pair coin, those count at what handInSol says that's worth now
function positionOf(own: RingTrade[], tokens: number, handInSol = (v: bigint) => v) {
  const sum = (buy: boolean) => own.reduce((s, t) => (t.buy === buy ? s + Number(t.handIn ? handInSol(t.sol) : t.sol) : s), 0) / 1e9;
  return { tokens, boughtSol: sum(true), soldSol: sum(false) };
}

const AVG_IN = "#4FD69C", AVG_OUT = "#FF7A6B";
// avg entry and exit as market caps of `supply` in the curve's coin (SOL or the pair coin), counted from the last
// time the ring sold out of the coin. less than 2% of what was bought left, or worth under a thousandth of that coin,
// counts as sold out
function averages(own: RingTrade[], supply: number, decimals: number) {
  let bought = { tokens: 0, sol: 0 }, sold = { tokens: 0, sol: 0 }, held = 0, out = false;
  for (const t of own) {
    const tokens = Number(t.tokens), sol = Number(t.curveSol);
    if (t.buy) {
      if (out) [bought, sold, held, out] = [{ tokens: 0, sol: 0 }, { tokens: 0, sol: 0 }, 0, false];
      bought.tokens += tokens;
      bought.sol += sol;
      held += tokens;
    } else {
      // handed in at the floor, not sold at the price
      if (!t.handIn) {
        sold.tokens += tokens;
        sold.sol += sol;
      }
      held = Math.max(0, held - tokens);
      out = held <= bought.tokens * 0.02 || (!t.handIn && (held * sol) / tokens < 10 ** (decimals - 3));
    }
  }
  const cap = (x: typeof bought) => (x.tokens > 0 ? ((x.sol / x.tokens) * supply) / 10 ** decimals : null);
  return { entry: cap(bought), exit: cap(sold) };
}

// B/S marks for the trader's own trades, one of each per candle (a trade in pieces would stack up). a trade older
// than the page's feed goes by its block time
function marksOf(own: RingTrade[], feed: Trade[], bars: Candle[], sec: number) {
  const times = new Map(feed.map((t) => [t.sig, t.time]));
  const shown = new Set(bars.map((k) => k.time));
  const seen = new Set<string>();
  return own.flatMap((t) => {
    if (t.handIn) return [];
    const time = times.get(t.sig) ?? t.time ?? 0;
    const at = Math.floor(time / sec) * sec;
    const k = `${at}:${t.buy}`;
    if (!shown.has(at) || seen.has(k)) return [];
    seen.add(k);
    return [{ t: time * 1000, side: t.buy ? "buy" : "sell", who: "you", sol: solOf(t.sol) }];
  });
}

export function useCurveCoin(mintText: string) {
  const { ring: member, state: ringState, version, touch } = useRing();
  const [data, setData] = useState<CoinPage | null>(null);
  const [rate, takeRate] = useRate();
  const [skew, takeSkew] = useSkew();
  const [status, setStatus] = useState<"loading" | "live" | "notFound" | "error" | "stale">("loading");
  const [reserves, setReserves] = useState<Reserves | null>(null);
  // a pair coin's pool: its trades swap through it, so its quotes and what its tokens are worth in SOL go by it
  const [pool, setPool] = useState<Pool | null>(null);
  const [side, setSide] = useState<Side>("buy");
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState("1%");
  const [timeframe, setTimeframe] = useState("15m");
  const sec = TIMEFRAMES[timeframe] ?? 900;
  // candles from the server, only for a coin with more trades than the page gets (null otherwise)
  const [served, setServed] = useState<{ mint: string; sec: number; bars: Candle[] } | null>(null);
  const latestChart = useRef({ sec, served });
  latestChart.current = { sec, served };
  const [tab, setTab] = useState<"trades" | "about">("trades");
  const [quote, setQuote] = useState<{ state: "idle" | "loading" | "ready" | "error"; value: Record<string, unknown> | null; error: string | null }>({ state: "idle", value: null, error: null });
  const [tx, setTx] = useState<Tx>(IDLE);
  // what each piece pays the relayer on top of the network cost, for the About tab
  const [proofFee, setProofFee] = useState<bigint | null>(null);
  useEffect(() => {
    void curveConfig()
      .then((c) => setProofFee(BigInt(c.proofFee ?? "0")))
      .catch(() => {});
  }, []);
  // a piece's whole relay fee. a sell that brings in no more than that can't go out
  const [relayFee, setRelayFee] = useState(0n);
  useEffect(() => void member?.w.tradeFee().then(setRelayFee, () => {}), [member]);
  const retry = useRef<{ side: Side; amount: bigint } | null>(null);
  const mint = useMemo(() => {
    try {
      return address(mintText);
    } catch {
      return null;
    }
  }, [mintText]);

  // newest slot wins: a poll started before a trade can answer after the read that comes after it
  const seen = useRef<{ mint: string | null; slot: number }>({ mint: null, slot: 0 });
  const readCurve = useCallback(
    async (minSlot?: number) => {
      if (!mint) return;
      const sdk = await curveSdk();
      const read = await readCoin(sdk, mint, minSlot);
      if (seen.current.mint !== mint || read.slot >= seen.current.slot) {
        seen.current = { mint, slot: read.slot };
        setReserves(read.r);
      }
      if (read.r.pair) void readPairPool(sdk, read.r.pair.mint).then(setPool, () => {});
    },
    [mint],
  );
  const load = useCallback(async () => {
    if (!mint) return setStatus("notFound");
    try {
      const { sec, served: had } = latestChart.current;
      const held = had?.mint === mint && had.sec === sec ? had.bars : [];
      const r = await fetch(`/api/curve/coins/${mint}?tf=${sec}&since=${held.at(-1)?.time ?? 0}`, { credentials: "omit" });
      if (r.status === 404) return setStatus("notFound");
      if (!r.ok) throw new Error(String(r.status));
      const got = (await r.json()) as CoinPage;
      setData(got);
      if (!got.candles) setServed(null);
      else if (sec === latestChart.current.sec || latestChart.current.served?.mint !== mint) setServed({ mint, sec, bars: joined(held, got.candles) });
      takeRate(got.solUsd);
      takeSkew(got.now);
      await readCurve();
      setStatus("live");
    } catch {
      setStatus((s) => (s === "live" || s === "stale" ? "stale" : "error"));
    }
  }, [mint, readCurve, takeRate, takeSkew]);
  usePoll(load, 5000, [load]);
  // another timeframe of server candles is asked for right away; the chart shown stays up until it's in
  const behind = !!served && served.sec !== sec;
  useEffect(() => {
    if (behind) void load();
  }, [behind, sec, load]);
  // keep the prover's enclave checked while the page is visible, so a trade doesn't wait on it
  usePoll(
    () => {
      if (document.visibilityState === "visible") member?.warm();
    },
    60_000,
    [member],
  );
  useEffect(() => {
    if (!member) return;
    const back = () => {
      if (document.visibilityState === "visible") member.warm();
    };
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, [member]);
  // a trade answered at "processed" that didn't land after all: say so in the status box, unless another trade is on
  useEffect(() => {
    if (!member) return;
    member.onUndone = (what) => {
      if (what.mint !== mintText) return;
      const error = `Your ${what.kind === "handIn" ? "hand in" : what.kind === "sell" ? "sell" : "buy"} didn't land after all. Nothing was spent on it.`;
      setTx((t) => (t.state === "proving" || t.state === "sending" ? t : { ...IDLE, state: "failed", error }));
    };
    return () => {
      member.onUndone = undefined;
    };
  }, [member, mintText]);

  // after a trade: the curve first (the new holding valued on the old reserves reads as a loss), from its logs or
  // read at its slot. then the balances, and the trade list again once it's confirmed since the server's history only
  // has it from then on
  const refreshAfterTrade = useCallback(
    async (res: PiecesResult, side: Side) => {
      const end = curveAfter(res, side);
      if (!end) await Promise.race([readCurve(lastSlot(res)).catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
      else if (mint && seen.current.mint === mint && end.slot >= seen.current.slot) {
        seen.current = { mint, slot: end.slot };
        setReserves((r) => (r ? { ...r, ...end.curve } : r));
      }
      touch();
      void load();
      setTimeout(() => void load(), 2_500);
    },
    [mint, readCurve, touch, load],
  );

  // staked: the ring's tokens sitting in its stakes, locked: in its open loans. both still its own as far as P&L goes
  const balance = useMemo(() => {
    void version;
    if (!member || !mint) return { sol: 0n, tokens: 0n, staked: 0n, locked: 0n };
    const open = ringState === "open";
    const staked = open ? member.rewardsOf(mint).stakes.reduce((a, s) => a + s.tokens, 0n) : 0n;
    const locked = open ? member.loansOf(mint).reduce((a, l) => a + l.tokens, 0n) : 0n;
    return { sol: member.sol(), tokens: member.held(mint), staked, locked };
  }, [member, mint, version, ringState]);
  // read along with the balance, not per landed piece: a half done trade would read as a loss
  const own = useMemo(() => {
    void version;
    return member && ringState === "open" ? member.trades(mintText) : [];
  }, [member, ringState, mintText, version]);
  const pairMint = reserves?.pair?.mint ?? null;
  const unit = useMemo(() => unitOf(data?.coin.pair, rate), [data?.coin.pair, rate]);
  // under 1 SOL, or 1,000 of a pair coin
  const small = !data || inUnit(data.coin.startCap, unit) < (data.coin.pair ? 1_000 : 1);

  // the buttons on screen get proved ahead of a click while the page is in use: the instant panel's first, then the
  // side panel's, each sized the way its click trades. sells only while the ring holds the coin, 100% first
  const inUse = useInUse(600_000);
  const panel = useRingInstantButtons();
  const loaded = (status === "live" || status === "stale") && !!reserves && data?.coin.mint === mintText;
  const ahead = useMemo(() => {
    if (!member || !mint || ringState !== "open" || !loaded) return null;
    const presets = sidePresets(small);
    const add = (list: bigint[], v: bigint) => {
      if (v > 0n && !list.includes(v)) list.push(v);
    };
    const buys: bigint[] = [];
    for (const a of panel.buy) if (a > 0) add(buys, panelLamports(a));
    for (const v of presets.buy) add(buys, lamportsOf(v));
    const have = balance.tokens;
    const sells: { pct: number; base: bigint }[] = [];
    if (have > 0n) {
      for (const pct of panel.sell) {
        if (!(pct > 0)) continue;
        const base = panelPart(have, pct);
        sells.push({ pct, base: base > have ? have : base });
      }
      for (const v of presets.sell) {
        const pct = Number(v.slice(0, -1));
        sells.push({ pct, base: baseOf(presetText(have, pct)) });
      }
    }
    const order = [...sells.filter((s) => s.pct >= 100), ...sells.filter((s) => s.pct < 100)];
    const out: bigint[] = [];
    for (const s of order) add(out, s.base);
    return { mint, buys, sells: out };
  }, [member, mint, ringState, loaded, small, panel, balance]);
  useEffect(() => {
    member?.keepAhead(ahead && { ...ahead, reserves }, inUse);
  }, [member, ahead, reserves, inUse]);
  useEffect(() => () => member?.keepAhead(null), [member]);

  // the curve as a trade would find it, priced again every second while the opening fee falls. a pool has its own fee
  const opens = reserves?.bonded ? undefined : reserves?.opening;
  const opensUntil = opens && reserves ? Number(reserves.created_at) + opens.seconds : 0;
  const clock = Math.min(Math.floor(Date.now() / 1000 + skew), opensUntil);
  const falling = clock < opensUntil;
  const [, tick] = useState(0);
  useEffect(() => {
    if (!falling) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [falling]);
  const curve = useMemo(() => reserves && ring.tradingAt(reserves, clock), [reserves, clock]);

  // quote for what's typed: the pieces it goes out in, their relay fees and the curve's price. the same amount quoted
  // again on a newer curve keeps its old quote untill the new one is there
  const quoted = useRef("");
  useEffect(() => {
    let live = true;
    const base = side === "buy" ? lamportsOf(amount) : partOf(amount, balance.tokens);
    // a pair coin's wait for its pool
    if (!reserves || !curve || base === 0n || (pairMint && !pool)) {
      quoted.current = "";
      setQuote({ state: "idle", value: null, error: null });
      return;
    }
    const ask = `${side} ${amount} ${slippage}`;
    if (quoted.current !== ask) setQuote((q) => ({ ...q, state: "loading" }));
    quoted.current = ask;
    (async () => {
      const asset = side === "buy" ? SOL_MINT : (mint as Address);
      // throws when the ring can't pay, which ends up as the quote's error
      member?.assertCanPay(asset, base);
      const pieces = member
        ? await member.pieces(asset, base, reserves)
        : { count: 1, relayFees: (await ring.relayCost(await curveSdk())) + BigInt((await curveConfig()).proofFee ?? "0"), amount: base };
      const slip = pctBps(slippage);
      const capBefore = solOf(ring.marketCap(curve));
      // the min shown is the min sent: by the ring's chain clock, or the server's when there's no ring
      const sentAt = member ? member.chainNow() : Math.floor(Date.now() / 1000 + skew);
      // a pair coin's SOL swaps into its pair coin and buys with that, a sell's pair coin swaps back
      const swap = (buy: boolean, v: bigint) => (pool && pairMint ? pairs.quotePool(pool, buy ? ring.NATIVE_MINT : pairMint, v) : v);
      if (side === "buy") {
        const spend = pieces.amount - pieces.relayFees;
        if (spend <= 0n) throw new Error("Too small to cover the relay fee.");
        const into = swap(true, spend);
        const q = ring.quoteBuy(curve, into);
        const capAfter = solOf(ring.marketCap(ring.afterBuy(curve, q)));
        const least = ring.quoteBuy(beforeBuy(reserves, sentAt), into).tokensOut;
        return {
          out: `${tokensText(q.tokensOut)} tokens`,
          min: `${tokensText((least * (10_000n - slip)) / 10_000n)} tokens`,
          fee: unitText(q.fee, unit),
          relayFee: F.sol(pieces.relayFees),
          pieces: Math.max(1, pieces.count),
          impact: `${((capAfter / capBefore - 1) * 100).toFixed(2)}%`,
          impactWarn: capAfter / capBefore - 1 > 0.05,
        };
      }
      // quoted on what really goes out: sellPlan cuts a sale of less than everything to 3 significant figures
      const q = ring.quoteSell(curve, pieces.amount);
      const out = swap(false, q.solOut) - pieces.relayFees;
      if (out <= 0n) throw new Error("Too small to cover the relay fee.");
      const capAfter = solOf(ring.marketCap(ring.afterSell(curve, q)));
      const least = swap(false, ring.quoteSell(beforeSell(reserves, sentAt), pieces.amount).solOut) - pieces.relayFees;
      return {
        out: F.sol(out),
        min: F.sol(((least > 0n ? least : 0n) * (10_000n - slip)) / 10_000n),
        fee: unitText(q.fee, unit),
        relayFee: F.sol(pieces.relayFees),
        pieces: Math.max(1, pieces.count),
        impact: `${((capAfter / capBefore - 1) * 100).toFixed(2)}%`,
        impactWarn: capBefore / capAfter - 1 > 0.05,
      };
    })().then(
      (value) => live && setQuote({ state: "ready", value, error: null }),
      (e) => live && setQuote({ state: "error", value: null, error: (e as Error).message }),
    );
    return () => {
      live = false;
    };
  }, [amount, side, slippage, reserves, curve, skew, member, mint, version, balance.tokens, pool, pairMint, unit]);

  const trade = useCallback(
    async (s: Side, base: bigint) => {
      if (!member || !mint || base === 0n) return;
      const tk = data ? `$${data.coin.symbol}` : "tokens";
      const text = s === "buy" ? `Bought ${tk}` : `Sold ${tk}`;
      const pieces: Tx["pieces"] = [];
      // a piece proved ahead can report before the ones in front of it, those slots stay empty until they do
      const show = (state: Tx["state"], summary: string, error: string | null = null) => setTx({ state, summary, error, pieces: pieces.filter(Boolean) });
      const onPiece = (u: PieceUpdate) => {
        const words = { proving: "Proving", sending: "Sending", landed: "Landed", refused: u.error?.message ?? "Refused", unknown: "Sent; its answer was lost, so the chain is checked" } as const;
        pieces[u.n] = { n: u.n + 1, state: u.state, text: words[u.state], href: u.sig ? solscanTx(u.sig) : null };
        show(u.state === "proving" ? "proving" : "sending", progressOf(pieces.map((p) => p?.state)).replace(/…$/, ""));
      };
      retry.current = null;
      show("proving", "Proving the payment");
      try {
        const slip = pctBps(slippage);
        const before = s === "buy" && pairMint ? member.held(pairMint) : null;
        const res: PiecesResult = s === "buy" ? await member.buy(mint, base, slip, text, onPiece) : await member.sell(mint, base, slip, text, onPiece, reserves ?? undefined);
        // resent pieces can be fewer than the ones they replace; drop the slots that would never finish
        pieces.splice(0, Infinity, ...pieces.filter((p) => p && p.state !== "proving" && p.state !== "sending"));
        await refreshAfterTrade(res, s);
        const { landed, refused, unknown } = res;
        if (!refused.length && !unknown.length) {
          setAmount("");
          const less = s === "buy" ? spentLess(member, mint, res, base) : null;
          const back = before === null ? null : pairBack(member, pairMint!, before, unit);
          return show("done", `${s === "buy" ? "Bought" : "Sold"} in ${landed.length} ${landed.length === 1 ? "trade" : "pieces"}${less ? ` with ${less}` : ""}${back ? `; ${back}` : ""}`);
        }
        if (refused.length) retry.current = { side: s, amount: refused.reduce((sum, f) => sum + f.amount, 0n) };
        if (!landed.length && !unknown.length) return show("failed", "Nothing was spent.", refused[0].error.message);
        // an unknown piece is never called unspent, even after minutes. a rescan of the ring shows where it ended up
        const parts = [`${landed.length} landed`];
        if (refused.length) parts.push(`${refused.length} refused: nothing was spent on ${them(refused.length)}`);
        if (unknown.length) parts.push(`${unknown.length} not confirmed yet: rescan your ring later to see ${them(unknown.length)}`);
        show("partial", `${parts.join("; ")}.`, refused[0]?.error.message ?? null);
      } catch (e) {
        show("failed", "Nothing was spent.", (e as Error).message);
      }
    },
    [member, mint, data, slippage, refreshAfterTrade, reserves, pairMint, unit],
  );

  // the floating instant panel's trade: its preset's slippage, and the page's status box is left alone. anything
  // that didn't land throws, the panel shows that as its note
  const instant = useCallback(
    async (t: { side: Side; amount: number; pct?: number; settings: { slip: number }; progress?: (text: string) => void }) => {
      if (!member || !mint) throw new Error("Open your ring to trade.");
      const asset = t.side === "buy" ? SOL_MINT : mint;
      const have = member.held(asset);
      let base: bigint;
      if (t.side === "buy") base = panelLamports(t.amount);
      else if (t.pct !== undefined) base = panelPart(have, t.pct);
      else base = BigInt(Math.floor(t.amount * TOKEN));
      if (t.side === "sell" && base > have) base = have;
      if (base <= 0n) throw new Error("Nothing to trade.");
      member.assertCanPay(asset, base);
      const tk = data ? `$${data.coin.symbol}` : "tokens";
      const slip = slipBps(t.settings.slip);
      const states: PieceUpdate["state"][] = [];
      const onPiece = (u: PieceUpdate) => {
        states[u.n] = u.state;
        t.progress?.(progressOf(states));
      };
      const before = t.side === "buy" && pairMint ? member.held(pairMint) : null;
      const res = t.side === "buy" ? await member.buy(mint, base, slip, `Bought ${tk}`, onPiece) : await member.sell(mint, base, slip, `Sold ${tk}`, onPiece, reserves ?? undefined);
      await refreshAfterTrade(res, t.side);
      const { landed, refused, unknown } = res;
      if (!refused.length && !unknown.length) {
        const less = t.side === "buy" ? spentLess(member, mint, res, base) : null;
        const back = before === null ? null : pairBack(member, pairMint!, before, unit);
        return { signature: landed[0]?.sig, ...(less ? { note: `Bought with ${less}` } : back ? { note: back[0].toUpperCase() + back.slice(1) } : {}) };
      }
      const all = landed.length + refused.length + unknown.length;
      if (!landed.length && !unknown.length) throw new Error(unspentText(refused[0].error.message));
      if (all === 1) throw new Error("Not confirmed yet: rescan your ring later to see whether it landed.");
      const parts = [`${landed.length} of ${all} pieces landed`];
      if (refused.length) parts.push(`nothing was spent on ${refused.length} (${refused[0].error.message})`);
      if (unknown.length) parts.push(`${unknown.length} not confirmed yet: rescan your ring later`);
      throw new Error(parts.join("; "));
    },
    [member, mint, data, refreshAfterTrade, reserves, pairMint, unit],
  );

  // the curve's figures in $, in SOL while there's no rate (a pair coin's always are in $)
  const toShown = useCallback((v: number) => (unit.usd ? v * unit.usd : v), [unit]);

  const page = useMemo(() => {
    const c = data?.coin;
    const trades = data?.trades ?? [];
    const now = Date.now();
    const supply = c ? BigInt(c.supply) : ring.TOTAL_SUPPLY;
    // caps and prices in the curve's coin, SOL or the pair coin
    const cap = reserves ? inUnit(ring.marketCap(reserves, supply), unit) : c ? inUnit(c.marketCap, unit) : 0;
    const price = cap / (Number(supply) / TOKEN);
    const caps = reserves && c ? { start: BigInt(c.startCap), end: ring.endCap(reserves, BigInt(c.startCap)) } : null;
    const dayAgo = now / 1000 - 86_400;
    const young = c ? c.created > dayAgo : true;
    const change = c ? (cap / inUnit(c.dayAgoCap, unit) - 1) * 100 : 0;
    const links = c?.meta
      ? [
          ...(c.meta.website ? [{ label: "Website", href: c.meta.website }] : []),
          ...(c.meta.x ? [{ label: "X", href: c.meta.x }] : []),
          ...(c.meta.telegram ? [{ label: "Telegram", href: c.meta.telegram }] : []),
        ]
      : [];
    const parked = balance.staked + balance.locked;
    const tokens = Number(balance.tokens + parked) / TOKEN;
    const { sec: barSec, bars } = served ?? { sec, bars: candles([...trades].reverse(), sec, c?.startCap ?? "0", Infinity, unit.decimals) };
    const avg = averages(own, Number(supply), unit.decimals);
    const inCap = (v: number) => (unit.usd ? F.usd(v * unit.usd) : `${F.compact(v)} SOL`);
    // in SOL, a pair coin's sell swaps its pair coin back
    const worth = (n: bigint) => {
      const got = curve && n > 0n ? sellsFor(curve, n) : 0n;
      return !pairMint ? got : pool && got > 0n ? pairs.quotePool(pool, pairMint, got) : 0n;
    };
    const tokensValue = worth(balance.tokens + parked), freeValue = worth(balance.tokens);
    const position = member && ringState === "open" ? positionOf(own, tokens, pool && pairMint ? (v) => pairs.inSol(pool, pairMint, v) : undefined) : null;
    const holdingSol = solOf(tokensValue);
    // SOL a token: a pair coin's price at what its pool gives for the pair coin now
    const solPrice = !pairMint ? price : pool ? (price * 10 ** unit.decimals * pairs.solPerUnit(pool, pairMint)) / 1e9 : 0;
    // where it left its curve: a SOL coin's cap then isn't known in $ here, a pair coin's is
    const past = (v: bigint) => (c?.pair ? unitMoney(v, unit) : solShort(v));
    // P&L for the header, the holding and the share card. needs the curve read first, or the holding counts as nothing
    const pnl: PnlData | null =
      member && c && reserves && (!pairMint || pool) && position && position.boughtSol > 0
        ? {
            mint: mintText, tk: c.symbol, name: c.name, img: c.image, bought: position.boughtSol, sold: position.soldSol, holdingSol,
            pnlSol: position.soldSol + holdingSol - position.boughtSol, solUsd: rate ?? 0, priv: true, typed: true, devnet: member.cfg.network === "devnet",
          }
        : null;
    return {
      pnl,
      state: status,
      phase: c?.bonded ? "pool" : "curve",
      pool: c?.bonded
        ? {
            since: c.bondedAt ? F.day(c.bondedAt) : null,
            leftAt: caps ? past(caps.end) : null,
            burnedPct: (Number(ring.TOTAL_SUPPLY - supply) / Number(ring.TOTAL_SUPPLY)) * 100,
            boost: c.boost && { spent: inUnit(c.boost.spent, unit), total: inUnit(c.boost.total, unit), ends: c.boost.ends, over: c.boost.over },
            unit: unit.symbol,
          }
        : null,
      startTab: tab,
      token: {
        mint: mintText,
        tk: c ? `$${c.symbol}` : "",
        name: c?.name ?? "",
        img: c?.image ?? null,
        quote: c ? quoteOf(c.pair) : null,
        description: c?.meta?.description ?? "",
        links,
        age: c ? F.ago(c.created, now) : "",
      },
      pct: c ? (c.bonded ? 100 : c.progressBps / 100) : 0,
      inCurve: reserves ? unitText(reserves.sol_reserve, unit, 2) : "",
      target: caps ? `${c?.bonded ? past(caps.end) : unitMoney(caps.end, unit)} market cap` : "—",
      startCap: caps ? unitMoney(caps.start, unit) : "—",
      curveRange: caps ? (unit.usd ? `${unitMoney(caps.start, unit)} → ${unitMoney(caps.end, unit)} market cap` : `${F.compact(solOf(caps.start))} → ${F.compact(solOf(caps.end))} SOL market cap`) : "—",
      mcap: inCap(cap),
      mcapUsd: rate && !c?.pair ? `${F.compact(cap)} SOL` : null, // the design's small second figure, SOL next to the $
      price: unit.usd ? `$${F.price(price * unit.usd)}` : `${F.price(price)} SOL`,
      change: young ? "" : F.pct(change),
      changeDir: young ? "new" : change >= 0 ? "up" : "down",
      vol: c ? unitMoney(c.volume24h, unit) : "",
      tradesCount: c?.trades ?? 0,
      capUnit: unit.usd ? "USD" : "SOL",
      candles: unit.usd ? bars.map((k) => ({ ...k, open: toShown(k.open), high: toShown(k.high), low: toShown(k.low), close: toShown(k.close), volume: toShown(k.volume) })) : bars,
      timeframe,
      chartState: status === "loading" ? "loading" : trades.length ? "ready" : "empty",
      trades: trades.map((t) => ({
        time: F.clock(t.time),
        ago: `${F.ago(t.time, now)} ago`,
        side: t.boost ? "boost" : t.buy ? "buy" : "sell",
        // a pair coin's boosts have no SOL side
        sol: t.swapSol ? F.sol(t.swapSol, 4) : unitText(t.sol, unit, 4),
        tokens: tokensText(t.tokens),
        mcap: unitMoney(t.marketCap, unit),
        href: solscanTx(t.sig),
      })),
      side,
      ringState: ringState === "opening" ? "opening" : ringState !== "open" ? "locked" : balance.sol === 0n && balance.tokens === 0n ? "empty" : "ready",
      // tokens includes the staked ones, free is what a sell can take
      balance: {
        sol: F.sol(balance.sol, 4), tokens: heldText(balance.tokens + parked), free: heldText(balance.tokens),
        staked: balance.staked > 0n ? heldText(balance.staked) : null, tokensValue: F.sol(tokensValue, 4),
      },
      presets: sidePresets(small),
      amount,
      quote: quote.value,
      quoteState: quote.state,
      quoteError: quote.error,
      slippage,
      tx,
      onSide: (s: Side) => {
        setSide(s);
        setAmount("");
        setTx(IDLE);
      },
      onAmount: (_s: Side, v: string) => setAmount(String(v)),
      onPreset: (v: string) => {
        if (!v.endsWith("%")) return setAmount(v);
        setAmount(presetText(balance.tokens, Number(v.slice(0, -1))));
      },
      onSlippage: (v: string) => setSlippage(String(v).endsWith("%") ? String(v) : `${v}%`),
      onTrade: (s: Side, v: string) => void trade(s, s === "buy" ? lamportsOf(String(v)) : partOf(String(v), balance.tokens)),
      onRetryPieces: () => {
        const r = retry.current;
        if (r) void trade(r.side, r.amount);
      },
      onTimeframe: (tf: string) => setTimeframe(tf),
      onTab: (t: "trades" | "about") => setTab(t),
      onRetry: () => void load(),
      onCopy: copyText,
      instant: {
        mint: mintText,
        tk: c ? `$${c.symbol}` : "",
        keyBalance: solOf(balance.sol),
        priceSol: solPrice,
        holdingSol,
        position,
        staked: Number(balance.staked) / TOKEN,
        locked: Number(balance.locked) / TOKEN,
        freeSol: solOf(freeValue),
        // what's left outside the stakes and loans can be too little for a sell's relay fee
        allStaked: !!curve && parked > 0n && freeValue <= relayFee,
        onTrade: member && mint && ringState === "open" ? instant : undefined,
        offText: ringState === "opening" ? "Your ring is opening" : "Open your ring to trade",
      },
      // for TerminalChart: market caps in the curve's coin shown through toShown, the trader's own trades as B / S marks, avg
      // entry and exit as dashed lines and a rocket on each boost buy
      chart: {
        tv: toShown,
        unit: unit.usd ? "mc-usd" : "mc-sol",
        prefix: unit.usd ? "$" : "",
        lines: [
          ...(avg.entry ? [{ price: avg.entry, title: "Avg entry", tag: `Avg entry ${inCap(avg.entry)}`, color: AVG_IN }] : []),
          ...(avg.exit ? [{ price: avg.exit, title: "Avg exit", tag: `Avg exit ${inCap(avg.exit)}`, color: AVG_OUT }] : []),
        ],
        candles: bars.map((k) => ({ t: k.time * 1000, o: k.open, h: k.high, l: k.low, c: k.close, v: k.volume })),
        sec: barSec,
        marks: marksOf(own, trades, bars, barSec),
        boosts: bars.flatMap((k) => Array<number>(k.boosts).fill(k.time * 1000)),
      },
    };
  }, [data, rate, unit, toShown, status, reserves, curve, pool, pairMint, small, balance, own, side, amount, slippage, timeframe, sec, served, tab, quote, tx, ringState, mintText, mint, member, trade, instant, load, relayFee]);

  const redirect = data?.coin.redirect ?? null;
  const paidIn = data?.coin.pair;
  const pair = useMemo(() => (paidIn && pairMint ? { unit, mint: pairMint, pool, payoutMin: BigInt(paidIn.payoutMin) } : null), [paidIn, pairMint, unit, pool]);
  const rewards = useCurveRewards({
    mint, member, open: ringState === "open", reserves, symbol: data?.coin.symbol ?? "", held: balance.tokens, version,
    redirect, payouts: data?.payouts, terms: data?.pays ?? null, pair,
    now: () => (member ? member.chainNow() : Math.floor(Date.now() / 1000 + skew)),
    after: () => {
      touch();
      void readCurve().catch(() => {});
    },
  });

  // the coin's own fee, off the chain: the platform's plus the rewards part if it has one (older coins can be at 1%)
  const base = reserves?.fee_bps;
  const baseText = base ? feeText(base) : "";
  const to = rewardsTo(reserves?.rewards?.kind);
  const split = base ? feeSplit(base, to, redirect) : "";
  const opening: OpeningNow | null = opens && curve && base && falling ? { feeBps: curve.fee_bps, baseBps: base, left: opensUntil - clock, seconds: opens.seconds } : null;
  const openingText = opening && { fee: feeText(opening.feeBps), left: clockText(opening.left) };
  const share = `${baseText} of each trade: ${split}.`;
  const usual = base ? `The fee: ${share}` : undefined;
  const extra = `the extra to ${openingTo(to, redirect)}`;
  const pooled = page.phase === "pool";
  // caps, and so page.target, are known once the curve and the coin are both in
  const until = reserves && data?.coin ? ` until ${page.target}` : "";
  return {
    ...page,
    rewards,
    ...(openingText
      ? { opening, feeNow: openingText.fee, feeTitle: `The opening fee of a new coin, on buys and sells, ${extra}: ${baseText} in ${openingText.left}, or once it reaches its pool. Then ${share}` }
      : { opening: null, feeNow: baseText || undefined, feeTitle: usual }),
    feeAbout: base ? `${baseText} a trade: ${split}${opens ? ` · up to ${feeText(opens.feeBps)} in the first ${spanText(opens.seconds)} on the curve, ${extra}` : ""}` : undefined,
    feeCard: base ? { ...feeProps(base, to, base, redirect), place: pooled ? "In its pool" : "On its curve", earns: unit.symbol } : null,
    whereAbout: `Only on Rings: ${pooled ? `in its own pool${page.pool?.since ? `, since ${page.pool.since}` : ""}` : `on its curve${until}, then in its own pool`}`,
    relayAbout: proofFee === null ? undefined : `the network cost${proofFee ? ` and ${F.sol(proofFee)}` : " alone"}, to the Rings relayer; at most 0.001 SOL`,
    instant: { ...page.instant, tradeFee: openingText ? `${openingText.fee} fee, ${baseText} in ${openingText.left}` : undefined, feeBps: curve?.fee_bps },
  };
}
