"use client";
// curve.<host>/claim: a GitHub or X account that coins send their rewards to signs in, sees what's waiting for it
// and has it sent to a wallet. everything goes through /api/curve/claim. a pair coin's rewards are in its pair coin
// (USDC) and go out in it
import { useCallback, useEffect, useMemo, useState } from "react";
import { coinHref } from "@/lib/curve/links";
import { ADDRESS, SOCIAL_NAME, isSocial, redirectWords, type SocialKind } from "@/lib/curve/redirect";
import { usePoll } from "@/lib/hooks";
import * as F from "@/lib/format";
import { solscanTx } from "@/lib/network";
import { cutAddress, pairUnit, SOL_UNIT, sums, unitText, type ApiCoin } from "./shared";

type Account = { kind: SocialKind; id: string; name: string; display: string; avatar: string | null };
type Payment = { at: string; amount: string; wallet: string; sig: string | null; state: "sending" | "sent"; mint: string };
// a coin's min: the least it sends, in what it pays in (pair: that coin, null for SOL)
type Answer = {
  kinds: SocialKind[]; account: Account | null; payments?: Payment[]; min?: string;
  coins?: { mint: string; held: string; paid: string; sending: boolean; pair?: { symbol: string; decimals: number } | null; min?: string }[];
};
type Status = { tone: "busy" | "done" | "failed"; text: string; href: string | null } | null;

const PROBLEMS: Record<string, string> = {
  closed: "Signing in isn't open here right now.",
  busy: "Too many sign-ins from here. Try again in a few minutes.",
  cancelled: "Sign-in was cancelled.",
  expired: "The sign-in took too long. Try again.",
  failed: "Signing in didn't work. Try again.",
};

// GET without a body, POST with one. a refusal comes back as a plain Error with the server's text
async function claimApi(body?: Record<string, unknown>) {
  const r = await fetch("/api/curve/claim", body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? "Rings didn't answer. Try again.");
  return j;
}

export function useCurveClaim() {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [board, setBoard] = useState<Map<string, ApiCoin>>(new Map());
  const [problem, setProblem] = useState<string | null>(null);
  const [wallet, setWallet] = useState("");
  const [walletError, setWalletError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>(null);

  const read = useCallback(async () => {
    try {
      setAnswer(await claimApi());
    } catch (e) {
      setAnswer((a) => a ?? { kinds: [], account: null });
      setStatus((s) => s ?? { tone: "failed", text: (e as Error).message, href: null });
    }
  }, []);

  // ?problem= from a sign-in that went wrong: say it once, then drop it from the url
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const p = q.get("problem");
    if (p) {
      const kind = q.get("with");
      setProblem(PROBLEMS[p] ?? PROBLEMS.failed!);
      if (p === "failed" && isSocial(kind)) setProblem(`Signing in with ${SOCIAL_NAME[kind]} didn't work. Try again.`);
      history.replaceState(null, "", location.pathname);
    }
  }, []);

  const signedIn = !!answer?.account;
  const sending = !!answer?.coins?.some((c) => c.sending) || !!answer?.payments?.some((p) => p.state === "sending");
  usePoll(read, sending ? 5_000 : 20_000, [read]);
  usePoll(
    async () => {
      const r = await fetch("/api/curve/coins", { credentials: "omit" });
      if (r.ok) setBoard(new Map(((await r.json()).coins as ApiCoin[]).map((c) => [c.mint, c])));
    },
    60_000,
    [],
    signedIn,
  );

  // a claim in flight is done once nothing's marked sending anymore
  useEffect(() => {
    if (status?.tone !== "busy" || busy || sending) return;
    const last = answer?.payments?.find((p) => p.state === "sent");
    setStatus({ tone: "done", text: "Sent to your wallet.", href: last?.sig ? solscanTx(last.sig) : null });
  }, [status, busy, sending, answer]);

  const claim = useCallback(async () => {
    const to = wallet.trim();
    if (!ADDRESS.test(to)) return setWalletError("That isn't a wallet address.");
    setBusy(true);
    setWalletError(null);
    setStatus({ tone: "busy", text: `Sending to ${cutAddress(to)}`, href: null });
    try {
      const r = await claimApi({ action: "claim", wallet: to });
      setStatus({ tone: "busy", text: `Sending ${r.claims === 1 ? "one payment" : `${r.claims} payments`} to ${cutAddress(to)}`, href: null });
      await read();
    } catch (e) {
      const text = (e as Error).message;
      // nb: goes by the server's wording, there's no status left to check by here
      if (/wallet|address/i.test(text)) setWalletError(text);
      setStatus({ tone: "failed", text, href: null });
    } finally {
      setBusy(false);
    }
  }, [wallet, read]);

  const signOut = useCallback(async () => {
    await claimApi({ action: "signout" }).catch(() => {});
    setStatus(null);
    setWallet("");
    await read();
  }, [read]);

  return useMemo(() => {
    const account = answer?.account ?? null;
    const words = account ? redirectWords(account) : "";
    const min = BigInt(answer?.min ?? "1000000"); // 0.001 SOL until the server says otherwise
    const coin = (mint: string) => {
      const b = board.get(mint);
      const symbol = b?.symbol ?? "";
      return { tk: symbol ? `$${symbol}` : cutAddress(mint), name: b?.name ?? "", img: b?.image ?? null, mono: (symbol || mint).slice(0, 2).toUpperCase() };
    };
    const list = (answer?.coins ?? []).map((c) => ({ ...c, unit: c.pair ? pairUnit(c.pair) : SOL_UNIT, least: c.min ? BigInt(c.min) : min }));
    const unitAt = (mint: string) => list.find((c) => c.mint === mint)?.unit ?? (board.get(mint)?.pair ? pairUnit(board.get(mint)!.pair!) : SOL_UNIT);
    const coins = list.map((c) => ({ mint: c.mint, ...coin(c.mint), href: coinHref(c.mint), waiting: unitText(BigInt(c.held), c.unit), sent: unitText(BigInt(c.paid), c.unit), sending: c.sending }));
    const ready = list.filter((c) => !c.sending && BigInt(c.held) >= c.least).map((c) => ({ amount: BigInt(c.held), unit: c.unit }));
    const waiting = sums(list.map((c) => ({ amount: BigInt(c.held), unit: c.unit })));
    const sent = sums(list.map((c) => ({ amount: BigInt(c.paid), unit: c.unit })));
    const paired = list.find((c) => c.pair);
    const nowMs = Date.now();
    const typed = wallet.trim();
    return {
      title: "Claim your rewards",
      intro: "Coins on Rings Curve can send their rewards to a GitHub or X account, for good. If one sends them to yours, sign in to see what waits for you and have it sent to your wallet, in SOL" + (paired ? `, or in ${paired.unit.symbol} from a coin paired with it.` : "."),
      kinds: answer?.kinds ?? [],
      problem,
      account: account && { kind: account.kind, name: account.name, display: account.display || `@${account.name}`, avatar: account.avatar, words },
      coins,
      coinsNote: account && !coins.length ? `No coin sends its rewards to ${words} yet.` : null,
      totals: account ? [{ label: "Waiting", value: waiting }, { label: "Sent", value: sent }] : [],
      wallet,
      walletPlaceholder: "Your wallet address",
      walletError: walletError ?? (typed.length >= 32 && !ADDRESS.test(typed) ? "That isn't a wallet address." : null),
      canClaim: !!account && !busy && ready.length > 0 && ADDRESS.test(typed),
      claimLabel: busy ? "Sending…" : ready.length ? `Claim ${sums(ready)}` : "Nothing to claim yet",
      claimNote: `Sent within a minute, less two network fees. From ${F.sol(min)} a coin${paired ? `, ${unitText(paired.least, paired.unit)} on a ${paired.unit.symbol} coin` : ""}.`,
      status,
      payments: (answer?.payments ?? []).map((p, i) => {
        const at = Math.floor(Date.parse(p.at) / 1000);
        return { key: p.sig ?? `${p.mint}:${i}`, at: F.dayTime(at), ago: `${F.ago(at, nowMs)} ago`, tk: coin(p.mint).tk, amount: unitText(BigInt(p.amount), unitAt(p.mint)), to: cutAddress(p.wallet), href: p.sig ? solscanTx(p.sig) : null, state: p.state };
      }),
      loading: answer === null,
      onSignIn: (kind: SocialKind) => {
        location.href = `/api/curve/claim/login?kind=${kind}`;
      },
      onSignOut: () => void signOut(),
      onWallet: (text: string) => {
        setWallet(text);
        setWalletError(null);
      },
      onClaim: () => void claim(),
      onCopy: (text: string) => void navigator.clipboard?.writeText(text).catch(() => {}),
    };
  }, [answer, board, problem, wallet, walletError, busy, status, claim, signOut]);
}
