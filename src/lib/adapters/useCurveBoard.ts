"use client";
// Board data for curve.<host> and the terminal: every coin from useCurveCoins, filtered and sorted client side. the
// search window reuses the terminal board's rows, columns and rewards filter. amounts come in as lamport strings
import { useMemo, useState } from "react";
import * as F from "@/lib/format";
import { coinHref } from "@/lib/curve/links";
import * as ring from "@/lib/curve/ring.mjs";
import { feeText } from "@/lib/curve/opening";
import { feeProps } from "@/lib/curve/fees";
import { redirectName } from "@/lib/curve/redirect";
import { useQuickBuy } from "@/lib/curve/quickBuy";
import { listState, money, NEW_CURVE_TEXT, PAIRS, quoteOf, solShort, unitMoney, unitOf, unitShort, useCurveCoins, worthOf, type ApiCoin } from "./shared";

type Tab = "all" | "new" | "curve" | "pool" | "pair";
type Sort = "new" | "mcap" | "vol" | "progress";

const DAY = 86_400;
// opening fee at `now` (secs) while the coin is still opening, else 0
const openingBps = (c: ApiCoin, now: number) => (c.opening && !c.bonded ? ring.openingFee(c.opening, now - c.created, c.feeBps) : 0);

// the row both boards show; bps is what its trades pay right now. a pair coin's figures are in $ (its pair coin's)
const rowOf = (c: ApiCoin, rate: number | null, now: number, bps: number) => ({
  mint: c.mint,
  href: coinHref(c.mint),
  tk: `$${c.symbol}`,
  name: c.name || "Unnamed coin",
  img: c.image,
  quote: quoteOf(c.pair),
  mcap: unitMoney(c.marketCap, unitOf(c.pair, rate)),
  mcapUsd: null,
  pct: c.bonded ? 100 : c.progressBps / 100,
  phase: c.bonded ? "pool" : "curve",
  vol: unitMoney(c.volume24h, unitOf(c.pair, rate)),
  trades: c.trades,
  age: `${F.ago(c.created, now)} ago`,
  last: c.lastTrade ? `${F.ago(c.lastTrade, now)} ago` : null,
  feeProps: feeProps(c.feeBps, c.rewards, bps, c.redirect),
});
// terminal row, plus the opening fee while there is one. skew: server clock minus ours
export const deskRow = (c: ApiCoin, rate: number | null, now: number, skew: number) => {
  const bps = openingBps(c, now / 1000 + skew);
  return { ...rowOf(c, rate, now, bps), openingFee: bps > c.feeBps ? feeText(bps) : null };
};

const TABS: { id: Tab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "new", label: "New" },
  { id: "curve", label: "On the curve" },
  { id: "pool", label: "Migrated" },
  // the pair coins, while this network has a pair
  ...(PAIRS.size ? [{ id: "pair" as Tab, label: PAIRS.size === 1 ? `${[...PAIRS.values()][0].symbol} pairs` : "Pairs" }] : []),
];
const ORDERS: { id: Sort; label: string }[] = [
  { id: "new", label: "Newest" },
  { id: "mcap", label: "Market cap" },
  { id: "vol", label: "24h volume" },
  { id: "progress", label: "Closest to its pool" },
];
const PAGE = 48;

const FEES = { plain: feeText(ring.FEE_BPS), rewards: feeText(ring.feeFor("holders")) };
// who the card says gets the rewards: a redirect takes the creator's place. bps is the fee right now. while an
// opening fee runs, everything above Rings' 0.8% is theirs
const rewardsOf = ({ rewards, redirect, feeBps }: ApiCoin, bps: number) => {
  if (!rewards) return null;
  const part = feeText(Math.max(bps, feeBps) - ring.FEE_BPS);
  if (rewards === "holders") return { kind: "stakers", part, name: "stakers", avatar: null };
  if (rewards === "floor" || rewards === "loans") return { kind: rewards, part, name: rewards === "floor" ? "its floor" : "its loan pot", avatar: null };
  return redirect ? { kind: redirect.kind, part, name: redirectName(redirect), avatar: redirect.avatar } : { kind: "creator", part, name: "creator", avatar: null };
};
// closest to its pool, a tie goes to whichever traded last
const nearest = (coins: ApiCoin[]) =>
  coins.filter((c) => !c.bonded).reduce<ApiCoin | null>((a, c) => (!a || c.progressBps > a.progressBps || (c.progressBps === a.progressBps && (c.lastTrade ?? c.created) > (a.lastTrade ?? a.created)) ? c : a), null);

// curve.<host> board: every coin, PAGE cards at a time
export function useCurveBoard() {
  const { coins, rate, skew, failed, reload } = useCurveCoins();
  const [filter, setFilter] = useState<{ tab: Tab; sort: Sort; query: string }>({ tab: "all", sort: "new", query: "" });
  const [limit, setLimit] = useState(PAGE);
  return useMemo(() => {
    const now = Date.now();
    const all = coins ?? [];
    const inTab = (c: ApiCoin, tab: Tab) => tab === "all" || (tab === "new" ? now / 1000 - c.created < DAY : tab === "pool" ? c.bonded : tab === "pair" ? !!c.pair : !c.bonded);
    const q = filter.query.trim().toLowerCase();
    const key: Record<Sort, (c: ApiCoin) => number> = {
      new: (c) => c.created,
      mcap: (c) => worthOf(c, c.marketCap, rate),
      vol: (c) => worthOf(c, c.volume24h, rate),
      progress: (c) => (c.bonded ? -1 : c.progressBps),
    };
    const found = all
      .filter((c) => inTab(c, filter.tab) && (!q || c.name.toLowerCase().includes(q) || c.symbol.toLowerCase().includes(q) || c.mint.toLowerCase() === q))
      .sort((a, b) => key[filter.sort](b) - key[filter.sort](a));
    const busiest = Math.max(0, ...all.map((c) => worthOf(c, c.volume24h, rate)));
    const cardOf = (c: ApiCoin) => {
      const bps = openingBps(c, now / 1000 + skew);
      return {
        ...rowOf(c, rate, now, bps),
        isNew: inTab(c, "new"),
        heat: busiest ? Math.sqrt(worthOf(c, c.volume24h, rate) / busiest) : 0,
        opening: bps > c.feeBps ? { now: feeText(bps), own: feeText(c.feeBps) } : null,
        rewards: rewardsOf(c, bps),
        floor: c.floor ? `Floor ${unitShort(c.floor.held, unitOf(c.pair, null))}` : null,
        pot: c.loans ? `Pot ${unitShort(c.loans.pot, unitOf(c.pair, null))}` : null,
      };
    };
    const first = nearest(all);
    return {
      ...NEW_CURVE_TEXT,
      state: listState(coins, failed),
      stats: [
        { label: "Coins", value: F.int(all.length) },
        { label: "Migrated", value: F.int(all.filter((c) => c.bonded).length) },
        // no rate: the SOL coins' alone, pair coins' aren't in SOL
        { label: "Volume · 24h", value: rate ? F.usd(all.reduce((s, c) => s + worthOf(c, c.volume24h, rate), 0)) : money(String(all.reduce((s, c) => (c.pair ? s : s + BigInt(c.volume24h)), 0n)), null) },
      ],
      fees: FEES,
      hero: first && { ...cardOf(first), sol: `at ${first.pair ? unitMoney(first.endCap, unitOf(first.pair, rate)) : solShort(first.endCap)} market cap` },
      tabs: TABS.map((t) => ({ ...t, count: all.filter((c) => inTab(c, t.id)).length })),
      tab: filter.tab,
      sorts: ORDERS,
      sort: filter.sort,
      query: filter.query,
      rows: found.slice(0, limit).map(cardOf),
      found: found.length,
      hasMore: found.length > limit,
      onFilter: (f: { tab: string; sort: string; query: string }) => {
        setLimit(PAGE);
        setFilter({ tab: f.tab as Tab, sort: f.sort as Sort, query: f.query });
      },
      onLoadMore: () => setLimit((n) => n + PAGE),
      onRetry: () => void reload(),
      onCopy: (v: string) => void navigator.clipboard?.writeText(v).catch(() => {}),
    };
  }, [coins, rate, skew, failed, filter, limit, reload]);
}

// past this far to its pool a coin moves from the first column to the second
const HALFWAY_BPS = 5_000;
const COLUMN_ROWS = 40;
type Column = "new" | "curve" | "pool";
export const columnOf = (c: ApiCoin): Column => (c.bonded ? "pool" : c.progressBps < HALFWAY_BPS ? "new" : "curve");
// the "stakers earn" / "creator earns" filter, neither on lets every coin through. a coin that pays someone else
// doesn't count as the creator's
export const earnsPicked = (c: ApiCoin, stakers: boolean, creator: boolean) =>
  (!stakers && !creator) || (stakers && c.rewards === "holders") || (creator && c.rewards === "creator" && !c.redirect);
type Filters = { stakers: boolean; creator: boolean; capOver: string; volOver: string };
const NO_FILTERS: Filters = { stakers: false, creator: false, capOver: "", volOver: "" };
const SORTS: Record<string, { label: string; by: (c: ApiCoin, rate: number | null) => number }> = {
  newest: { label: "Newest", by: (c) => c.created },
  filled: { label: "Most filled", by: (c) => c.progressBps },
  migrated: { label: "Latest", by: (c) => c.bondedAt ?? c.created },
  vol: { label: "Volume", by: (c, rate) => worthOf(c, c.volume24h, rate) },
  mcap: { label: "Market cap", by: (c, rate) => worthOf(c, c.marketCap, rate) },
};
// per column, its default sort first
const COLUMN_SORTS: Record<Column, string[]> = { new: ["newest", "filled", "vol", "mcap"], curve: ["filled", "vol", "mcap", "newest"], pool: ["migrated", "vol", "mcap"] };

// terminal board: new / past halfway / migrated columns, with quick buy out of the ring
export function useCurveTerminalBoard() {
  const { coins, rate, skew, failed, reload } = useCurveCoins(3000);
  const { quickBuy, quickPresets, quick, onQuickBuyAmount, buy } = useQuickBuy();
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [sorts, setSorts] = useState<Record<Column, string>>({ new: "newest", curve: "filled", pool: "migrated" });

  return useMemo(() => {
    const now = Date.now();
    const over = (text: string, c: ApiCoin, v: string) => {
      const n = Number(text.replace(/,/g, ""));
      return !(n > 0) || worthOf(c, v, rate) > n;
    };
    const { stakers, creator, capOver, volOver } = filters;
    const narrowed = stakers || creator || Number(capOver.replace(/,/g, "")) > 0 || Number(volOver.replace(/,/g, "")) > 0;
    const all = (coins ?? []).filter((c) => earnsPicked(c, stakers, creator) && over(capOver, c, c.marketCap) && over(volOver, c, c.volume24h));
    const column = (key: Column, title: string, emptyText: string) => {
      const list = all.filter((c) => columnOf(c) === key);
      return {
        key,
        title,
        count: list.length,
        state: coins === null ? "loading" : list.length ? "live" : "empty",
        emptyText: narrowed ? "No match." : emptyText,
        sort: sorts[key],
        sorts: COLUMN_SORTS[key].map((id) => ({ id, label: SORTS[id].label })),
        rows: list
          .sort((a, b) => SORTS[sorts[key]].by(b, rate) - SORTS[sorts[key]].by(a, rate))
          .slice(0, COLUMN_ROWS)
          .map((c) => deskRow(c, rate, now, skew)),
      };
    };
    return {
      state: listState(coins, failed),
      columns: [
        column("new", "New", "No new coins yet."),
        column("curve", "Past halfway", "None past halfway yet."),
        column("pool", "Migrated", "None migrated yet."),
      ],
      quickBuy,
      quickPresets,
      quick,
      filters: { ...filters, unit: rate ? "$" : "SOL" },
      onFilters: (f: Partial<Filters>) =>
        setFilters((o) => ({ stakers: f.stakers ?? o.stakers, creator: f.creator ?? o.creator, capOver: f.capOver ?? o.capOver, volOver: f.volOver ?? o.volOver })),
      onSort: (key: string, id: string) => setSorts((o) => (COLUMN_SORTS[key as Column]?.includes(id) ? { ...o, [key]: id } : o)),
      onQuickBuy: (mint: string) => void buy(mint, coins?.find((c) => c.mint === mint)?.symbol),
      onQuickBuyAmount,
      onRetry: () => void reload(),
      onCopy: (v: string) => void navigator.clipboard?.writeText(v).catch(() => {}),
    };
  }, [coins, rate, skew, failed, filters, sorts, quickBuy, quickPresets, quick, onQuickBuyAmount, buy, reload]);
}
