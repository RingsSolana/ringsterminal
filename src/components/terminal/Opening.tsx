"use client";
// the opening fee line above the trade box, while a new coin's fee is still falling
import { clockText, feeText } from "@/lib/curve/opening";

const MONO = "'IBM Plex Mono',monospace";

// feeBps now, down to the coin's baseBps in `left` secs (out of `seconds`)
export type OpeningNow = { feeBps: number; baseBps: number; left: number; seconds: number };

export function OpeningLine({ now }: { now: OpeningNow | null }) {
  if (!now) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 7, padding: "10px 12px", background: "var(--open-tint)", border: "1px solid rgba(227,179,65,.32)", borderRadius: 2 }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: "2px 12px", fontSize: 13, fontWeight: 500 }}>
        <span>
          Buys and sells pay a <span style={{ color: "var(--open)" }}>{feeText(now.feeBps)} fee</span> now
        </span>
        <span style={{ fontFamily: MONO, fontSize: 11.5, fontVariantNumeric: "tabular-nums", color: "var(--grey)" }}>{`${feeText(now.baseBps)} in ${clockText(now.left)}`}</span>
      </div>
      <div aria-hidden="true" style={{ height: 4, borderRadius: 2, background: "var(--rule)", overflow: "hidden" }}>
        <div style={{ height: "100%", width: `${(now.left / now.seconds) * 100}%`, background: "var(--open)", borderRadius: 2, transition: "width 1s linear" }} />
      </div>
      <span style={{ fontSize: 12, lineHeight: 1.45, color: "var(--grey)" }}>It keeps falling by itself, and ends once the coin reaches its pool.</span>
    </div>
  );
}
