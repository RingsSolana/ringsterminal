"use client";
// coin tabs open in the terminal, plus the recently opened ones for the search window. this browser only (localStorage)
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export type Open = { mint: string; tk: string; img: string | null };
const KEY = "rings.curve.openCoins";
const RECENT = "rings.curve.recentCoins";
const MOST = 8;

const read = (key: string): Open[] => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(v) ? v.filter((c): c is Open => typeof c?.mint === "string" && typeof c?.tk === "string").slice(0, MOST) : [];
  } catch {
    return [];
  }
};
const keep = (key: string, list: Open[]) => {
  try {
    localStorage.setItem(key, JSON.stringify(list));
  } catch {}
};

// newest first
export const recentCoins = () => read(RECENT);
export const forgetRecentCoins = () => keep(RECENT, []);

// tk stays '' until the coin is read, so an address that isn't a coin never gets a tab
export function useOpenCoins({ mint, tk, img }: Open) {
  const router = useRouter();
  const [list, setList] = useState<Open[]>([]);
  useEffect(() => {
    const had = read(KEY);
    if (!tk) return setList(had);
    const i = had.findIndex((c) => c.mint === mint);
    const next = i >= 0 ? had.map((c, j) => (j === i ? { mint, tk, img } : c)) : [...had, { mint, tk, img }].slice(-MOST);
    keep(KEY, next);
    keep(RECENT, [{ mint, tk, img }, ...read(RECENT).filter((c) => c.mint !== mint)].slice(0, MOST));
    setList(next);
  }, [mint, tk, img]);

  const onCloseCoin = useCallback(
    (closed: string) => {
      const had = read(KEY);
      const i = had.findIndex((c) => c.mint === closed);
      if (i < 0) return;
      const next = had.filter((c) => c.mint !== closed);
      keep(KEY, next);
      setList(next);
      if (closed === mint) router.push(next.length ? `/token/${next[Math.min(i, next.length - 1)].mint}` : "/");
    },
    [mint, router],
  );
  return { openCoins: list.map((c) => ({ ...c, href: `/token/${c.mint}`, current: c.mint === mint })), onCloseCoin };
}
