"use client";
// devnet / experimental warning over every terminal and curve page until it's accepted in this browser. bump the key
// to show it to everyone again
import { useEffect, useRef, useState } from "react";
import { NETWORK } from "@/lib/network";

const NOTICE =
  NETWORK === "devnet"
    ? {
        key: "rings.terminal.devnet.v1",
        title: "The Rings terminal is on devnet for now",
        lead: "It only supports coins made on our devnet program, Rings Curve.",
        points: [
          "Our program runs on Helius's Custom Rings.",
          "Custom Rings only work on devnet today. The terminal won't be available on mainnet until Helius enables them there.",
          "It's still being tested, with devnet SOL and test coins: no real money.",
        ],
      }
    : {
        key: "rings.terminal.experimental.v1",
        title: "The Rings terminal is an experimental release",
        lead: "It is still being built and tested. Please proceed with caution.",
        points: [
          "Features can change, break or be taken offline without notice.",
          "Charts, prices and figures can be late or wrong. Check before you trade.",
          "Trades are real, on Solana mainnet, and can't be undone. Only use amounts you can afford to lose.",
        ],
      };

const CURVE_NOTICE: typeof NOTICE = {
  key: "rings.curve.devnet.v1",
  title: "Rings Curve is on devnet for now",
  lead: "Coins made here trade in the Rings terminal, with devnet SOL only.",
  points: [
    "Our program runs on Helius's Custom Rings.",
    "Custom Rings only work on devnet today. Rings Curve won't be available on mainnet until Helius enables them there.",
    "It's still being tested, with devnet SOL and test coins: no real money.",
  ],
};

export function ExperimentalNotice({ site }: { site: "curve" | "terminal" }) {
  const notice = site === "curve" ? CURVE_NOTICE : NOTICE;
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let seen = false;
    try {
      seen = localStorage.getItem(notice.key) === "1";
    } catch {
      // no storage (private window), so it shows every time
    }
    if (!seen) setOpen(true);
  }, [notice]);
  useEffect(() => {
    if (open) button.current?.focus();
  }, [open]);
  if (!open) return null;
  const accept = () => {
    try {
      localStorage.setItem(notice.key, "1");
    } catch {
      /* not kept: shown again next time */
    }
    setOpen(false);
  };
  const point: React.CSSProperties = { display: "flex", gap: 10, alignItems: "flex-start" };
  const dot: React.CSSProperties = { flex: "none", width: 5, height: 5, borderRadius: "50%", background: "var(--ember, #E8553B)", marginTop: 8 };
  return (
    <div role="presentation" style={{ position: "fixed", inset: 0, zIndex: 2000, background: "rgba(0,0,0,0.7)", display: "grid", placeItems: "center", padding: 16 }}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="xp-title"
        aria-describedby="xp-body"
        style={{ width: "min(480px, 100%)", background: "var(--black, #0e0e0e)", border: "1px solid var(--rule, #2a2a2a)", borderRadius: 10, boxShadow: "0 24px 64px rgba(0,0,0,0.6)", padding: 24, color: "var(--bone, #ece8e1)" }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, height: 22, padding: "0 8px", borderRadius: 11, border: "1px solid var(--ember, #E8553B)", background: "var(--ember-tint, rgba(232,85,59,0.12))", color: "var(--ember, #E8553B)", fontSize: 11, fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase" }}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 9v4" />
            <path d="M12 17h.01" />
            <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
          </svg>
          Experimental
        </div>
        <h2 id="xp-title" style={{ margin: "14px 0 0", fontSize: 22, fontWeight: 600, lineHeight: 1.25 }}>
          {notice.title}
        </h2>
        <div id="xp-body" style={{ marginTop: 14, display: "grid", gap: 10, fontSize: 14, lineHeight: 1.5, color: "var(--grey, #a6a29b)" }}>
          <p style={{ margin: 0 }}>{notice.lead}</p>
          {notice.points.map((text) => (
            <div key={text} style={point}>
              <span style={dot} />
              <span>{text}</span>
            </div>
          ))}
        </div>
        <button
          ref={button}
          type="button"
          onClick={accept}
          style={{ marginTop: 22, width: "100%", height: 44, borderRadius: 6, border: 0, background: "var(--ember, #E8553B)", color: "#fff", fontSize: 15, fontWeight: 600, cursor: "pointer" }}
        >
          I understand, continue
        </button>
      </div>
    </div>
  );
}
