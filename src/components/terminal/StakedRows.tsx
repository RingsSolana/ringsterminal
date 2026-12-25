// holding box when some of the coin is staked: staked and free-to-sell rows above the children
import type { CSSProperties, ReactNode } from "react";

const row: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: "0 12px" };
const value: CSSProperties = { fontFamily: "'IBM Plex Mono',monospace", fontVariantNumeric: "tabular-nums" };

export function StakedRows({ staked, free, children }: { staked: string; free: string; children?: ReactNode }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={row} title="Staked coins are yours, but can't be sold until you unstake them">
        <span style={{ color: "var(--grey)" }}>Staked</span>
        <span style={value}>{staked}</span>
      </div>
      <div style={row}>
        <span style={{ color: "var(--grey)" }}>Free to sell</span>
        <span style={value}>{free}</span>
      </div>
      {children}
    </div>
  );
}
