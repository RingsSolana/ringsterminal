"use client";
// Terminal search window: any coin by name, ticker or address, filtered and sorted here, plus the coins opened
// last and the board's quick buy.
import { useEffect, useMemo, useState } from "react";
import { coinHref } from "@/lib/curve/links";
import { forgetRecentCoins, recentCoins } from "@/lib/curve/openCoins";
import { useQuickBuy } from "@/lib/curve/quickBuy";
import { useRingProps } from "@/lib/curve/useRing";
import { listState, useCurveCoins, worthOf, type ApiCoin } from "./shared";
import { columnOf, deskRow, earnsPicked } from "./useCurveBoard";

type Stage = "new" | "half" | "pool";
type Sort = "match" | "vol" | "new" | "cap" | "far";
type Ask = { text: string; stage: Stage | null; stakers: boolean; creator: boolean; sort: Sort | null };

const ALL: Ask = { text: "", stage: null, stakers: false, creator: false, sort: null };
const MOST = 40;
const STAGES = { new: "new", half: "curve", pool: "pool" } as const;
const CHIPS = [
  { key: "new", label: "New" },
  { key: "half", label: "Past halfway" },
  { key: "pool", label: "Migrated" },
  { key: "stakers", label: "Stakers earn" },
  { key: "creator", label: "Creator earns" },
] as const;
const SORTS: { id: Sort; label: string }[] = [
  { id: "match", label: "Best match" },
  { id: "vol", label: "Volume" },
  { id: "new", label: "Newest" },
  { id: "cap", label: "Market cap" },
  { id: "far", label: "Most filled" },
];
const BY: Record<Sort, (c: ApiCoin, rate: number | null) => number> = {
  match: (c, rate) => worthOf(c, c.marketCap, rate),
  vol: (c, rate) => worthOf(c, c.volume24h, rate),
  new: (c) => c.created,
  cap: (c, rate) => worthOf(c, c.marketCap, rate),
  far: (c) => (c.bonded ? -1 : c.progressBps),
};

// not anchored on purpose, it also has to find the address in a pasted link
const ADDRESS_IN_TEXT = /[1-9A-HJ-NP-Za-km-z]{32,44}/;
// how well ticker/name match q (lowercase): 0 is best, -1 no match at all
const nearness = (c: ApiCoin, q: string) => {
  const tk = c.symbol.toLowerCase(), name = c.name.toLowerCase();
  return [tk === q, name === q, tk.startsWith(q), name.startsWith(q), name.includes(` ${q}`), tk.includes(q), name.includes(q)].indexOf(true);
};

export function useCurveSearch(open: boolean, onClose: () => void) {
  const { coins, rate, skew, failed, reload } = useCurveCoins(3000, open);
  const { quickBuy, quick, onQuickBuyAmount, buy } = useQuickBuy();
  const { ringState, onOpenRing } = useRingProps();
  const [ask, setAsk] = useState(ALL);
  const [cleared, setCleared] = useState(0);
  // starts from scratch every time it opens
  useEffect(() => {
    if (!open) setAsk(ALL);
  }, [open]);
  const recent = useMemo(
    () => (open ? recentCoins().filter((c) => !location.pathname.endsWith(c.mint)).map((c) => ({ ...c, href: coinHref(c.mint) })) : []),
    [open, cleared], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const props = useMemo(() => {
    const now = Date.now();
    const text = ask.text.trim();
    const q = text.replace(/^\$/, "").toLowerCase();
    const mint = text.match(ADDRESS_IN_TEXT)?.[0];
    const sorts = SORTS.filter((s) => q || s.id !== "match");
    const sort = sorts.find((s) => s.id === ask.sort)?.id ?? sorts[0].id;
    const { stage, stakers, creator } = ask;
    const found = (open ? (coins ?? []) : [])
      .map((c) => ({ c, near: !q || c.mint === mint ? 0 : nearness(c, q) }))
      .filter(({ c, near }) => c.mint === mint || (near >= 0 && (!stage || columnOf(c) === STAGES[stage]) && earnsPicked(c, stakers, creator)))
      .sort((a, b) => (sort === "match" ? a.near - b.near : 0) || BY[sort](b.c, rate) - BY[sort](a.c, rate) || b.c.created - a.c.created);
    const narrowed = !!stage || stakers || creator;
    const nothing = !coins?.length
      ? { title: "No coins yet", text: "Make the first one on Rings Curve." }
      : mint
        ? { title: "No Rings Curve coin at this address", text: "The terminal only has coins made on Rings Curve." }
        : q
          ? { title: `No coins match “${text.length > 32 ? `${text.slice(0, 32)}…` : text}”`, text: narrowed ? "Try it without the filters." : "Check the spelling, or paste the coin's address." }
          : { title: "No coins like that yet", text: "" };
    return {
      query: ask.text,
      onQuery: (v: string) => setAsk((a) => ({ ...a, text: v })),
      state: listState(coins, failed),
      onRetry: () => void reload(),
      chips: CHIPS.map((x) => ({ ...x, on: x.key === "stakers" ? stakers : x.key === "creator" ? creator : x.key === stage })),
      onChip: (key: string) =>
        setAsk((a) =>
          key === "stakers" ? { ...a, stakers: !a.stakers } : key === "creator" ? { ...a, creator: !a.creator } : { ...a, stage: a.stage === key ? null : (key as Stage) },
        ),
      onClearChips: () => setAsk((a) => ({ ...a, stage: null, stakers: false, creator: false })),
      sorts,
      sort,
      onSort: (id: string) => setAsk((a) => ({ ...a, sort: id as Sort })),
      recent,
      onClearRecent: () => {
        forgetRecentCoins();
        setCleared((n) => n + 1);
      },
      title: "Coins",
      count: coins === null ? null : found.length,
      rows: found.slice(0, MOST).map(({ c }) => deskRow(c, rate, now, skew)),
      more: found.length > MOST ? `${MOST} of ${found.length.toLocaleString("en-US")} shown. Type ${q ? "more " : ""}to narrow it down.` : "",
      empty: coins && !found.length ? nothing : null,
      quickBuy,
      onQuickBuyAmount,
      quick,
      onQuickBuy: (m: string) => void buy(m, coins?.find((c) => c.mint === m)?.symbol),
      ringHref: "/ring",
      onCopy: (v: string) => void navigator.clipboard?.writeText(v).catch(() => {}),
      onPick: onClose,
    };
  }, [open, coins, rate, skew, failed, reload, ask, recent, quickBuy, quick, onQuickBuyAmount, buy, onClose]);
  return { ...props, ringState, onOpenRing };
}
