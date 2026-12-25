"use client";
// Rewards card on a coin page (RingsCurveDeskRewards; its fee half comes from useCurveCoin's feeCard).
// holders coin: the member's stakes as the chain has them, stake more / unstake. creator coin: claim when the rewards
// are this ring's, otherwise who gets them and what Rings sent so far. floor coin: the floor and handing in.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Address } from "@solana/kit";
import * as ring from "@/lib/curve/ring.mjs";
import type { Floor, Reserves, StakeAccount } from "@/lib/curve/ring.mjs";
import * as pairs from "@/lib/curve/pairs.mjs";
import type { Pool } from "@/lib/curve/pairs.mjs";
import { beforeSell, CLAIM_FLOOR, curveSdk, errorText, readFloor, type MemberRing } from "@/lib/curve/member";
import { KEY_SEND_FEE } from "@/lib/curve/relay";
import { usePoll } from "@/lib/hooks";
import * as F from "@/lib/format";
import { heldText, partOf } from "@/lib/curve/amounts";
import { claimHref } from "@/lib/curve/links";
import { feeText } from "@/lib/curve/opening";
import { profileHref, redirectWords, type RedirectPaid } from "@/lib/curve/redirect";
import { solscanAccount, solscanTx } from "@/lib/network";
import { cutAddress, everyText, sellsFor, SOL_UNIT, unitText, type Unit } from "./shared";

const TOKEN = 1e6;
// a payout of a redirected coin, as /api/curve/coins/<mint> sends it
export type CoinPayout = { at: string; amount: string; wallet: string; sig: string | null; state: "sending" | "sent" };
// min: least payout to a wallet, every: minutes between payouts, claimMin: least an account can claim (lamports)
export type PayTerms = { min: string; every: number; claimMin: string };
type RedirectPanel = {
  kind: RedirectPaid["kind"];
  avatar: string | null;
  words: string;
  href: string;
  about: string;
  stats: { label: string; value: string }[];
  claim: { text: string; href: string } | null;
  payouts: { key: string; at: string; ago: string; amount: string; to: string; href: string | null; state: "sent" | "sending" }[];
  payoutsNote: string | null;
};

// panel for a coin whose rewards go to `to`; held = what waits for them in u, null while unknown. part = the coin's
// share of every trade, its 0.7% plus any extra fee. min = the least a wallet gets sent, null while unknown
function redirectPanel(to: RedirectPaid, held: bigint | null, payouts: CoinPayout[], terms: PayTerms | null, part: string, u: Unit, min: bigint | null): RedirectPanel {
  const words = redirectWords(to);
  const how =
    to.kind === "wallet"
      ? `Rings sends it there by itself${terms ? ` every ${everyText(terms.every)}${min ? `, once ${unitText(min, u)} waits` : ""}` : ""}.`
      : "Rings keeps it until the account signs in and claims it to a wallet.";
  const nowMs = Date.now();
  return {
    kind: to.kind,
    avatar: to.avatar,
    words,
    href: to.kind === "wallet" ? solscanAccount(to.id) : profileHref(to),
    about: `${part} of every trade goes to ${words}, for good. ${how}`,
    stats: [
      { label: "Waiting", value: held === null ? "…" : unitText(held, u) },
      { label: "Sent", value: unitText(BigInt(to.paid), u) },
    ],
    claim: to.kind === "wallet" ? null : { text: `Are you ${words}? Claim it here`, href: claimHref() },
    payouts: payouts.map((p, i) => {
      const at = Math.floor(Date.parse(p.at) / 1000);
      return { key: p.sig ?? `${p.at}:${i}`, at: F.dayTime(at), ago: `${F.ago(at, nowMs)} ago`, amount: unitText(BigInt(p.amount), u), to: cutAddress(p.wallet), href: p.sig ? solscanTx(p.sig) : null, state: p.state };
    }),
    payoutsNote: payouts.length ? null : "Nothing sent yet.",
  };
}

// RingsCurveDeskRewards' props minus the fee ones
export type RewardsProps = {
  tk: string;
  round: string;
  stats: { label: string; value: string }[]; // preformatted: five on a holders coin, one on a creator coin
  amount: string;
  maxText: string | null;
  // why there's nothing to stake, when it isn't for lack of the coin. unset: the design asks for a ring that holds it
  noMaxText?: string;
  stakeNote: string | null;
  canStake: boolean;
  stakeLabel: string;
  onAmount?: (text: string) => void;
  onMax?: () => void;
  onStake?: () => void;
  stakes: { key: string; tokens: string; earned: string; paid: string; payouts: string; busy: boolean; canUnstake: boolean; onUnstake?: () => void }[];
  claim: { amount: string; can: boolean; label: string; onClaim?: () => void } | null; // only when the open ring made the coin
  redirect: RedirectPanel | null; // replaces the rest when the rewards go to someone else
  floorNote: string | null;
  // floor coins: what handing in `amount` gets next to selling it, "" when nothing's typed
  handIn: { gets: string; sell: string; better: "sell" | "handIn" | null; note: string | null } | null;
  handInLabel: string;
  canHandIn: boolean;
  onHandIn?: () => void;
  handInNote: string | null;
  status: { tone: "busy" | "done" | "failed"; text: string; href: string | null } | null;
};
const NO_FLOOR = { floorNote: null, handIn: null, handInLabel: "", canHandIn: false, handInNote: null };
const NO_STAKE = { stakes: [], amount: "", maxText: null, stakeNote: null, canStake: false, stakeLabel: "" };

type Status = RewardsProps["status"];

// claims a coin's creator rewards into the ring and words the result, in u (a pair coin's come in its pair coin). the
// ring page's rewards use it too
export async function claimCreator(member: MemberRing, mint: Address, symbol: string, u = SOL_UNIT): Promise<NonNullable<Status>> {
  const r = await member.claim(mint, `Creator rewards of $${symbol}`);
  return { tone: "done", text: r.sol === null ? "Claimed." : `${unitText(r.sol, u)} claimed into your ring.`, href: solscanTx(r.sig) };
}

// held: the ring's tokens of the coin. now(): the chain's unix secs. after(): refresh once an action is over.
// redirect (with payouts and terms): whoever else gets the coin's rewards. pair: a pair coin's unit, pair mint, pool
// and least payout, its rewards, floor and claims are all in the pair coin
export function useCurveRewards(o: {
  mint: Address | null; member: MemberRing | null; open: boolean; reserves: Reserves | null; symbol: string; held: bigint; version: number; now: () => number; after: () => void;
  redirect?: RedirectPaid | null; payouts?: CoinPayout[]; terms?: PayTerms | null; pair?: { unit: Unit; mint: Address; pool: Pool | null; payoutMin: bigint } | null;
}) {
  const { mint, member, open, reserves, symbol, held, version, now, after, redirect = null, payouts, terms = null, pair = null } = o;
  const u = pair?.unit ?? SOL_UNIT;
  const rewards = reserves?.rewards;
  // all of the fee but Rings' 0.8%, so an extra fee shows in it
  const part = feeText(reserves ? Math.max(0, reserves.fee_bps - ring.FEE_BPS) : ring.REWARDS_BPS);
  const [accounts, setAccounts] = useState<Map<string, StakeAccount | null>>(new Map());
  const [amount, setAmount] = useState("");
  // "stake", "handIn", "claim" or the key of the stake being ended
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const [ticks, tick] = useState(0);
  const [cost, setCost] = useState<{ holds: bigint; fees: bigint } | null>(null);
  const [floor, setFloor] = useState<Floor | null>(null);
  // the pieces a hand in of `amount` goes out in, or why it can't
  const [plan, setPlan] = useState<{ tokens: bigint; count: number; relayFees: bigint; amount: bigint; error: string | null } | null>(null);
  const [fee, setFee] = useState<bigint | null>(null);
  const isFloor = rewards?.kind === ring.FLOOR;

  const mine = useMemo(() => {
    void version;
    return member && mint && open ? member.rewardsOf(mint) : { stakes: [], creator: undefined };
  }, [member, mint, open, version]);

  const keys = mine.stakes.map((s) => s.key).join(",");
  const readStakes = useCallback(async () => {
    if (!member || !mint || !keys) return setAccounts(new Map());
    const list = keys.split(",") as Address[];
    const got = await member.stakeAccounts(mint, list);
    setAccounts(new Map(list.map((k, i) => [k, got[i]])));
  }, [member, mint, keys]);
  usePoll(() => readStakes().catch(() => {}), 20_000, [readStakes], rewards?.kind === ring.HOLDERS);
  useEffect(() => {
    if (member && rewards?.kind === ring.HOLDERS) void member.stakeCost().then(setCost, () => {});
  }, [member, rewards?.kind]);
  // tick every 10s so the earned figures move
  useEffect(() => {
    if (!keys) return;
    const t = setInterval(() => tick((n) => n + 1), 10_000);
    return () => clearInterval(t);
  }, [keys]);
  // every action below goes through this: busy + its status, the action's own end status (or the error's), then
  // the refresh, landed or not
  const act = useCallback(
    async (key: string, text: string, work: () => Promise<NonNullable<Status>>) => {
      setBusy(key);
      setStatus({ tone: "busy", text, href: null });
      try {
        setStatus(await work());
      } catch (e) {
        setStatus({ tone: "failed", text: errorText(e), href: null });
      } finally {
        setBusy(null);
        after();
        void readStakes().catch(() => {});
      }
    },
    [after, readStakes],
  );

  // read with its supply each time the page reads the curve
  useEffect(() => {
    if (!mint || !isFloor) return setFloor(null);
    let live = true;
    void curveSdk()
      .then((c) => readFloor(c, mint))
      .then((f) => live && setFloor((o) => (o && o.held === f.held && o.supply === f.supply ? o : f)), () => {});
    return () => {
      live = false;
    };
  }, [mint, isFloor, reserves]);
  useEffect(() => {
    if (member && isFloor) void member.w.tradeFee().then(setFee, () => {});
  }, [member, isFloor]);
  const tokensIn = isFloor ? partOf(amount, held) : 0n;
  useEffect(() => {
    if (!member || !mint || !floor || tokensIn <= 0n || tokensIn > held) return setPlan(null);
    let live = true;
    void member.handInPieces(mint, tokensIn, floor).then(
      (p) => live && setPlan({ tokens: tokensIn, ...p, error: null }),
      (e) => live && setPlan({ tokens: tokensIn, count: 0, relayFees: 0n, amount: 0n, error: errorText(e) }),
    );
    return () => {
      live = false;
    };
  }, [member, mint, floor, tokensIn, held, version]);

  const stake = useCallback(async () => {
    const tokens = partOf(amount, held);
    if (!member || !mint || tokens === 0n) return;
    const count = tokens === held ? member.stakesFor(mint) : 1;
    const which = (n: number) => (count > 1 ? `stake ${n + 1} of ${count}` : "the stake");
    await act("stake", "Proving the stake", async () => {
      const res = await member.stake(mint, tokens, `Staked $${symbol}`, (u) => {
        if (u.state === "sending") setStatus({ tone: "busy", text: u.step === "sol" ? `Sending ${which(u.n)} its SOL` : `Sending ${which(u.n)}`, href: null });
      });
      const [l] = res.landed;
      const e = res.refused[0]?.error ?? res.unknown[0]?.error;
      if (l) setAmount("");
      if (l && e) return { tone: "failed", text: `Only ${res.landed.length} of ${count} stakes went through, the rest of your $${symbol} is still in your ring. ${errorText(e)}`, href: solscanTx(l.sig) };
      if (l) return { tone: "done", text: `Staked $${symbol}. Its first payout comes within ${ring.ROUND === "hour" ? "the hour" : ring.ROUND} after it earns ${pair ? unitText(pair.payoutMin, u) : "0.0001 SOL"}.`, href: solscanTx(l.sig) };
      return { tone: "failed", text: e ? errorText(e) : "The stake didn't go through.", href: null };
    });
  }, [member, mint, amount, held, symbol, act, pair, u]);

  const unstake = useCallback(
    async (key: Address) => {
      if (!member) return;
      await act(key, "Ending the stake", async () => {
        const r = await member.unstake(key, `Unstaked $${symbol}`);
        // a pair coin's stake earns in the pair coin, its SOL is what it was opened with
        const sol = !r.sol ? "" : pair ? `, with ${F.sol(r.sol)} of the stake's SOL${r.pair ? ` and the ${unitText(r.pair, u)} it earned` : ""}` : `, with ${F.sol(r.sol)}: the stake's SOL and what it earned`;
        const back = r.tokens === null ? "Unstaked" : `${heldText(r.tokens)} $${symbol} back in your ring${sol}`;
        return { tone: "done", text: `${back}.`, href: solscanTx(r.sig) };
      });
    },
    [member, symbol, act, pair, u],
  );

  const handIn = useCallback(async () => {
    const tokens = partOf(amount, held);
    if (!member || !mint || tokens === 0n) return;
    await act("handIn", "Proving the hand in", async () => {
      const res = await member.handIn(mint, tokens, `Handed in $${symbol}`, (u) => {
        if (u.state === "sending") setStatus({ tone: "busy", text: "Sending the hand in", href: null });
      });
      const [l] = res.landed;
      const e = res.refused[0]?.error ?? res.unknown[0]?.error;
      const count = res.landed.length + res.refused.length + res.unknown.length;
      if (l) setAmount("");
      const sigs = new Set(res.landed.map((x) => x.sig));
      const back = member.trades(mint).filter((t) => sigs.has(t.sig)).reduce((sum, t) => sum + t.sol, 0n);
      if (l && e) return { tone: "failed", text: `Only ${res.landed.length} of ${count} pieces went through, the rest of your $${symbol} is still in your ring. ${errorText(e)}`, href: solscanTx(l.sig) };
      if (l) return { tone: "done", text: back > 0n ? `Handed in: ${unitText(back, u)} is in your ring.` : `Handed in: the ${u.symbol} is in your ring.`, href: solscanTx(l.sig) };
      return { tone: "failed", text: e ? errorText(e) : "The hand in didn't go through.", href: null };
    });
  }, [member, mint, amount, held, symbol, act, u]);

  const claim = useCallback(async () => {
    if (!member || !mint) return;
    await act("claim", "Claiming", () => claimCreator(member, mint, symbol, u));
  }, [member, mint, symbol, act, u]);

  return useMemo((): RewardsProps => {
    void ticks;
    const t = now();
    const tk = `$${symbol}`;
    const idle = busy === null && open;
    const base = partOf(amount, held);
    const onAmount = (v: string) => {
      const s = v.replace(/,/g, "");
      if (/^\d*\.?\d*$/.test(s)) setAmount(s);
    };
    const onMax = () => setAmount(String(Number(held) / TOKEN));
    if (rewards?.kind === ring.FLOOR) {
      const p = plan && plan.tokens === base ? plan : null;
      const gets = floor && p?.count ? ring.quoteHandIn(floor.held, floor.supply, p.amount) - p.relayFees : null;
      const sold = reserves && p?.count ? sellsFor(beforeSell(reserves, t), p.amount) : null;
      // compared in the curve's coin. a pair coin's sell is shown in the SOL it swaps into
      const sells = sold === null || !p ? null : sold - p.relayFees;
      const sellsSol = !pair ? sells : sold === null || !p || !pair.pool || fee === null ? null : pairs.quotePool(pair.pool, pair.mint, sold) - fee * BigInt(p.count);
      const better = gets === null || sells === null ? null : sells > gets ? "sell" : gets > sells ? "handIn" : null;
      const perCoin = floor && floor.supply > 0n ? (Number(floor.held) / Number(floor.supply)) * (TOKEN / 10 ** u.decimals) : 0;
      const cap = floor && reserves ? ring.marketCap(reserves, floor.supply) : 0n;
      const above = floor && floor.held > 0n ? Number(cap) / Number(floor.held) : 0;
      const typed = base > 0n;
      // blank when nothing's typed or there's nothing it could send
      const words = (x: bigint | null, w = u) => (!typed || p?.error ? "" : x === null ? "…" : x > 0n ? unitText(x, w) : "Nothing");
      const each = fee === null ? null : !pair ? fee : pair.pool ? pairs.feeInPair(pair.pool, pair.mint, fee) : null;
      return {
        tk, round: ring.ROUND, stakes: [], amount, status, claim: null, redirect: null,
        stats: [
          { label: "Floor", value: floor ? unitText(floor.held, u) : "…" },
          { label: "Floor per coin", value: floor ? `${F.price(perCoin)} ${u.symbol}` : "…" },
          { label: "Price", value: above ? `${F.compact(above)}× the floor` : "…" },
          { label: "Handed in", value: rewards.claims ? `${F.int(rewards.claims)} · ${unitText(rewards.paid, u)}` : "None yet" },
        ],
        maxText: open && held > 0n ? `${heldText(held)} ${tk} in your ring` : null,
        stakeNote: null, canStake: false, stakeLabel: "",
        onAmount, onMax,
        floorNote: `${part} of every trade stays in the coin as its floor. Hand coins in any time for 98% of their share of it: they're burned, and the 2% they leave lifts the floor for everyone else. The creator can't change it.`,
        handIn: {
          gets: words(gets),
          sell: words(sellsSol, SOL_UNIT),
          better: typed ? better : null,
          note: !typed || !better || p?.error ? null : better === "sell" ? "Selling gets more right now." : "Handing in gets more right now.",
        },
        handInLabel: busy === "handIn" ? "Handing in" : base > held ? "Not enough" : "Hand in",
        canHandIn: idle && base > 0n && base <= held && gets !== null && gets > 0n,
        onHandIn: () => void handIn(),
        handInNote: p?.error ?? `Your coins are burned. The relay fee${each ? `, ${unitText(each, u)}${p && p.count > 1 ? ` a piece in ${p.count} pieces` : ""},` : ""} comes out of what you get.`,
      };
    }
    if (redirect && rewards?.kind !== ring.HOLDERS) {
      return {
        tk, round: ring.ROUND, stats: [], ...NO_STAKE, claim: null,
        redirect: redirectPanel(redirect, rewards ? rewards.held : null, payouts ?? [], terms, part, u, !terms ? null : !pair ? BigInt(terms.min) : pair.pool ? pairs.inPair(pair.pool, pair.mint, BigInt(terms.min)) : null),
        ...NO_FLOOR,
        status,
      };
    }
    if (rewards?.kind !== ring.HOLDERS) {
      const claimable = rewards?.held ?? 0n;
      // member.claim's: over twice its relay fee, a pair coin's in the pair coin
      const least = !pair ? CLAIM_FLOOR : pair.pool ? 2n * pairs.feeInPair(pair.pool, pair.mint, KEY_SEND_FEE) : null;
      const can = idle && !!mine.creator && least !== null && claimable > least;
      return {
        tk, round: ring.ROUND, stats: rewards ? [{ label: "Paid to the creator", value: unitText(rewards.paid, u) }] : [],
        ...NO_STAKE,
        claim: mine.creator ? { amount: unitText(claimable, u), can, label: busy === "claim" ? "Claiming" : "Claim", onClaim: can ? () => void claim() : undefined } : null,
        redirect: null,
        ...NO_FLOOR,
        status,
      };
    }
    const r = ring.streamAt(rewards, t);
    const stakes = mine.stakes.map((s) => {
      const st = accounts.get(s.key);
      const n = st?.payouts ?? 0;
      const can = idle && !!st;
      return {
        key: s.key,
        tokens: `${heldText(st?.tokens ?? s.tokens)} ${tk}`,
        earned: st ? unitText(ring.stakeOwed(st, rewards, t), u) : "…",
        paid: st ? unitText(st.paid, u) : "…",
        payouts: n ? `${n} payout${n === 1 ? "" : "s"}` : "",
        busy: busy === s.key,
        canUnstake: can,
        onUnstake: can ? () => void unstake(s.key as Address) : undefined,
      };
    });
    const supply = Number(ring.TOTAL_SUPPLY);
    const count = member && mint && base > 0n && base === held ? member.stakesFor(mint) : 1;
    return {
      tk, round: ring.ROUND, stakes, amount, status, claim: null, redirect: null, ...NO_FLOOR,
      stats: [
        { label: "Staked", value: `${F.compact(Number(r.staked) / TOKEN)} · ${((Number(r.staked) / supply) * 100).toFixed(2)}%` },
        { label: "Stakers", value: F.int(rewards.stakes) },
        { label: ring.ROUND === "hour" ? "This hour" : "This round", value: unitText(r.stream, u) },
        { label: ring.ROUND === "hour" ? "Next hour" : "Next round", value: unitText(r.pot, u) },
        { label: "Paid out", value: unitText(rewards.paid, u) },
      ],
      maxText: open && held > 0n ? `${heldText(held)} ${tk} in your ring` : null,
      noMaxText: open && mine.stakes.length ? `All your ${tk} is staked.` : undefined,
      stakeNote: !cost ? null
        : count > 1 ? `All of it goes into ${count} stakes. They hold ${F.sol(cost.holds * BigInt(count))} from your ring until you unstake, and cost ${F.sol(cost.fees * BigInt(count))} in fees.`
        : `A stake holds ${F.sol(cost.holds)} from your ring until you unstake, and costs ${F.sol(cost.fees)} in fees.`,
      canStake: idle && base >= ring.MIN_STAKE && base <= held,
      stakeLabel: busy === "stake" ? "Staking" : base > held ? "Not enough" : "Stake",
      onAmount,
      onMax,
      onStake: () => void stake(),
    };
  }, [rewards, symbol, busy, open, amount, mine, accounts, status, held, member, mint, now, stake, unstake, claim, handIn, ticks, cost, redirect, payouts, terms, floor, plan, fee, reserves, part, pair, u]);
}
