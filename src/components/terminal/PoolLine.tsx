"use client";
// lines under a migrated coin's figures: the boost while it runs (pool buys the coin with its own SOL or pair coin and
// burns it), after that where the coin left its curve and what the boost burned
import { useEffect, useState, type CSSProperties } from "react";
import * as F from "@/lib/format";

export type PoolInfo = {
  since: string | null;
  leftAt: string | null;
  burnedPct: number; // % of the supply
  boost: { spent: number; total: number; ends: number; over: boolean } | null; // in unit, ends in unix secs
  unit?: string; // SOL unless it's a pair coin's
};

const MONO = "'IBM Plex Mono',monospace";
const title: CSSProperties = { fontSize: 13, fontWeight: 500 };
const small: CSSProperties = { fontFamily: MONO, fontSize: 11, color: "var(--grey)" };
const lines: CSSProperties = { display: "flex", flexDirection: "column", gap: 8 };

// secs left until `ends`, ticks every second while there is one
function useLeft(ends: number | null) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (ends === null) return;
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, [ends]);
  return ends === null ? 0 : Math.max(0, Math.ceil(ends - now));
}

export function PoolLine({ pool }: { pool: PoolInfo | null }) {
  const on = pool?.boost && !pool.boost.over ? pool.boost : null;
  const left = useLeft(on ? on.ends : null);
  if (!pool) return null;
  const burned = `${pool.burnedPct.toFixed(2)}% of the supply`;
  if (on) {
    const pct = Math.min(100, (on.spent / on.total) * 100);
    return (
      <div style={lines}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: "2px 12px" }}>
          <span style={title}>
            <span style={{ color: "var(--open)" }}>Boost</span>: the pool buys the coin and burns it
          </span>
          <span style={{ ...small, fontSize: 11.5, fontVariantNumeric: "tabular-nums" }}>
            {left > 0 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} left` : "Ending…"}
          </span>
        </div>
        <div
          role="progressbar" aria-label="Boost spent" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}
          style={{ height: 5, background: "var(--rule)", overflow: "hidden" }}
        >
          <div style={{ height: "100%", width: `${pct}%`, background: "var(--open)", transition: "width 420ms var(--ease-in)" }} />
        </div>
        <div style={{ ...small, display: "flex", justifyContent: "space-between", gap: 12 }}>
          <span>{`${F.amount(on.spent, 4)} of ${F.amount(on.total, 4)} ${pool.unit ?? "SOL"}`}</span>
          <span>{`${burned} burned`}</span>
        </div>
      </div>
    );
  }
  return (
    <div style={lines}>
      <span style={title}>{pool.since ? `Migrated on ${pool.since}` : "Migrated"}</span>
      <div aria-hidden="true" style={{ height: 5, background: "var(--ember)" }} />
      <span style={small}>
        {pool.leftAt ? `Left its curve at ${pool.leftAt} market cap. ` : ""}
        {pool.burnedPct > 0 ? `Its boost burned ${burned}.` : "It keeps trading here."}
      </span>
    </div>
  );
}
