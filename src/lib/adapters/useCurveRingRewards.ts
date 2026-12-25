"use client";
// Rewards part of the ring page (RingsCurveDeskRingRewards): the ring's live stakes, its open loans, the coins it made
// with their creator rewards to claim (or whoever else gets them), and the payouts and claims so far. built from the
// ring's history plus the coins' accounts. a pair coin's rewards and loans are in its pair coin (USDC), so totals go
// per coin they're in
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Address } from "@solana/kit";
import { coinHref } from "@/lib/curve/links";
import * as ring from "@/lib/curve/ring.mjs";
import type { Reserves, StakeAccount } from "@/lib/curve/ring.mjs";
import * as pairs from "@/lib/curve/pairs.mjs";
import type { Pool } from "@/lib/curve/pairs.mjs";
import { CLAIM_FLOOR, curveSdk, errorText, readCoin, readPairPool, type MemberRing } from "@/lib/curve/member";
import { KEY_SEND_FEE } from "@/lib/curve/relay";
import { heldText } from "@/lib/curve/amounts";
import { rewardsTo } from "@/lib/curve/fees";
import { feeText } from "@/lib/curve/opening";
import { profileHref, redirectWords, type RedirectKind } from "@/lib/curve/redirect";
import { usePoll } from "@/lib/hooks";
import * as F from "@/lib/format";
import { solscanAccount, solscanTx } from "@/lib/network";
import { PAIRS, pairUnit, SOL_UNIT, sums, unitMoney, unitOf, unitText, type ApiCoin, type Unit } from "./shared";
import { claimCreator, loanRow, repayLoan } from "./useCurveRewards";

const HISTORY = 50;
const sum = (list: { amount: bigint }[]) => list.reduce((t, p) => t + p.amount, 0n);

type Status = { tone: "busy" | "done" | "failed"; text: string; href: string | null } | null;

// null with no ring open, or until the ring has a stake or a coin of its own
export type RingRewardsProps = {
  totals: { label: string; value: string }[];
  stakes: { key: string; tk: string; name: string; img: string | null; mono: string; href: string; tokens: string; earned: string; paid: string; payouts: string }[];
  stakesNote: string | null;
  made: {
    mint: string; tk: string; name: string; img: string | null; mono: string; href: string; rewardsTo: ring.RewardsTo | "redirect" | ""; fee: string;
    to: { kind: RedirectKind; avatar: string | null; words: string; href: string } | null; // whoever gets them instead of the creator
    stats: { label: string; value: string }[];
    claim: { amount: string; can: boolean; label: string; onClaim?: () => void } | null;
  }[];
  history: { key: string; time: string; ago: string; kind: "payout" | "claim"; tk: string; text: string; amount: string; href: string | null }[];
  loans?: (ReturnType<typeof loanRow> & { tk: string; name: string; img: string | null; mono: string; href: string })[];
  loansNote?: string | null;
  historyNote: string | null;
  status: Status;
} | null;

export function useCurveRingRewards(o: { member: MemberRing | null; board: ApiCoin[] | null; rate: number | null; version: number; touch: () => void }) {
  const { member, board, rate, version, touch } = o;
  const [coins, setCoins] = useState<Map<string, Reserves | null>>(new Map());
  // pools of the pair coins the coins' curves run in, for their claims' least
  const [pools, setPools] = useState<Map<string, Pool>>(new Map());
  const [accounts, setAccounts] = useState<Map<string, StakeAccount | null>>(new Map());
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const [ticks, tick] = useState(0);

  const mine = useMemo(() => {
    void version;
    return member ? member.rewardsAll() : { stakes: [], creators: [], made: [] };
  }, [member, version]);
  const active = useMemo(() => mine.stakes.filter((s) => !s.ended).sort((a, b) => b.slot - a.slot), [mine]);
  const lent = useMemo(() => {
    void version;
    return member ? member.loansAll().filter((l) => !l.ended).sort((a, b) => b.slot - a.slot) : [];
  }, [member, version]);
  const mints = [...new Set([...active.map((s) => s.mint), ...lent.map((l) => l.mint), ...mine.made.map((m) => m.mint), ...mine.creators.map((c) => c.mint)])].sort().join(",");
  const keys = active.map((s) => `${s.mint}:${s.key}`).join(",");

  const read = useCallback(async () => {
    if (!member || !mints) return;
    const client = await curveSdk();
    const list = mints.split(",") as Address[];
    const got = await Promise.all(list.map((m) => readCoin(client, m).then((c) => c.r, () => null)));
    setCoins(new Map(list.map((m, i) => [m, got[i]])));
    const found = new Map<string, Pool>();
    for (const pm of new Set(got.flatMap((r) => (r?.pair ? [r.pair.mint] : [])))) await readPairPool(client, pm).then((p) => found.set(pm, p), () => {});
    setPools(found);
    const byMint = new Map<string, Address[]>();
    for (const k of keys ? keys.split(",") : []) {
      const [mint, key] = k.split(":");
      byMint.set(mint, [...(byMint.get(mint) ?? []), key as Address]);
    }
    const out = new Map<string, StakeAccount | null>();
    for (const [mint, ks] of byMint) {
      // a failed read leaves those keys out instead of marking them gone
      const st = await member.stakeAccounts(mint as Address, ks).catch(() => ks.map(() => undefined));
      ks.forEach((k, i) => {
        if (st[i] !== undefined) out.set(k, st[i] as StakeAccount | null);
      });
    }
    setAccounts(out);
  }, [member, mints, keys]);
  usePoll(() => read().catch(() => {}), 30_000, [read], !!member && !!mints);
  // bump ticks every 10s so the earned column keeps counting
  useEffect(() => {
    if (!keys) return;
    const t = setInterval(() => tick((n) => n + 1), 10_000);
    return () => clearInterval(t);
  }, [keys]);

  // a claim or a pay back: busy on key + its status, its end status (or the error's), then the refresh
  const act = useCallback(
    async (key: string, text: string, work: (m: MemberRing) => Promise<NonNullable<Status>>) => {
      if (!member) return;
      setBusy(key);
      setStatus({ tone: "busy", text, href: null });
      try {
        setStatus(await work(member));
      } catch (e) {
        setStatus({ tone: "failed", text: errorText(e), href: null });
      } finally {
        setBusy(null);
        touch();
        void read().catch(() => {});
      }
    },
    [member, touch, read],
  );
  const claimRewards = useCallback(
    (mint: Address, symbol: string, u: Unit) => act(mint, `Claiming $${symbol}'s creator rewards`, (m) => claimCreator(m, mint, symbol, u)),
    [act],
  );
  const repay = useCallback((key: Address, symbol: string) => act(key, "Paying the loan back", (m) => repayLoan(m, key, symbol)), [act]);

  return useMemo((): RingRewardsProps => {
    void ticks;
    if (!member || (!mine.stakes.length && !lent.length && !mine.made.length && !mine.creators.length)) return null;
    const now = member.chainNow();
    const byMint = new Map((board ?? []).map((c) => [c.mint, c]));
    const madeBy = new Map<string, (typeof mine.made)[number]>(mine.made.map((m) => [m.mint, m]));
    const coin = (mint: string) => {
      const b = byMint.get(mint);
      const symbol = b?.symbol ?? madeBy.get(mint)?.symbol ?? "";
      const tk = symbol ? `$${symbol}` : F.shortAddress(mint);
      return { tk, symbol, name: b?.name ?? madeBy.get(mint)?.name ?? "", img: b?.image ?? null, mono: (symbol || mint).slice(0, 2).toUpperCase(), href: coinHref(mint) };
    };
    // what a coin's rewards are in, by its curve or else the board
    const pairOf = (mint: string) => {
      const pm = coins.get(mint)?.pair?.mint ?? byMint.get(mint)?.pair?.mint;
      return pm ? PAIRS.get(pm) : undefined;
    };
    const unitAt = (mint: string) => {
      const p = pairOf(mint);
      return p ? pairUnit(p) : SOL_UNIT;
    };

    const owed = active.map((s) => {
      const st = accounts.get(s.key);
      const rw = coins.get(s.mint)?.rewards;
      return st && rw ? ring.stakeOwed(st, rw, now) : null;
    });
    const earned = owed.some((x) => x === null) ? null : sums(active.map((s, i) => ({ amount: owed[i] ?? 0n, unit: unitAt(s.mint) })));
    const stakes = active.map((s, i) => {
      const c = coin(s.mint);
      const st = accounts.get(s.key);
      const n = st?.payouts ?? s.payouts.size;
      const due = owed[i];
      const u = unitAt(s.mint);
      return {
        key: s.key, tk: c.tk, name: c.name, img: c.img, mono: c.mono, href: c.href,
        tokens: `${heldText(st?.tokens ?? s.tokens)} ${c.tk}`,
        earned: due === null ? "…" : unitText(due, u),
        paid: unitText(st?.paid ?? sum([...s.payouts.values()]), u),
        payouts: n ? `${n} payout${n === 1 ? "" : "s"}` : "",
      };
    });

    const creatorOf = new Map(mine.creators.map((c) => [c.mint, c]));
    const madeMints = [...new Set([...mine.made.map((m) => m.mint), ...mine.creators.map((c) => c.mint)])];
    const claimed: { amount: bigint; unit: Unit }[] = [];
    const claimable: { amount: bigint; unit: Unit }[] = [];
    const made = madeMints
      .map((mint) => ({ mint, slot: madeBy.get(mint)?.slot ?? 0 }))
      .sort((a, b) => b.slot - a.slot)
      .map(({ mint }) => {
        const c = coin(mint);
        const r = coins.get(mint) ?? null;
        // "…" not read yet, "—" gone (a closed coin has no accounts left)
        const none = coins.has(mint) ? "—" : "…";
        const kind = r ? (r.rewards?.kind ?? null) : creatorOf.has(mint) ? ring.CREATOR : (madeBy.get(mint)?.kind ?? null);
        const b = byMint.get(mint);
        const u = unitAt(mint);
        // a creator coin whose key isn't this ring's was made to pay someone else
        const elsewhere = kind === ring.CREATOR && !creatorOf.has(mint);
        const redirect = elsewhere ? (b?.redirect ?? null) : null;
        const goesTo: NonNullable<RingRewardsProps>["made"][number]["rewardsTo"] = elsewhere ? "redirect" : (rewardsTo(kind) ?? "");
        const stats = [{ label: "Market cap", value: b ? unitMoney(b.marketCap, unitOf(b.pair, rate)) : none }];
        let claim: NonNullable<RingRewardsProps>["made"][number]["claim"] = null;
        const to = redirect ? { kind: redirect.kind, avatar: redirect.avatar, words: redirectWords(redirect), href: redirect.kind === "wallet" ? solscanAccount(redirect.id) : profileHref(redirect) } : null;
        if (goesTo === "redirect") {
          stats.push({ label: "Sent", value: redirect ? unitText(BigInt(redirect.paid), u) : none }, { label: "Waiting", value: r?.rewards ? unitText(r.rewards.held, u) : none });
        } else if (goesTo === "creator") {
          const cr = creatorOf.get(mint);
          const paid = r?.rewards ? r.rewards.paid : cr ? sum([...cr.claims.values()]) : 0n;
          const held = r?.rewards?.held ?? 0n;
          claimed.push({ amount: paid, unit: u });
          claimable.push({ amount: held, unit: u });
          stats.push({ label: "Claimed", value: unitText(paid, u) }, { label: "Claimable", value: r ? unitText(held, u) : none });
          if (cr && (r || !coins.has(mint))) {
            // member.claim's: over twice its relay fee, a pair coin's in the pair coin
            const p = pairOf(mint);
            const pool = p && pools.get(p.mint);
            const least = !p ? CLAIM_FLOOR : pool ? 2n * pairs.feeInPair(pool, p.mint, KEY_SEND_FEE) : null;
            const can = busy === null && !!r && least !== null && held > least;
            claim = { amount: unitText(held, u), can, label: busy === mint ? "Claiming" : "Claim", onClaim: can ? () => void claimRewards(mint as Address, c.symbol, u) : undefined };
          }
        } else if (goesTo === "holders") {
          stats.push({ label: "Paid to stakers", value: r?.rewards ? unitText(r.rewards.paid, u) : none }, { label: "Stakers", value: r?.rewards ? F.int(r.rewards.stakes) : none });
        } else if (goesTo === "floor") {
          const n = r?.rewards?.claims ?? 0;
          stats.push({ label: "Floor", value: r?.rewards ? unitText(r.rewards.held, u) : none }, { label: "Handed in", value: !r?.rewards ? none : n ? `${F.int(n)} · ${unitText(r.rewards.paid, u)}` : "None yet" });
        } else if (goesTo === "loans") {
          stats.push({ label: "Pot", value: r?.rewards ? unitText(r.rewards.held, u) : none }, { label: "Lent out", value: r?.rewards ? unitText(r.rewards.paid, u) : none });
        }
        return { mint, tk: c.tk, name: c.name, img: c.img, mono: c.mono, href: c.href, rewardsTo: goesTo, fee: r ? feeText(r.fee_bps) : "", to, stats, claim };
      });

    const nowMs = Date.now();
    const loans = lent.map((l) => {
      const c = coin(l.mint);
      const p = pairOf(l.mint);
      const has = p ? member.held(p.mint) : member.sol();
      return { ...loanRow(l, c.tk, unitAt(l.mint), { has, busy, idle: busy === null, now: nowMs, repay: (k) => void repay(k, c.symbol) }), tk: c.tk, name: c.name, img: c.img, mono: c.mono, href: c.href };
    });
    const rows = [
      ...mine.stakes.flatMap((s) => {
        const tk = coin(s.mint).tk;
        return [...s.payouts.entries()].map(([i, p]) => ({ at: p.time, mint: s.mint, key: `payout:${s.key}:${i}`, kind: "payout" as const, tk, text: `Payout to your ${tk} stake`, amount: p.amount, sig: p.sig }));
      }),
      ...mine.creators.flatMap((cr) => {
        const tk = coin(cr.mint).tk;
        return [...cr.claims.entries()].map(([i, p]) => ({ at: p.time, mint: cr.mint, key: `claim:${cr.mint}:${i}`, kind: "claim" as const, tk, text: `Claimed ${tk}'s creator rewards`, amount: p.amount, sig: p.sig }));
      }),
    ].sort((a, b) => b.at - a.at);
    const history = rows.slice(0, HISTORY).map((h) => ({
      key: h.key, time: F.dayTime(h.at), ago: `${F.ago(h.at, nowMs)} ago`, kind: h.kind, tk: h.tk, text: h.text, amount: unitText(h.amount, unitAt(h.mint)), href: h.sig ? solscanTx(h.sig) : null,
    }));

    const paidToStakes = sums(mine.stakes.map((s) => ({ amount: sum([...s.payouts.values()]), unit: unitAt(s.mint) })));
    const totals: { label: string; value: string }[] = [];
    if (stakes.length) totals.push({ label: "Earned, not paid yet", value: earned ?? "…" });
    if (mine.stakes.length) totals.push({ label: "Paid to you", value: paidToStakes });
    if (mine.creators.length) totals.push({ label: "Claimed", value: sums(claimed) }, { label: "Claimable", value: sums(claimable) });
    // a pair coin's stakes get paid from its own least on
    const pairMin = active.map((s) => byMint.get(s.mint)?.pair).find((p) => !!p);

    return {
      totals, stakes, made, history, status, loans,
      loansNote: loans.length ? "A loan keeps its coins locked till you pay back what it lent: no deadline, and nothing is ever sold. Pay it back here or on the coin's page." : null,
      stakesNote: stakes.length
        ? `Paid every ${ring.ROUND === "hour" ? "hour" : ring.ROUND} into your ring, by your share of all the coins staked, once a stake has earned at least ${F.sol(ring.PAYOUT_MIN)}${pairMin ? ` (${unitText(pairMin.payoutMin, pairUnit(pairMin))} on a ${pairMin.symbol} coin)` : ""}. Until then its earnings wait on the stake and come back when you unstake. Unstake on the coin's page.`
        : null,
      historyNote: rows.length > HISTORY ? `${HISTORY} newest of ${F.int(rows.length)}` : null,
    };
  }, [member, mine, active, lent, board, rate, coins, pools, accounts, busy, status, claimRewards, repay, ticks]);
}
