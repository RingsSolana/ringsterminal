"use client";
// The ring page: balances only this browser can see. SOL and a pair coin (USDC) come in through the Rings balance only
// (the wallet covers what that can't, then one top-up moves it all in) and go out to a wallet in pieces. rescan
// rebuilds the record from the curve's history; stakes and coin rewards are in useCurveRingRewards
import { useCallback, useEffect, useMemo, useState } from "react";
import { address, type Address } from "@solana/kit";
import { coinHref } from "@/lib/curve/links";
import * as ring from "@/lib/curve/ring.mjs";
import * as pairs from "@/lib/curve/pairs.mjs";
import type { Pool } from "@/lib/curve/pairs.mjs";
import { CurveError, curveSdk, errorText, faucetClaim, faucetLeft, readCoin, readPairPool, type PieceUpdate } from "@/lib/curve/member";
import { useRing } from "@/lib/curve/useRing";
import { heldText } from "@/lib/curve/amounts";
import * as F from "@/lib/format";
import { ACCOUNT_FEE_FLOAT, buildDeposit, depositFeeFloat, publicSol, publicTokens, sendWire, SOL_MINT } from "@/core/chain";
import { NETWORK, solscanTx } from "@/lib/network";
import { cancelledText, useRings } from "@/lib/rings";
import { copyText, logoOf, PAIRS, pairUnit, SOL_UNIT, unitOf, unitText, useCurveCoins, type Unit } from "./shared";
import { useCurveRingRewards } from "./useCurveRingRewards";

type Kind = "entry" | "exit";
type Action = {
  kind: Kind | null;
  state: "idle" | "signing" | "proving" | "sending" | "done" | "failed";
  summary: string;
  error: string | null;
  href: string | null;
  pieces: { n: number; state: PieceUpdate["state"]; text: string; href: string | null }[];
};

const IDLE: Action = { kind: null, state: "idle", summary: "", error: null, href: null, pieces: [] };
// devnet faucet (/api/curve/faucet). Drip is its answer for this wallet, Tank what it has left ("off": no faucet here)
type Drip = { state: "idle" | "sending" | "sent" | "wait" | "failed"; note: string; href: string | null; nextAt: number };
const DRIP_IDLE: Drip = { state: "idle", note: "", href: null, nextAt: 0 };
type Tank = { left: bigint; amount: bigint; nextAt: number };
const FAUCET_SOL = "0.1";
const TANK_EVERY = 30_000;
// rounded down, so it never shows more than there is
const tankSol = (l: bigint) => `${(Math.floor(Number(l) / 1e7) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })} SOL`;
const inTime = (ms: number) => {
  const min = Math.max(1, Math.ceil(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.ceil(min / 60)} h`;
};
// left in the wallet after a deposit: tx fee and rent, plus the account key's fee float when that runs low (the
// account key pays for the top-up's split)
const WALLET_KEEP = 1_000_000n;
const READ_WAIT = 30_000;
// every digit, typed amounts get checked against these. decimals: SOL's unless it's a pair coin
const exactText = (l: bigint, decimals = 9) => {
  const one = 10n ** BigInt(decimals);
  return `${l / one}.${String(l % one).padStart(decimals, "0")}`.replace(/\.?0+$/, "");
};
// exact decimal parse, no floats involved. extra digits past the last place are dropped
const exactUnits = (v: string, decimals = 9) => {
  const m = new RegExp(`^(\\d*)\\.?(\\d{0,${decimals}})\\d*$`).exec(v.replace(/,/g, "").trim());
  return m ? BigInt(m[1] || 0) * 10n ** BigInt(decimals) + BigInt(m[2].padEnd(decimals, "0")) : 0n;
};
const errText = (e: unknown) => cancelledText(errorText(e));
const pairCalled = (symbol: string) => [...PAIRS.values()].find((p) => p.symbol === symbol);
// the add card's pair coin as last read: what the wallet and the Rings balance hold of it, and its top-up fee
type PairHeld = { mint: string; wallet: bigint | null; rings: bigint | null; fee: bigint | null };

export function useCurveRing() {
  const rings = useRings();
  const { ring: member, state: ringState, version, touch, close } = useRing();
  const { coins: board, rate } = useCurveCoins(15_000);
  const ringRewards = useCurveRingRewards({ member, board, rate, version, touch });
  const [action, setAction] = useState<Action>(IDLE);
  const [scan, setScan] = useState<{ state: "idle" | "scanning" | "done" | "error"; text: string }>({ state: "idle", text: "" });
  const [walletSol, setWalletSol] = useState<bigint | null>(null);
  const [ringsSol, setRingsSol] = useState<bigint | null>(null);
  const [accountSol, setAccountSol] = useState<bigint | null>(null);
  const [held, setHeld] = useState<{ mint: string; amount: bigint; r: ring.Reserves | null }[]>([]);
  const [values, setValues] = useState<Record<string, bigint>>({});
  // the pools behind a pair coin balance and the coins whose curves run in one, by pair mint
  const [pools, setPools] = useState<Map<string, Pool>>(new Map());
  // what the take out sends and what the add card puts in: SOL or a pair coin's symbol
  const [outAsset, setOutAsset] = useState("SOL");
  const [addAsset, setAddAsset] = useState("SOL");
  const [addHeld, setAddHeld] = useState<PairHeld | null>(null);
  const [amounts, setAmounts] = useState({ entry: "", exit: "" });
  const [drip, setDrip] = useState<Drip>(DRIP_IDLE);
  const [tank, setTank] = useState<Tank | "off" | null>(null);

  useEffect(() => setDrip(DRIP_IDLE), [rings.address]);

  useEffect(() => {
    if (NETWORK !== "devnet" || !rings.address) return;
    let live = true;
    const read = () =>
      faucetLeft().then(
        (t) => live && setTank({ left: BigInt(t.left), amount: BigInt(t.amount), nextAt: t.nextAt ?? 0 }),
        (e) => {
          // 404: this server runs no faucet
          if (live && e instanceof CurveError && e.status === 404) setTank("off");
        },
      );
    void read();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void read();
    }, TANK_EVERY);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [rings.address, version]);

  // the wallet's public SOL; once the Rings balance is unlocked also its SOL and the account key's public SOL
  useEffect(() => {
    let live = true;
    void (async () => {
      const client = await curveSdk();
      if (rings.address) setWalletSol(await publicSol(client, address(rings.address)).catch(() => null));
      const s = rings.session;
      if (s) {
        const [notes, keySol] = await Promise.all([
          ring.mainPoolSol(client, s.account).catch(() => null),
          publicSol(client, address(s.accountAddress)).catch(() => null),
        ]);
        if (live) {
          setRingsSol(notes ? notes.reduce((t, n) => t + n.utxo.amount, 0n) : null);
          setAccountSol(keySol);
        }
      } else {
        setRingsSol(null);
        setAccountSol(null);
      }
    })();
    return () => {
      live = false;
    };
  }, [rings.address, rings.session, version]);

  useEffect(() => {
    const pair = pairCalled(addAsset);
    if (!pair) return;
    let live = true;
    void (async () => {
      const client = await curveSdk();
      const s = rings.session;
      const mint = address(pair.mint);
      const [wallet, notes, fee] = await Promise.all([
        rings.address ? publicTokens(client, address(rings.address), mint).catch(() => null) : null,
        s ? ring.mainPoolNotes(client, s.account, mint).catch(() => null) : null,
        member ? member.topUpFee(mint).catch(() => null) : null,
      ]);
      if (live) setAddHeld({ mint, wallet, rings: notes && notes.reduce((t, n) => t + n.utxo.amount, 0n), fee });
    })();
    return () => {
      live = false;
    };
  }, [rings.address, rings.session, member, version, addAsset]);

  // every coin held with its curve, read again whenever the ring changes
  useEffect(() => {
    let live = true;
    if (!member) return;
    void (async () => {
      const client = await curveSdk();
      const out: { mint: string; amount: bigint; r: ring.Reserves | null }[] = [];
      const coins = member.coins();
      for (const c of coins) {
        if (PAIRS.has(c.mint)) continue;
        try {
          out.push({ mint: c.mint, amount: c.amount, r: (await readCoin(client, c.mint)).r });
        } catch {
          out.push({ mint: c.mint, amount: c.amount, r: null });
        }
      }
      const need = new Set([...coins.filter((c) => PAIRS.has(c.mint)).map((c) => c.mint), ...out.flatMap((h) => (h.r?.pair ? [h.r.pair.mint] : []))]);
      const got = new Map<string, Pool>();
      for (const m of need) await readPairPool(client, m as Address).then((p) => got.set(m, p), () => {});
      if (live) {
        setHeld(out);
        setPools(got);
      }
    })();
    return () => {
      live = false;
    };
  }, [member, version]);

  // what each coin sells for right now, redone every second while an opening fee is still falling
  useEffect(() => {
    if (!member) return;
    // sets the values, returns true while some opening fee still falls
    const revalue = () => {
      const now = member.chainNow();
      const out: Record<string, bigint> = {};
      for (const { mint, amount, r } of held) {
        try {
          const got = r ? ring.quoteSell(ring.tradingAt(r, now), amount).solOut : 0n;
          // a pair coin's sell swaps back into SOL
          const pool = r?.pair && pools.get(r.pair.mint);
          out[mint] = !r?.pair ? got : pool ? pairs.quotePool(pool, r.pair.mint, got) : 0n;
        } catch {
          out[mint] = 0n;
        }
      }
      setValues(out);
      return held.some(({ r }) => r?.opening && !r.bonded && now < Number(r.created_at) + r.opening.seconds);
    };
    if (!revalue()) return;
    const t = setInterval(() => {
      if (!revalue()) clearInterval(t);
    }, 1000);
    return () => clearInterval(t);
  }, [member, held, pools]);

  const pieceView = (pieces: Action["pieces"], u: PieceUpdate, unit: Unit) => {
    const size = u.amount === undefined ? "" : unitText(u.amount, unit, 4);
    const text = u.state === "refused" ? (u.error?.message ?? size) : u.state === "unknown" ? `${size} sent; its answer was lost, so the chain is checked` : size;
    const next = [...pieces];
    next[u.n] = { n: u.n + 1, state: u.state, text, href: u.sig ? solscanTx(u.sig) : null };
    return next;
  };

  // one amount of SOL or the add card's pair coin into the ring, always through the Rings balance. whatever that can't
  // cover (amount + relay fee) gets deposited from the wallet first, with the account key's fee float, then one top-up
  // moves the whole amount in. a deposit that landed is never sent twice: a retry finds it sitting in the Rings balance
  const add = useCallback(
    async (amount: string) => {
      const pair = pairCalled(addAsset);
      const asset = pair ? address(pair.mint) : SOL_MINT;
      const shown = (v: bigint) => (pair ? unitText(v, pairUnit(pair), 4) : F.sol(v, 4));
      const units = exactUnits(amount, pair ? pair.decimals : 9);
      const s = rings.session;
      if (!member || !s || units === 0n) return;
      let pieces: Action["pieces"] = [];
      const step = (i: number, state: PieceUpdate["state"], text: string, sig?: string) => {
        pieces = [...pieces];
        pieces[i] = { n: i + 1, state, text, href: sig ? solscanTx(sig) : null };
        return pieces;
      };
      const into = `${shown(units)} into your ring`;
      let gap = 0n;
      let deposited = false;
      setAction({ ...IDLE, kind: "entry", state: "proving", summary: "Reading your Rings balance" });
      try {
        const client = await curveSdk();
        const [fee, notes] = await Promise.all([member.topUpFee(asset), ring.mainPoolNotes(client, s.account, asset)]);
        const have = notes.reduce((t, n) => t + n.utxo.amount, 0n);
        gap = units + fee > have ? units + fee - have : 0n;
        if (gap > 0n) {
          const toRings = `${shown(gap)} into your Rings balance`;
          setAction({ ...IDLE, kind: "entry", state: "signing", summary: `Step 1 of 2: ${toRings}` });
          const wallet = s.wallet.address as Address;
          const account = s.accountAddress as Address;
          // the float is SOL, a token deposit spends none of the wallet's besides it
          const float = await depositFeeFloat(s.client, wallet, account, pair ? 0n : gap);
          const unsigned = await buildDeposit(s.client, {
            wallet,
            mint: asset,
            amount: gap,
            recipientSeed: s.keys.accountSeed,
            topUp: float ? { to: account, lamports: float } : undefined,
          });
          const signed = await s.wallet.signTransaction(unsigned);
          setAction({ ...IDLE, kind: "entry", state: "sending", summary: "Sending", pieces: step(0, "sending", toRings) });
          const { signature, slot } = await sendWire(s.client, signed);
          deposited = true;
          setAction({ ...IDLE, kind: "entry", state: "sending", summary: "Waiting for your Rings balance to show it", pieces: step(0, "landed", toRings, signature) });
          await Promise.race([ring.mainPoolNotes(client, s.account, asset, slot).catch(() => null), new Promise((r) => setTimeout(r, READ_WAIT))]);
        }
        const i = gap > 0n ? 1 : 0;
        const show = (state: PieceUpdate["state"], sig?: string) => (gap > 0n ? step(i, state, into, sig) : []);
        setAction({ ...IDLE, kind: "entry", state: "proving", summary: "Proving the move into your ring", pieces: show("proving") });
        const onStep = (st: "splitting" | "proving" | "sending") => {
          const sending = st === "sending";
          const summary = st === "splitting" ? "Setting the amount aside in your Rings balance" : sending ? "Sending" : "Proving the move into your ring";
          setAction({ ...IDLE, kind: "entry", state: sending ? "sending" : "proving", summary, pieces: show(sending ? "sending" : "proving") });
        };
        const sig = await member.topUp(s, units, `Added ${shown(units)} through the Rings balance`, { onStep, asset, fee });
        touch();
        setAmounts((a) => ({ ...a, entry: "" }));
        setAction({ ...IDLE, kind: "entry", state: "done", summary: `${shown(units)} added to your ring`, href: solscanTx(sig), pieces: show("landed", sig) });
      } catch (e) {
        if (deposited) touch();
        if (gap > 0n) step(deposited ? 1 : 0, "refused", deposited ? into : `${shown(gap)} into your Rings balance`);
        const why = errText(e);
        setAction({
          ...IDLE,
          kind: "entry",
          state: "failed",
          error: deposited ? `${shown(gap)} is in your Rings balance, but the move into your ring failed: ${why}` : why,
          pieces: gap > 0n ? pieces : [],
        });
      }
    },
    [member, rings.session, touch, addAsset],
  );

  const exit = useCallback(
    async (amount: string, to: string) => {
      const pair = pairCalled(outAsset);
      const unit = pair ? pairUnit(pair) : SOL_UNIT;
      const units = exactUnits(amount, unit.decimals);
      if (!member || units === 0n) return;
      let dest;
      try {
        dest = address(to.trim());
      } catch {
        return setAction({ ...IDLE, kind: "exit", state: "failed", error: "That isn't a Solana address." });
      }
      let pieces: Action["pieces"] = [];
      setAction({ ...IDLE, kind: "exit", state: "proving", summary: "Proving the exit" });
      try {
        const text = `Took ${unitText(units, unit, 4)} out`;
        const onPiece = (u: PieceUpdate) => {
          pieces = pieceView(pieces, u, unit);
          setAction((a) => ({ ...a, state: u.state === "proving" ? "proving" : "sending", summary: "Sending", pieces }));
        };
        const res = pair ? await member.exitPair(dest, pair.mint, units, text, onPiece) : await member.exit(dest, units, text, onPiece);
        touch();
        const out = res.landed.length;
        const all = out + res.refused.length + res.unknown.length;
        // the field keeps only what didn't go, so "Try again" can't take out twice what already left
        const missed = res.unknown.length ? 0n : res.refused.reduce((s, r) => s + r.amount, 0n);
        setAmounts((a) => ({ ...a, exit: missed ? exactText(missed, unit.decimals) : "" }));
        if (!res.refused.length && !res.unknown.length) setAction((a) => ({ ...a, state: "done", summary: `${unitText(units - res.kept, unit, 4)} out to ${F.shortAddress(dest)}${res.kept ? "; the rest is too small for its own fee and stays in your ring" : ""}`, href: res.landed[0] ? solscanTx(res.landed[0].sig) : null }));
        // never "failed" here, its "Try again" would resend the whole amount while a piece might already be out
        else if (res.unknown.length) setAction((a) => ({ ...a, state: "done", summary: `${out} of ${all} pieces out; ${res.unknown.length} not confirmed yet: rescan your ring later to see whether ${res.unknown.length === 1 ? "it" : "they"} left.`, href: res.landed[0] ? solscanTx(res.landed[0].sig) : null }));
        else setAction((a) => ({ ...a, state: "failed", summary: `${out} of ${all} pieces out; the rest stays in your ring.`, error: res.refused[0].error.message }));
      } catch (e) {
        setAction((a) => ({ ...a, state: "failed", error: errText(e) }));
      }
    },
    [member, touch, outAsset],
  );

  const claimFaucet = useCallback(async () => {
    const to = rings.address;
    if (!to) return;
    setDrip({ ...DRIP_IDLE, state: "sending" });
    try {
      const r = await faucetClaim(to);
      setDrip({ state: "sent", note: `${F.sol(BigInt(r.lamports), 4)} sent to your wallet. Add it to your ring below.`, href: solscanTx(r.sig), nextAt: r.nextAt });
    } catch (e) {
      const data = e instanceof CurveError ? e.data : {};
      const msg = String((e as Error)?.message ?? e).replace(/\s*Try again\.?$/i, "");
      if (typeof data.nextAt === "number") setDrip({ state: "wait", note: msg, href: typeof data.sig === "string" ? solscanTx(data.sig) : null, nextAt: data.nextAt });
      else if (data.empty === true) setDrip(DRIP_IDLE);
      else setDrip({ ...DRIP_IDLE, state: "failed", note: msg });
    }
    touch();
  }, [rings.address, touch]);

  const rescan = useCallback(async () => {
    if (!member) return;
    setScan({ state: "scanning", text: "Reading the curve's history…" });
    try {
      const r = await member.rescan();
      touch();
      setScan({ state: "done", text: `${F.int(r.notes)} notes found, ${F.int(r.unspent)} unspent` });
    } catch (e) {
      setScan({ state: "error", text: errText(e) });
    }
  }, [member, touch]);

  const faucet = useMemo(() => {
    if (NETWORK !== "devnet" || !rings.address || tank === "off") return null;
    const now = Date.now();
    const d = drip.nextAt && drip.nextAt <= now ? DRIP_IDLE : drip;
    const next = Math.max(d.nextAt, tank?.nextAt ?? 0) - now;
    const busy = d.state === "sending";
    const empty = !!tank && tank.left < tank.amount;
    return {
      left: tank ? tankSol(tank.left) : null,
      label: busy ? "Sending…" : next > 0 ? `Next in ${inTime(next)}` : empty ? "Empty" : d.state === "failed" ? "Try again" : `Get ${FAUCET_SOL} SOL`,
      note:
        d.note ||
        (next > 0 ? "Your network claimed today." : empty ? "The faucet is empty for now." : `${FAUCET_SOL} SOL to your wallet, once a day. Then add it to your ring below.`),
      tone: d.state === "sent" ? "up" : d.state === "failed" ? "down" : "grey",
      href: d.href,
      busy,
      quiet: !busy && (next > 0 || empty),
    };
  }, [rings.address, tank, drip]);

  return useMemo(() => {
    // version and ringState are only here to redo this when the ring changes
    void version;
    void ringState;
    const byMint = new Map((board ?? []).map((c) => [c.mint, c]));
    const all = member?.coins() ?? [];
    const coins = all.filter((c) => !PAIRS.has(c.mint));
    const solHeld = member?.sol() ?? 0n;
    const fee = 10_000n; // lamports, a rough relay fee
    // a pair coin balance, worth what its pool gives in SOL for it
    const pairBalances = all.flatMap((c) => {
      const p = PAIRS.get(c.mint);
      const pool = p && pools.get(p.mint);
      return p ? [{ pair: p, unit: pairUnit(p), amount: c.amount, sol: pool ? pairs.quotePool(pool, p.mint, c.amount) : null }] : [];
    });
    const outPair = pairBalances.find((x) => x.pair.symbol === outAsset);
    const exitMax = outPair ? outPair.amount : solHeld;
    const outDecimals = outPair ? outPair.unit.decimals : 9;
    // what an activity's coin counts in, a pair coin's curve and floor pay in its pair coin
    const unitOfCoin = (mint?: string) => {
      const b = mint ? byMint.get(mint) : undefined;
      return b?.pair ? unitOf(b.pair, null) : SOL_UNIT;
    };
    // the add card: SOL, or a pair coin w/ its own fee once it's read (a wallet keeps none of a coin, the fees are SOL)
    const addPair = pairCalled(addAsset);
    const addUnit = addPair ? pairUnit(addPair) : SOL_UNIT;
    const addPairHeld = addPair && addHeld?.mint === addPair.mint ? addHeld : null;
    const addFee = addPair ? (addPairHeld?.fee ?? null) : fee;
    const shown = (v: bigint) => (addPair ? unitText(v, addUnit, 4) : F.sol(v, 4));
    const walletHas = addPair ? (addPairHeld?.wallet ?? null) : walletSol;
    const ringsHas = addPair ? (addPairHeld?.rings ?? null) : ringsSol;
    // what can go in: the Rings balance plus the wallet minus what it keeps, less the relay fee twice for margin
    const keep = addPair ? 0n : WALLET_KEEP + (accountSol === null || accountSol < ACCOUNT_FEE_FLOAT / 2n ? ACCOUNT_FEE_FLOAT : 0n);
    const fromWallet = walletHas !== null && walletHas > keep ? walletHas - keep : 0n;
    const fromRings = ringsHas ?? 0n;
    const margin = (addFee ?? 0n) * 2n;
    const entryMax = fromRings + fromWallet > margin ? fromRings + fromWallet - margin : 0n;
    const want = exactUnits(amounts.entry, addUnit.decimals);
    const ringsPart = want + (addFee ?? 0n) < fromRings ? want + (addFee ?? 0n) : fromRings;
    const walletPart = want + (addFee ?? 0n) - ringsPart;
    const route =
      want === 0n || want > entryMax || addFee === null
        ? null
        : walletPart === 0n
          ? "All from your Rings balance"
          : ringsPart === 0n
            ? `${shown(walletPart)} from your wallet`
            : `${shown(ringsPart)} from your Rings balance, ${shown(walletPart)} from your wallet`;
    const quotes = ["SOL", ...[...PAIRS.values()].map((p) => p.symbol)];
    return {
      balance: {
        sol: F.sol(solHeld, 4),
        solUsd: null,
        coinsValue: coins.length && coins.every((c) => c.mint in values) ? F.sol(coins.reduce((t, c) => t + values[c.mint], 0n), 4) : null,
        coins: coins.map((c) => {
          const b = byMint.get(c.mint);
          return {
            mint: c.mint,
            tk: b ? `$${b.symbol}` : F.shortAddress(c.mint),
            name: b?.name ?? "",
            img: b?.image ?? null,
            amount: heldText(c.amount),
            valueSol: F.sol(values[c.mint] ?? 0n, 4),
            href: coinHref(c.mint),
          };
        }),
        pairs: pairBalances.map((x) => ({ tk: x.pair.symbol, img: logoOf(x.pair.symbol), amount: unitText(x.amount, x.unit, 2), valueSol: x.sol === null ? null : F.sol(x.sol, 4) })),
      },
      add: {
        walletSol: walletSol === null ? null : F.sol(walletSol, 4),
        // null = still locked, which the SOL read says
        ringsBalance: ringsSol === null ? null : ringsHas === null ? "—" : shown(ringsHas),
        minEntry: addPair ? `0.01 ${addPair.symbol}` : "0.001 SOL",
        entryMax: (walletHas === null && ringsHas === null) || addFee === null ? null : `${exactText(entryMax, addUnit.decimals)} ${addUnit.symbol}`,
        overMsg: `Up to ${shown(entryMax)}${!addPair && walletSol ? `: ${F.sol(keep, 4)} stays in your wallet for network fees.` : "."}`,
        route,
        ...(addPair ? { wallet: walletHas === null ? "—" : shown(walletHas), note: `Its relay fee is paid in ${addPair.symbol}. The network fees are paid in SOL from your wallet.` } : {}),
        ...(PAIRS.size ? { assets: quotes, asset: addPair ? addPair.symbol : "SOL", unit: addUnit.symbol, logos: Object.fromEntries(quotes.map((tk) => [tk, logoOf(tk)])) } : {}),
      },
      out: {
        to: rings.address ?? "",
        max: `${exactText(exitMax, outDecimals)} ${outPair ? outPair.pair.symbol : "SOL"}`,
        asset: outPair ? outPair.pair.symbol : "SOL",
        assets: ["SOL", ...pairBalances.map((x) => x.pair.symbol)],
        logos: Object.fromEntries(["SOL", ...pairBalances.map((x) => x.pair.symbol)].map((tk) => [tk, logoOf(tk)])),
      },
      onOutAsset: (asset: string) => {
        setOutAsset(asset === "SOL" || PAIRS.size === 0 ? "SOL" : asset);
        setAmounts((a) => ({ ...a, exit: "" }));
      },
      onAddAsset: (asset: string) => {
        setAddAsset(pairCalled(asset) ? asset : "SOL");
        setAmounts((a) => ({ ...a, entry: "" }));
      },
      faucet,
      onFaucet: () => void claimFaucet(),
      amounts,
      action,
      scan,
      activity: (member?.activity() ?? []).map((a) => ({
        time: F.dayTime(Math.floor(a.at / 1000)),
        ago: `${F.ago(Math.floor(a.at / 1000), Date.now())} ago`,
        kind: a.kind,
        text: a.text,
        amount:
          // a hand in is a share of the floor: small, so six places
          a.kind === "handIn" && a.sol ? unitText(a.sol, unitOfCoin(a.mint))
          : ["sell", "handIn", "stake", "unstake", "borrow", "repay"].includes(a.kind) ? `${F.amount(Number(a.amount) / 1e6, 2)} tokens`
          // an exit or top-up of a pair coin names its mint, a claim names the coin
          : (a.kind === "exit" || a.kind === "topUp") && a.mint && PAIRS.has(a.mint) ? unitText(a.amount, pairUnit(PAIRS.get(a.mint)!), 4)
          : a.kind === "claim" ? unitText(a.amount, unitOfCoin(a.mint), 4)
          : F.sol(BigInt(a.amount), 4),
        href: a.sig ? solscanTx(a.sig) : null,
      })),
      onEnter: (amount: string) => void add(amount),
      onExit: (amount: string, to: string) => void exit(amount, to),
      onAmount: (what: "entry" | "exit", value: string) => setAmounts((a) => ({ ...a, [what]: String(value) })),
      onMax: (what: "entry" | "exit") => {
        const max = what === "entry" ? entryMax : exitMax;
        setAmounts((a) => ({ ...a, [what]: exactText(max, what === "entry" ? addUnit.decimals : outDecimals) }));
      },
      onRescan: () => void rescan(),
      onForget: () => void close(),
      onUnlockRings: () => void rings.unlock(),
      onCopy: copyText,
      ringRewards,
    };
  }, [version, board, member, ringState, walletSol, ringsSol, accountSol, values, pools, outAsset, addAsset, addHeld, amounts, rings, action, scan, faucet, add, exit, claimFaucet, rescan, close, ringRewards]);
}
