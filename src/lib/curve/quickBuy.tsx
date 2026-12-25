"use client";
// Quick buys from the ring, for the terminal's board and its search window: one amount (kept in this browser) and
// one buy at a time.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { address } from "@solana/kit";
import * as ring from "@/lib/curve/ring.mjs";
import { lamportsOf } from "@/lib/curve/amounts";
import { CurveError, NEW_CURVE, type PieceUpdate } from "@/lib/curve/member";
import { useRing } from "@/lib/curve/useRing";

type Quick = { mint: string | null; state: "idle" | "proving" | "sending" | "done" | "failed"; text: string };
type QuickBuy = {
  quickBuy: string;
  quickPresets: string[];
  quick: Quick;
  onQuickBuyAmount(amount: string): void;
  buy(mint: string, symbol?: string): Promise<void>;
};

const KEY = "rings.curve.quickBuy";
// a new curve fills with 88.6 SOL, 0.89 on devnet, so devnet gets smaller presets
const SMALL = ring.marketCap(NEW_CURVE) < 1_000_000_000n;
const DEFAULT = SMALL ? "0.01" : "0.1";
const PRESETS = SMALL ? ["0.01", "0.05", "0.1", "0.2"] : ["0.1", "0.5", "1", "2"];

const IDLE: Quick = { mint: null, state: "idle", text: "" };
const SHOWN = { done: 4_000, failed: 15_000 }; // ms the outcome stays on the button

const Ctx = createContext<QuickBuy | null>(null);

export function useQuickBuy(): QuickBuy {
  const c = useContext(Ctx);
  if (!c) throw new Error("useQuickBuy outside QuickBuyProvider");
  return c;
}

export function QuickBuyProvider({ children }: { children: ReactNode }) {
  const { ring: member, touch } = useRing();
  const [quickBuy, setQuickBuy] = useState(DEFAULT);
  const [quick, setQuick] = useState(IDLE);
  const busy = useRef(false);
  useEffect(() => setQuickBuy(localStorage.getItem(KEY) ?? DEFAULT), []);
  useEffect(() => {
    if (quick.state !== "done" && quick.state !== "failed") return;
    const timer = setTimeout(() => setQuick(IDLE), SHOWN[quick.state]);
    return () => clearTimeout(timer);
  }, [quick]);

  const buy = useCallback(
    async (mint: string, symbol = "coin") => {
      if (!member || busy.current) return;
      const lamports = lamportsOf(quickBuy);
      if (lamports === 0n) return setQuick({ mint, state: "failed", text: "Set a quick-buy amount" });
      if (lamports > member.sol()) return setQuick({ mint, state: "failed", text: "More than your ring holds" });
      const onPiece = (u: PieceUpdate) => setQuick({ mint, state: u.state === "proving" ? "proving" : "sending", text: u.state === "proving" ? "Proving" : u.state === "unknown" ? "Checking" : "Sending" });
      busy.current = true;
      setQuick({ mint, state: "proving", text: "Proving" });
      try {
        const res = await member.buy(address(mint), lamports, 100n, `Bought $${symbol}`, onPiece);
        touch();
        if (!res.refused.length && !res.unknown.length) return setQuick({ mint, state: "done", text: "Bought" });
        if (res.unknown.length && !res.landed.length) return setQuick({ mint, state: "failed", text: "Not confirmed yet: rescan your ring later" });
        setQuick({ mint, state: res.landed.length ? "done" : "failed", text: res.landed.length ? "Bought in part" : res.refused[0].error.message });
      } catch (e) {
        setQuick({ mint, state: "failed", text: e instanceof CurveError ? e.message : (e as Error).message });
      } finally {
        busy.current = false;
      }
    },
    [member, quickBuy, touch],
  );
  const onQuickBuyAmount = useCallback((v: string) => {
    setQuickBuy(v);
    localStorage.setItem(KEY, v);
  }, []);

  const value = useMemo(() => ({ quickBuy, quickPresets: PRESETS, quick, onQuickBuyAmount, buy }), [quickBuy, quick, onQuickBuyAmount, buy]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
