"use client";
// Making a coin. details + picture are saved first, then the relayer makes the coin, paid out of the member's ring,
// with an optional first buy in the same payment (at the coin's own fee). rewards can go to its stakers, its creator
// or someone else it names (wallet, GitHub or X, Rings pays them), or a vow keeps that part in the coin (the Rising
// floor, or a loan pot). creator, floor and loans coins can add an extra fee on top. its curve can run in a pair coin
// (USDC) instead of SOL: trades still pay and get SOL, swapped through that coin's pool.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Address } from "@solana/kit";
import { coinHref } from "@/lib/curve/links";
import { CurveError, NEW_CURVE, createCost, curveSdk, errorText, readPairPool, type CoinMeta, type CreateCost } from "@/lib/curve/member";
import { ADDRESS, SOCIAL_NAME, handleOf, isRedirectKind, profileHref, redirectName, redirectWords, type Redirect, type RedirectKind } from "@/lib/curve/redirect";
import { feeProps } from "@/lib/curve/fees";
import { feeText, openingOf, spanText } from "@/lib/curve/opening";
import * as ring from "@/lib/curve/ring.mjs";
import * as pairs from "@/lib/curve/pairs.mjs";
import type { Pair, Pool } from "@/lib/curve/pairs.mjs";
import { useRing } from "@/lib/curve/useRing";
import { lamportsOf } from "@/lib/curve/amounts";
import * as F from "@/lib/format";
import { NETWORK, solscanAccount, solscanTx } from "@/lib/network";
import { copyText, everyText, NEW_CURVE_TEXT, logoOf, PAIRS, pairUnit, unitMoney, unitText, useStartCap } from "./shared";
import type { PayTerms } from "./useCurveRewards";

// openFee is a percent ("" = none), openMinutes how long it falls. rewards "redirect" means someone else, which on
// chain is a creator coin whose key is Rings'. vows: "floor" or "loans" keeps the rewards part in the coin. extraFee:
// percent on top ("", "1", "2" or "3"), creator, floor and loans coins only. pair: "" = SOL, else the pair coin's symbol
// its curve runs in
type Draft = {
  name: string; ticker: string; description: string; website: string; x: string; telegram: string; firstBuy: string; openFee: string; openMinutes: string;
  rewards: "" | ring.RewardsTo | "redirect"; vows?: string[]; extraFee?: string; pair?: string;
};
type Found = Redirect & { display: string; avatar: string | null }; // the redirect target as the server found it
type Lookup = { kind: RedirectKind; text: string; state: "idle" | "looking" | "found" | "error"; found: Found | null; error: string | null };
// tries counts the failures, so the same error twice still shows up as a new one
type Create = { state: "idle" | "saving" | "proving" | "sending" | "done" | "failed"; tries: number; error: string | null; mint: string | null; href: string | null; txHref: string | null; note: string | null };

const LIMITS = { nameMax: 32, tickerMax: 10, descMax: 500, imageMaxLabel: "1 MB" };
const TYPES: Record<string, NonNullable<CoinMeta["image"]>["type"]> = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp", "image/gif": "gif" };
const EMPTY: Draft = { name: "", ticker: "", description: "", website: "", x: "", telegram: "", firstBuy: "", openFee: "", openMinutes: "10", rewards: "", vows: [], extraFee: "", pair: "" };
const bytes = (s: string) => new TextEncoder().encode(s).length;
// a pair coin's fresh curve, set_pair's shape (a hundredth on devnet like the SOL ones)
const PAIR_SHAPE = pairs.pairShape(NETWORK === "devnet" ? 100n : 1n);
const PAIR_CURVE: ring.Reserves = { ...NEW_CURVE, base_sol: PAIR_SHAPE.base, tokens_end: PAIR_SHAPE.tokensEnd, curve_tokens: PAIR_SHAPE.curveTokens, tokens_for_sale: PAIR_SHAPE.curveTokens };
const PAIR_START = ring.marketCap(PAIR_CURVE);
const pairOf = (d: Draft) => (d.pair ? [...PAIRS.values()].find((p) => p.symbol === d.pair) : undefined);
// smallest buy that fills a fresh curve at feeBps, the program refuses a first buy that big. a pair coin's first buy
// swaps into it first, so its limit is that much pair coin in SOL at the pool's price (null till the pool's read)
const fills = (feeBps: number, curve = NEW_CURVE) => ring.quoteBuy({ ...curve, fee_bps: feeBps }, 1n << 62n).solIn;
const fillOf = (feeBps: number, pair: Pair | undefined, pool: Pool | null) =>
  !pair ? fills(feeBps) : pool ? pairs.inSol(pool, pair.mint, fills(feeBps, PAIR_CURVE)) : null;
const fillsText = (max: bigint) => `A first buy can't fill the curve: keep it under ${F.sol(max)}.`;

const FEES = { plain: feeText(ring.feeFor(null)), rewards: feeText(ring.feeFor("holders")) };
const PART = feeText(ring.REWARDS_BPS);
const REWARDS = {
  intro: `A coin can pay part of every trade's fee to its stakers or to its creator. Without rewards its trades pay ${FEES.plain}; with them, ${FEES.rewards}.`,
  choices: [
    { value: "", name: "None", fee: `${FEES.plain} a trade`, about: "Trades pay the platform's fee and nothing else. No opening fee either: there'd be nobody to get it." },
    {
      value: "holders",
      name: "Stakers",
      fee: `${FEES.rewards} a trade`,
      about: `${PART} of every trade goes to the coin's stakers, paid into their rings every ${ring.ROUND} by their share of all the coins staked. No extra fee on a stakers coin.`,
    },
    { value: "creator", name: "Creator", fee: `${FEES.rewards} a trade`, about: `${PART} of every trade goes to you, the creator: claim it into your ring whenever you like.` },
  ],
};

const VOWS = {
  title: "Which vow will it keep?",
  intro: "Picked now and kept for the coin's whole life.",
  sealed: "Sealed when the coin is made. The creator can't change it later.",
  choices: [
    {
      value: "floor",
      name: "Rising floor",
      fee: `${FEES.rewards} a trade`,
      about: `${PART} of every trade stays in the coin as its floor. Anyone can hand coins in for 98% of their share: they're burned, so the floor under each coin only goes up.`,
      takesRewards: true,
      to: "its floor",
    },
    {
      value: "loans",
      name: "Loans",
      fee: `${FEES.rewards} a trade`,
      about: `${PART} of every trade fills a loan pot. Holders lock coins and borrow 98% of their share of it, free and with no deadline. Paying the same back unlocks them, they're never sold.`,
      takesRewards: true,
      to: "its loan pot",
    },
  ],
};

const REDIRECT_CHOICE = {
  value: "redirect",
  name: "Someone else",
  fee: `${FEES.rewards} a trade`,
  about: `${PART} of every trade goes to one wallet, GitHub or X account you name, for good. Rings sends it on.`,
};
const REDIRECT_INTRO = `A coin can pay part of every trade's fee to its stakers, its creator or someone else. Without rewards its trades pay ${FEES.plain}; with them, ${FEES.rewards}.`;
const KIND_NAME: Record<RedirectKind, string> = { wallet: "Wallet", github: "GitHub", x: "X" };
const PLACEHOLDER: Record<RedirectKind, string> = { wallet: "Wallet address", github: "GitHub username", x: "X handle" };
// the vow that keeps the rewards part, if one's on
const vowOf = (d: Draft) => VOWS.choices.find((v) => d.vows?.includes(v.value)) ?? null;
// rewards kind as the chain sees it, wich is the vow's whenever one is on
const feeModeOf = (d: Draft): ring.RewardsTo | null => {
  const vow = vowOf(d)?.value;
  return vow === "floor" || vow === "loans" ? vow : d.rewards === "redirect" ? "creator" : d.rewards || null;
};
// the vows, worded for the one picked
const vowsOf = (d: Draft) => ({ ...VOWS, rewardsTaken: `${vowOf(d)?.name ?? "The vow"} takes the ${PART}: this coin pays no other rewards.` });
// the extra fee in bps: 0 unless the fee mode takes one, whatever the field still holds
const extraIn = (d: Draft) => {
  const bps = Math.round(Number(d.extraFee || 0) * 100);
  return ring.takesExtra(feeModeOf(d)) && ring.EXTRA_FEES.includes(bps) ? bps : 0;
};
// no fee mode means no opening fee, whatever the fields still hold (the page shows it as off)
const openingIn = (d: Draft, base: number) => (feeModeOf(d) ? openingOf(d.openFee, d.openMinutes, base) : openingOf("", "", base));
// who gets an opening or extra fee above Rings' 0.8%. null w/o a fee mode, the program refuses that
function feeRecipientOf(d: Draft, found: Found | null) {
  const to = feeModeOf(d);
  if (!to) return null;
  const vow = vowOf(d);
  if (vow) return vow.to;
  if (to === "holders") return "its stakers";
  if (d.rewards !== "redirect") return "you, the creator";
  return found ? `${found.kind === "wallet" ? "the " : ""}${redirectWords(found)}` : "whoever you name";
}
const EXTRA_INTRO = `Add up to ${feeText(Math.max(...ring.EXTRA_FEES))} on top, for good. It goes where the ${PART} goes: Rings keeps only its ${FEES.plain}.`;
// the extra fee's chips, null when the fee mode can't take one (stakers, none). to = who gets it
function extraPickOf(d: Draft, to: string | null) {
  const rewards = feeModeOf(d);
  if (!ring.takesExtra(rewards)) return null;
  const bps = extraIn(d);
  const total = ring.feeFor(rewards, bps);
  return {
    title: "Extra fee",
    intro: EXTRA_INTRO,
    choices: [0, ...ring.EXTRA_FEES].map((b) => ({ value: b ? String(b / 100) : "", name: b ? `+${feeText(b)}` : "None", fee: `${feeText(ring.feeFor(rewards, b))} a trade` })),
    note: `Every trade pays ${feeText(total)}, on the curve and in its pool: ${FEES.plain} to Rings, ${feeText(total - ring.FEE_BPS)} to ${to ?? "its fee mode"}. It can't be changed once the coin is made.`,
    review: bps ? `+${feeText(bps)} extra: ${feeText(total)} a trade` : "",
    total: feeText(total),
    part: feeText(total - ring.FEE_BPS),
  };
}
// why the fee mode can't take an extra fee, "" when it can
function extraOffOf(d: Draft) {
  const rewards = feeModeOf(d);
  if (ring.takesExtra(rewards)) return "";
  if (rewards === "holders") return `A stakers coin always pays ${FEES.rewards}. An extra fee is for coins whose ${PART} goes to their creator, someone else, the Rising floor or Loans.`;
  return `A coin with no fee mode pays ${FEES.plain} and can't have an extra fee. Pick Creator, Someone else, the Rising floor or Loans first.`;
}
// a pair coin's are in the pair coin, at the pool's price
function payNote(kind: RedirectKind, pays: PayTerms | null, pair: Pair | undefined, pool: Pool | null) {
  const least = (lamports: string) => (!pair ? F.sol(BigInt(lamports)) : pool ? unitText(pairs.inPair(pool, pair.mint, BigInt(lamports)), pairUnit(pair)) : null);
  const min = pays && least(pays.min), claimMin = pays && least(pays.claimMin);
  if (kind === "wallet") return `Rings sends it to the wallet by itself${pays ? ` every ${everyText(pays.every)}${min ? `, once ${min} waits` : ""}` : ""}, less two network fees.`;
  return `They sign in with ${SOCIAL_NAME[kind]} on Rings Curve's claim page and have it sent to a wallet${claimMin ? `, from ${claimMin} a coin` : ""}.`;
}
// what the coin's curve runs in: SOL, or a pair coin. null when this network has none
function pairPickOf(pools: Map<string, Pool>) {
  if (!PAIRS.size) return null;
  return {
    title: "What its curve runs in",
    intro: "Buyers pay SOL and sellers get SOL either way. A pair coin's trades swap that SOL through its pool, so the curve, the market cap and the rewards are in that coin. It can't be changed once the coin is made.",
    choices: [
      { value: "", name: "SOL", img: logoOf("SOL"), about: `${NEW_CURVE_TEXT.curveStart} → ${NEW_CURVE_TEXT.curveEnd} market cap. Rewards in SOL.` },
      ...[...PAIRS.values()].map((p) => {
        const fee = pools.get(p.mint)?.feeRate;
        const u = pairUnit(p);
        return {
          value: p.symbol,
          name: p.symbol,
          img: logoOf(p.symbol),
          about: `${unitMoney(PAIR_START, u)} → ${unitMoney(ring.endCap(PAIR_CURVE, PAIR_START), u)} market cap. Each trade swaps through a SOL/${p.symbol} pool${fee === undefined ? "" : ` (${Number(fee) / 10_000}%)`}, rewards in ${p.symbol}.`,
        };
      }),
    ],
  };
}
// checked here before asking the server; null if it looks ok
function typedProblem(kind: RedirectKind, text: string) {
  if (kind === "wallet") return ADDRESS.test(text) ? null : "That isn't a wallet address.";
  return handleOf(kind, text) ? null : kind === "github" ? "That isn't a GitHub username." : "That isn't an X handle.";
}

const OPENING_FEES = ["25", "50", "75", "90", "99"];
const OPENING_MINUTES = ["0.5", "1", "5", "10", "30", "60"].map((value) => ({ value, label: spanText(Number(value) * 60) }));
// the opening fee panel for a coin whose own fee is `base`: what's wrong with the two fields, or how the fee falls.
// `to` gets whatever it charges above Rings' 0.8%; null = no fee mode, and then there's no opening fee at all
function openingPick({ opening, feeBad, minutesBad }: ReturnType<typeof openingOf>, base: number, to: string | null) {
  const own = feeText(base);
  const at = (part: number) => (opening ? ring.openingFee(opening, opening.seconds * part, base) : base);
  const why = "Buys and sells can cost more at first, so grabbing a big share right after the launch and flipping it gets expensive.";
  return {
    intro: to
      ? `${why} Rings keeps its ${FEES.plain} and the rest goes to ${to}. The fee then falls to the coin's own ${own} by itself, or drops to it at once when the coin reaches its pool.`
      : `${why} Rings keeps only its ${FEES.plain}, the rest goes to the coin's fee mode.`,
    own,
    fees: OPENING_FEES,
    minutes: OPENING_MINUTES,
    needsMode: !to,
    needsModeText: to ? null : "This coin has no fee mode, so it can't have an opening fee: there'd be nobody to get it.",
    pickModeLabel: "Pick a fee mode",
    feeError: feeBad ? `Over ${own} and up to ${feeText(ring.OPENING_MAX_BPS)}.` : null,
    minutesError: minutesBad ? "Up to 1,440 minutes (24 hours)." : null,
    steps: opening ? [0, 0.1, 0.25, 0.5, 1].map((part) => ({ at: part ? spanText(opening.seconds * part) : "Start", fee: feeText(at(part)) })) : [],
    points: opening ? Array.from({ length: 41 }, (_, i) => at(i / 40) / 100) : [],
    note: opening ? `Your own first buy, made with the coin, pays ${own}. The fee can't be changed once the coin is made.` : null,
  };
}

export function useCurveCreate() {
  const { ring: member, version, touch } = useRing();
  const startCap = useStartCap();
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [image, setImage] = useState<{ preview: string; type: NonNullable<CoinMeta["image"]>["type"]; data: string } | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  // a SOL coin's and a pair coin's
  const [costs, setCosts] = useState<{ sol: CreateCost; pair: CreateCost } | null>(null);
  // the pair coins' pools, for a pair coin's first buy and figures
  const [pools, setPools] = useState<Map<string, Pool>>(new Map());
  const [create, setCreate] = useState<Create>({ state: "idle", tries: 0, error: null, mint: null, href: null, txHref: null, note: null });
  // redirect kinds the server offers and its pay terms; empty while it doesn't pass rewards on
  const [offered, setOffered] = useState<{ kinds: RedirectKind[]; pays: PayTerms | null }>({ kinds: [], pays: null });
  const [lookup, setLookup] = useState<Lookup>({ kind: "wallet", text: "", state: "idle", found: null, error: null });

  useEffect(() => {
    let live = true;
    void fetch("/api/curve/redirect")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (!live || !j) return;
        const kinds = (Array.isArray(j.kinds) ? j.kinds : []).filter(isRedirectKind) as RedirectKind[];
        setOffered({ kinds, pays: j.pays ?? null });
        if (kinds.length) setLookup((l) => (kinds.includes(l.kind) ? l : { ...l, kind: kinds[0] }));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  // look the name up 600ms after the typing stops
  useEffect(() => {
    if (lookup.state !== "looking") return;
    const { kind, text } = lookup;
    const same = (l: Lookup) => l.kind === kind && l.text === text;
    const ask = new AbortController();
    const t = setTimeout(async () => {
      const typed = typedProblem(kind, text.trim());
      if (typed) return setLookup((l) => (same(l) ? { ...l, state: "error", error: typed } : l));
      try {
        const r = await fetch(`/api/curve/redirect?kind=${kind}&name=${encodeURIComponent(text.trim())}`, { signal: ask.signal });
        const j = await r.json().catch(() => ({}));
        const found: Found | null = r.ok && typeof j.id === "string" ? { kind, id: j.id, name: j.name ?? "", display: j.display ?? "", avatar: j.avatar ?? null } : null;
        setLookup((l) => (!same(l) ? l : found ? { ...l, state: "found", found, error: null } : { ...l, state: "error", error: j.error ?? "That couldn't be checked. Try again." }));
      } catch {
        if (!ask.signal.aborted) setLookup((l) => (same(l) ? { ...l, state: "error", error: "That couldn't be checked. Try again." } : l));
      }
    }, 600);
    return () => {
      clearTimeout(t);
      ask.abort();
    };
  }, [lookup]);

  useEffect(() => {
    let live = true;
    void curveSdk().then(async (c) => {
      const got = new Map<string, Pool>();
      for (const p of PAIRS.values()) await readPairPool(c, p.mint).then((x) => got.set(p.mint, x), () => {});
      if (live) setPools(got);
    });
    return () => {
      live = false;
    };
  }, []);

  // what making a coin costs, retried every 5s until it reads
  useEffect(() => {
    let live = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    const read = () =>
      void curveSdk().then((c) => Promise.all([createCost(c), createCost(c, true)])).then(
        ([sol, pair]) => live && setCosts({ sol, pair }),
        () => {
          if (live) again = setTimeout(read, 5_000);
        },
      );
    read();
    return () => {
      live = false;
      clearTimeout(again);
    };
  }, []);

  // any edit puts a failed try back to idle
  const clearFailed = useCallback(() => setCreate((c) => (c.state === "failed" ? { ...c, state: "idle", error: null } : c)), []);

  const pickImage = useCallback((file: File) => {
    clearFailed();
    setImageError(null);
    const type = TYPES[file.type];
    if (!type) return setImageError("Pictures: PNG, JPEG, WebP or GIF.");
    if (file.size > 1_048_576) return setImageError("The picture is over 1 MB.");
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      setImage({ preview: url, type, data: url.slice(url.indexOf(",") + 1) });
    };
    reader.onerror = () => setImageError("That picture couldn't be read.");
    reader.readAsDataURL(file);
  }, [clearFailed]);

  const createCoin = useCallback(
    async (d: Draft, to: Found | null) => {
      const fail = (error: string) => setCreate((c) => ({ ...c, state: "failed", tries: c.tries + 1, error }));
      if (!member) return fail("Open your ring first.");
      const redirect = !vowOf(d) && d.rewards === "redirect";
      if (redirect && !to) return fail("Find who the rewards go to first.");
      const name = d.name.trim();
      const symbol = d.ticker.trim().replace(/^\$/, "");
      if (!name) return fail("Give it a name.");
      if (!symbol) return fail("Give it a ticker.");
      if (bytes(name) > LIMITS.nameMax || bytes(symbol) > LIMITS.tickerMax) return fail("The name or the ticker is too long.");
      const extraBps = extraIn(d);
      const base = ring.feeFor(feeModeOf(d), extraBps);
      const { opening, feeBad, minutesBad } = openingIn(d, base);
      if (feeBad || minutesBad) return fail("Check the opening fee.");
      const first = lamportsOf(d.firstBuy);
      const pair = pairOf(d);
      const max = fillOf(base, pair, pair ? (pools.get(pair.mint) ?? null) : null);
      if (max !== null && first >= max) return fail(fillsText(max));
      // the coin takes Rings' claim key for this redirect as its creator key, asked for once the mint is known
      const claimKeyFor =
        redirect && to
          ? async (mint: Address) => {
              const r = await fetch("/api/curve/redirect", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ mint, to: { kind: to.kind, id: to.id, name: to.name } }),
              });
              const j = await r.json().catch(() => ({}));
              if (!r.ok || typeof j.key !== "string") throw new CurveError(j.error ?? "Rings couldn't take who the rewards go to. Try again.", r.status, j);
              return j.key as Address;
            }
          : undefined;
      try {
        const made = await member.create(
          { name, symbol, description: d.description.trim(), website: d.website.trim(), x: d.x.trim(), telegram: d.telegram.trim(), image: image ? { type: image.type, data: image.data } : null },
          opening,
          { onStep: (state) => setCreate((c) => ({ ...c, state, error: null })), firstBuy: first, rewards: feeModeOf(d), claimKeyFor, extraBps, pair: pair?.mint },
        );
        touch();
        const note = made.bought === null ? "Your first buy landed: its coins show in your ring once it catches up." : null;
        // keep the draft, the done screen shows the coin from it
        setCreate((c) => ({ ...c, state: "done", note, mint: made.mint, href: coinHref(made.mint), txHref: solscanTx(made.sig) }));
      } catch (e) {
        fail(errorText(e));
      }
    },
    [member, image, touch, pools],
  );

  return useMemo(() => {
    const pair = pairOf(draft);
    const pool = pair ? (pools.get(pair.mint) ?? null) : null;
    const cost = costs ? (pair ? costs.pair : costs.sol) : null;
    const first = lamportsOf(draft.firstBuy);
    const need = (cost?.total ?? 0n) + first;
    const have = member?.sol() ?? 0n;
    const short = need - have;
    const base = ring.feeFor(feeModeOf(draft), extraIn(draft));
    const fill = fillOf(base, pair, pool);
    const over = fill !== null && first >= fill;
    // a pair coin's curve is in its pair coin, in $
    const shape = pair ? { curveStart: unitMoney(PAIR_START, pairUnit(pair)), curveEnd: unitMoney(ring.endCap(PAIR_CURVE, PAIR_START), pairUnit(pair)) } : NEW_CURVE_TEXT;
    const redirect = !vowOf(draft) && draft.rewards === "redirect";
    const found = lookup.found;
    const picked = openingIn(draft, base);
    const { opening, feeBad, minutesBad } = picked;
    const recipient = feeRecipientOf(draft, found);
    void version;
    return {
      ...shape,
      startCap: pair ? shape.curveStart : startCap,
      pairPick: pairPickOf(pools),
      draft,
      imagePreview: image?.preview ?? null,
      imageError,
      limits: LIMITS,
      fees: FEES,
      rewardsPick: offered.kinds.length ? { ...REWARDS, intro: REDIRECT_INTRO, choices: [...REWARDS.choices, REDIRECT_CHOICE] } : REWARDS,
      vowsPick: vowsOf(draft),
      extraPick: extraPickOf(draft, recipient),
      extraOff: extraOffOf(draft),
      redirectPick: offered.kinds.length
        ? {
            kinds: offered.kinds.map((value) => ({ value, name: KIND_NAME[value] })),
            kind: lookup.kind,
            text: lookup.text,
            placeholder: PLACEHOLDER[lookup.kind],
            state: lookup.state,
            found: found && {
              avatar: found.avatar,
              handle: redirectName(found),
              display: found.display === found.name ? "" : found.display,
              // the whole address: it can't be changed later, so let them check it
              words: found.kind === "wallet" ? found.id : redirectWords(found),
              href: found.kind === "wallet" ? solscanAccount(found.id) : profileHref(found),
            },
            error: lookup.error,
            note: payNote(lookup.kind, offered.pays, pair, pool),
          }
        : null,
      redirectBad: redirect && !found,
      redirectBadText: redirect && !found ? "Find who the rewards go to first." : "",
      openingPick: openingPick(picked, base, recipient),
      feeProps: feeProps(base, feeModeOf(draft), opening?.feeBps, redirect ? (found ?? "the wallet or account you name") : null),
      costs: cost
        ? [
            { label: "Network fee", value: F.sol(cost.network) },
            { label: "Accounts rent", value: F.sol(cost.rent) },
            { label: "Metadata fee (Metaplex)", value: F.sol(cost.metadata) },
          ]
        : [],
      costTotal: cost ? F.sol(cost.total) : "",
      firstBuyTotal: first > 0n && cost ? F.sol(need) : null,
      firstBuyNote: over
        ? fillsText(fill)
        : `Your first buy goes in with the coin, before anyone else's, and pays ${feeText(base)}${opening ? ", not the opening fee" : ""}.${pair ? ` Its SOL is swapped into ${pair.symbol} through the pool first.` : ""}`,
      // blocks create too, same as a bad opening fee
      openingBad: feeBad || minutesBad || over,
      balanceOk: !!member && short <= 0n,
      shortBy: member && short > 0n ? F.sol(short) : null,
      create,
      onDraft: (v: Partial<Draft>) => {
        clearFailed();
        setDraft((d) => ({ ...d, ...v }));
      },
      onPickImage: pickImage,
      onCreate: (v: Partial<Draft>) => {
        const d = { ...draft, ...v };
        setDraft(d);
        void createCoin(d, found);
      },
      onRetryCreate: () => void createCoin(draft, found),
      onRedirectKind: (kind: RedirectKind) => {
        clearFailed();
        setLookup((l) => (l.kind === kind ? l : { kind, text: l.text, state: l.text.trim() ? "looking" : "idle", found: null, error: null }));
      },
      onRedirectText: (text: string) => {
        clearFailed();
        setLookup((l) => ({ ...l, text, state: text.trim() ? "looking" : "idle", found: null, error: null }));
      },
      onCopy: copyText,
    };
  }, [draft, image, imageError, costs, pools, member, create, pickImage, clearFailed, createCoin, version, offered, lookup, startCap]);
}
