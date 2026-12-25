"use client";
// p&l cards: your profit/loss on a coin as a picture to post. the coin page's header figure and the holding box get a
// share button that opens it. coin, p&l in % and SOL or USD, in/out, terminal.rings.run, drawn on a canvas in the
// browser (1200x675, at 2x so it stays sharp) in the brand colours. amounts can be hidden so only the % shows.
// copy, save or post on X (the picture gets copied first so you can paste it in). making it uploads nothing
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type PnlData = {
  mint: string;
  tk: string;
  name?: string | null;
  img?: string | null;
  // SOL in (fees incl.), SOL out, and what the part still held is worth
  bought: number;
  sold: number;
  holdingSol: number;
  pnlSol: number; // realized + on what's held
  solUsd: number;
  priv?: boolean; // traded from a private ring, the card says so
  typed?: boolean; // ticker in the creator's own case instead of caps
  devnet?: boolean; // card + post get a devnet tag
};

const BLACK = "#0E0E0E";
const BONE = "#F3F1EC";
const GREY = "#A6A29B";
const EMBER = "#E84125";
const UP = "#4FD69C";
const DOWN = "#FF7A6B";
const RULE = "#2A2A2A";
const OPEN = "#E3B341";
const OPEN_TINT = "rgba(227,179,65,.12)";
const W = 1200;
const H = 675;
const SCALE = 2;
const WIDE = "RingsCardWide";
const MONO = "RingsCardMono";
const MINUS = "−";

// ---------------------------------------------------------------- numbers ----
function compactSol(v: number) {
  const a = Math.abs(v);
  if (!isFinite(v) || a === 0) return "0";
  if (a >= 1e6) return (a / 1e6).toFixed(2) + "M";
  if (a >= 1e4) return (a / 1e3).toFixed(1) + "K";
  if (a >= 100) return a.toFixed(1);
  if (a >= 1) return a.toFixed(2);
  if (a >= 0.001) return a.toFixed(3);
  return a.toPrecision(2);
}
function usdText(v: number) {
  const a = Math.abs(v);
  if (!isFinite(v) || a === 0) return "$0";
  return "$" + (a >= 1e9 ? (a / 1e9).toFixed(2) + "B" : a >= 1e6 ? (a / 1e6).toFixed(2) + "M" : a >= 1e4 ? (a / 1e3).toFixed(1) + "K" : a >= 1 ? a.toFixed(2) : a.toFixed(3));
}
const sign = (v: number) => (v > 0 ? "+" : v < 0 ? MINUS : "");
function pctText(p: number) {
  const a = Math.abs(p);
  const s = a >= 10_000 ? Math.round(a).toLocaleString("en-US") : a >= 100 ? a.toFixed(0) : a >= 10 ? a.toFixed(1) : a.toFixed(2);
  return sign(p) + s + "%";
}
export const pnlPct = (d: Pick<PnlData, "bought" | "pnlSol">) => (d.bought > 0 ? (d.pnlSol / d.bought) * 100 : null);
const ticker = (d: PnlData) => "$" + (d.typed ? d.tk : d.tk.toUpperCase());

// ---------------------------------------------------------------- drawing ----
let fonts: Promise<void> | null = null;
// brand fonts for the canvas, under our own family names (the build renames the page's faces)
function loadFonts() {
  fonts ??= (async () => {
    if (typeof FontFace === "undefined") return;
    const faces = [
      new FontFace(WIDE, "url(/fonts/archivo-var-latin.woff2)", { weight: "100 900", stretch: "62% 125%" }),
      new FontFace(MONO, "url(/fonts/plex-mono-400-latin.woff2)", { weight: "400" }),
      new FontFace(MONO, "url(/fonts/plex-mono-500-latin.woff2)", { weight: "500" }),
    ];
    await Promise.all(
      faces.map(async (f) => {
        try {
          await f.load();
          document.fonts.add(f);
        } catch {
          // the canvas falls back to the system's type
        }
      }),
    );
  })();
  return fonts;
}
function loadImage(src: string, cors: boolean): Promise<HTMLImageElement | null> {
  return new Promise((done) => {
    const im = new Image();
    // w/ CORS or the canvas gets tainted and can't be saved. if the host doesnt allow it the picture is just left out
    if (cors) im.crossOrigin = "anonymous";
    im.onload = () => done(im);
    im.onerror = () => done(null);
    im.src = src;
  });
}

type Look = { cur: "sol" | "usd"; amounts: boolean };
type Ctx = CanvasRenderingContext2D & { fontStretch?: string; letterSpacing?: string };

function setFont(ctx: Ctx, weight: number, size: number, family: string, wide = false) {
  ctx.font = `${weight} ${size}px ${family}, ${family === MONO ? "ui-monospace, monospace" : "Arial, sans-serif"}`;
  if ("fontStretch" in ctx) ctx.fontStretch = wide ? "expanded" : "normal";
}
// largest font size up to max where text fits in width
function fit(ctx: Ctx, text: string, weight: number, max: number, family: string, width: number, wide = false) {
  let size = max;
  for (; size > 12; size -= 2) {
    setFont(ctx, weight, size, family, wide);
    if (ctx.measureText(text).width <= width) break;
  }
  return size;
}

// the rings logo: two linked rings, the right one crossing over the left at the bottom. cut = the background colour,
// used for the gap at that crossing
function ringsMark(ctx: Ctx, cx: number, cy: number, r: number, w: number, color: string, cut: string) {
  const d = r * 0.5;
  const h = Math.sqrt(r * r - d * d);
  const ring = (x: number, a0 = 0, a1 = Math.PI * 2) => {
    ctx.beginPath();
    ctx.arc(x, cy, r, a0, a1);
    ctx.stroke();
  };
  ctx.lineCap = "butt";
  ctx.strokeStyle = color;
  ctx.lineWidth = w;
  ring(cx + d);
  ring(cx - d);
  // redraw the right ring's arc at the bottom crossing, over a gap cut into the left one
  const at = Math.atan2(h, -d);
  const span = (w / r) * 1.6;
  ctx.strokeStyle = cut;
  ctx.lineWidth = w + Math.max(4, w * 0.7);
  ring(cx + d, at - span * 0.8, at + span * 0.8);
  ctx.strokeStyle = color;
  ctx.lineWidth = w;
  ring(cx + d, at - span, at + span);
}

function draw(ctx: Ctx, d: PnlData, look: Look, coin: HTMLImageElement | null) {
  const pct = pnlPct(d);
  const up = d.pnlSol >= 0;
  const tone = up ? UP : DOWN;
  const M = 72;
  ctx.save();
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = BLACK;
  ctx.fillRect(0, 0, W, H);

  // big faint logo hanging off the right edge, a small one by the name
  ringsMark(ctx, W - 150, 390, 230, 46, "#2A1611", BLACK);
  ringsMark(ctx, M + 22, M - 4, 15, 4.5, EMBER, BLACK);
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  setFont(ctx, 560, 24, WIDE, true);
  ctx.fillStyle = BONE;
  ctx.fillText("RINGS", M + 56, M + 4);
  const rw = ctx.measureText("RINGS ").width;
  ctx.fillStyle = GREY;
  setFont(ctx, 400, 24, WIDE, true);
  ctx.fillText("TERMINAL", M + 56 + rw + 4, M + 4);
  if (d.devnet) {
    const x = M + 56 + rw + 4 + ctx.measureText("TERMINAL").width + 20;
    setFont(ctx, 500, 17, MONO);
    ctx.fillStyle = OPEN_TINT;
    ctx.fillRect(x, M - 19, ctx.measureText("DEVNET").width + 20, 30);
    ctx.fillStyle = OPEN;
    ctx.fillText("DEVNET", x + 10, M + 2);
  }

  if (d.priv) {
    setFont(ctx, 500, 18, MONO);
    ctx.textAlign = "right";
    ctx.fillStyle = BONE;
    const label = "TRADED PRIVATELY";
    ctx.fillText(label, W - M, M + 2);
    const lw = ctx.measureText(label).width;
    // a padlock before it, in ember
    const x = W - M - lw - 26, y = M - 9;
    ctx.strokeStyle = EMBER;
    ctx.fillStyle = EMBER;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(x + 8, y - 1, 5.5, Math.PI, 0);
    ctx.stroke();
    ctx.fillRect(x + 1, y - 1, 14, 12);
    ctx.textAlign = "left";
  }

  // coin picture (or its first letter) + ticker
  const cy = 196;
  ctx.save();
  ctx.beginPath();
  ctx.arc(M + 32, cy, 32, 0, Math.PI * 2);
  ctx.closePath();
  if (coin) {
    ctx.clip();
    ctx.drawImage(coin, M, cy - 32, 64, 64);
  } else {
    ctx.fillStyle = "#1D1D1D";
    ctx.fill();
    ctx.fillStyle = BONE;
    setFont(ctx, 600, 28, WIDE, true);
    ctx.textAlign = "center";
    ctx.fillText((d.tk[0] ?? "?").toUpperCase(), M + 32, cy + 10);
    ctx.textAlign = "left";
  }
  ctx.restore();
  ctx.strokeStyle = RULE;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(M + 32, cy, 33, 0, Math.PI * 2);
  ctx.stroke();
  const tk = ticker(d);
  const tkSize = fit(ctx, tk, 650, 48, WIDE, 640, true);
  setFont(ctx, 650, tkSize, WIDE, true);
  ctx.fillStyle = BONE;
  ctx.fillText(tk, M + 92, cy + tkSize * 0.36);
  if (d.name && d.name.toUpperCase() !== d.tk.toUpperCase()) {
    const tw = ctx.measureText(tk).width;
    setFont(ctx, 400, 22, WIDE);
    ctx.fillStyle = GREY;
    const name = d.name.length > 28 ? d.name.slice(0, 27) + "…" : d.name;
    if (M + 92 + tw + 20 + ctx.measureText(name).width < W - 380) ctx.fillText(name, M + 92 + tw + 20, cy + tkSize * 0.36);
  }

  // the % big, the amount under it
  const amountText = look.cur === "usd" ? sign(d.pnlSol) + usdText(d.pnlSol * d.solUsd) : sign(d.pnlSol) + compactSol(d.pnlSol) + " SOL";
  const big = pct != null ? pctText(pct) : amountText;
  const bigSize = fit(ctx, big, 760, 176, WIDE, W - M * 2 - 120, true);
  setFont(ctx, 760, bigSize, WIDE, true);
  ctx.fillStyle = tone;
  ctx.fillText(big, M - 4, 300 + bigSize * 0.72);
  let y = 300 + bigSize * 0.72;
  if (look.amounts && pct != null) {
    setFont(ctx, 500, 44, MONO);
    ctx.fillStyle = tone;
    ctx.fillText(amountText, M, y + 70);
    y += 70;
  }

  if (look.amounts) {
    const money = (v: number) => (look.cur === "usd" ? usdText(v * d.solUsd) : compactSol(v) + " SOL");
    const cols: [string, string][] = [
      ["Bought", money(d.bought)],
      ["Sold", money(d.sold)],
      ["Holding", money(d.holdingSol)],
    ];
    let x = M;
    for (const [label, value] of cols) {
      setFont(ctx, 400, 18, WIDE);
      ctx.fillStyle = GREY;
      ctx.fillText(label, x, H - 104);
      setFont(ctx, 500, 26, MONO);
      ctx.fillStyle = BONE;
      ctx.fillText(value, x, H - 70);
      x += Math.max(220, ctx.measureText(value).width + 56);
    }
  }
  setFont(ctx, 400, 22, MONO);
  ctx.textAlign = "right";
  ctx.fillStyle = GREY;
  ctx.fillText("terminal.rings.run", W - M, H - 70);
  // an ember rule along the foot
  ctx.fillStyle = EMBER;
  ctx.fillRect(0, H - 6, W, 6);
  ctx.restore();
}

// ---------------------------------------------------------------- the window ----
const mono: React.CSSProperties = { fontFamily: "'IBM Plex Mono', monospace", fontVariantNumeric: "tabular-nums" };

type ShareSpec = {
  title: string;
  fileName: string;
  image?: string | null;
  draw: (ctx: Ctx, look: Look, image: HTMLImageElement | null) => void;
  postText: (look: Look) => string;
  hideTip: string;
  solOnly?: boolean; // no SOL/USD rate, so no dollar view
};

function ShareDialog({ spec, onClose }: { spec: ShareSpec; onClose: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [picked, setCur] = useState<"sol" | "usd">(() => {
    try {
      return localStorage.getItem("rings.terminal.pnlcard.cur.v1") === "usd" ? "usd" : "sol";
    } catch {
      return "sol";
    }
  });
  const cur = spec.solOnly ? "sol" : picked;
  const [amounts, setAmounts] = useState(() => {
    try {
      return localStorage.getItem("rings.terminal.pnlcard.amounts.v1") !== "0";
    } catch {
      return true;
    }
  });
  const [assets, setAssets] = useState<{ image: HTMLImageElement | null } | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void Promise.all([loadFonts(), spec.image ? loadImage(spec.image, true) : Promise.resolve(null)]).then(([, image]) => live && setAssets({ image }));
    return () => {
      live = false;
    };
  }, [spec.image]);
  useEffect(() => {
    const c = canvas.current;
    if (!c || !assets) return;
    const ctx = c.getContext("2d") as Ctx | null;
    if (!ctx) return;
    try {
      spec.draw(ctx, { cur, amounts }, assets.image);
    } catch {
      // coin picture wont draw, go without it
      spec.draw(ctx, { cur, amounts }, null);
    }
  }, [assets, spec, cur, amounts]);
  useEffect(() => {
    try {
      localStorage.setItem("rings.terminal.pnlcard.cur.v1", picked);
      localStorage.setItem("rings.terminal.pnlcard.amounts.v1", amounts ? "1" : "0");
    } catch {
      /* this visit only */
    }
  }, [picked, amounts]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // capture + stop so only this dialog closes, not whatever is open under it
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  }, [onClose]);

  const blob = () =>
    new Promise<Blob>((done, fail) => {
      const c = canvas.current;
      if (!c) return fail(new Error("No picture yet."));
      try {
        c.toBlob((b) => (b ? done(b) : fail(new Error("The picture couldn't be made."))), "image/png");
      } catch (e) {
        fail(e as Error);
      }
    });
  // must run inside the click (clipboard wants the user gesture), so the blob goes in as a promise and gets made
  // while it copies
  const copy = async () => {
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) throw new Error("This browser can't copy pictures: save it instead.");
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob() })]);
  };
  const onCopy = () => {
    setNote(null);
    copy().then(() => setNote("Copied."), (e: Error) => setNote(e.message || "Couldn't copy: save it instead."));
  };
  const onSave = () => {
    setNote(null);
    blob().then(
      (b) => {
        const url = URL.createObjectURL(b);
        const a = document.createElement("a");
        a.href = url;
        a.download = spec.fileName;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5_000);
      },
      (e: Error) => setNote(e.message),
    );
  };
  const onPost = () => {
    setNote(null);
    const copied = copy();
    window.open(`https://x.com/intent/post?text=${encodeURIComponent(spec.postText({ cur, amounts }))}`, "_blank", "noopener,noreferrer");
    copied.then(() => setNote("The picture is copied: paste it into the post."), () => setNote("Save the picture and add it to the post."));
  };

  const seg = (on: boolean): React.CSSProperties => ({
    height: 28, padding: "0 10px", background: on ? "var(--inset, #1d1d1d)" : "transparent", border: `1px solid ${on ? "var(--ember, #e84125)" : "var(--rule, #2a2a2a)"}`,
    borderRadius: 2, color: on ? "var(--bone, #f3f1ec)" : "var(--grey, #a6a29b)", fontSize: 13, cursor: "pointer",
  });
  const action = (primary: boolean): React.CSSProperties => ({
    height: 36, padding: "0 14px", border: primary ? 0 : "1px solid var(--rule, #2a2a2a)", borderRadius: 2, fontSize: 13, fontWeight: 600, cursor: "pointer",
    background: primary ? "var(--ember, #e84125)" : "transparent", color: primary ? "var(--black, #0e0e0e)" : "var(--bone, #f3f1ec)",
  });

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={spec.title}
      data-rings-share=""
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,.72)", display: "grid", placeItems: "center", padding: 16 }}
    >
      <div style={{ width: "min(760px, 100%)", maxHeight: "calc(100dvh - 32px)", overflowY: "auto", background: "var(--black, #0e0e0e)", border: "1px solid var(--rule, #2a2a2a)", borderRadius: 2, padding: 16, display: "flex", flexDirection: "column", gap: 12, color: "var(--bone, #f3f1ec)", fontFamily: "Archivo, sans-serif" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontVariationSettings: "'wdth' 125", fontWeight: 320, textTransform: "uppercase", letterSpacing: "0.02em", fontSize: 14 }}>{spec.title}</span>
          <button type="button" aria-label="Close" onClick={onClose} style={{ marginLeft: "auto", width: 28, height: 28, background: "transparent", border: 0, color: "var(--grey, #a6a29b)", cursor: "pointer", fontSize: 18, lineHeight: 1 }}>
            ×
          </button>
        </div>
        <canvas ref={canvas} width={W * SCALE} height={H * SCALE} style={{ width: "100%", aspectRatio: `${W} / ${H}`, display: "block", background: BLACK, border: "1px solid var(--rule, #2a2a2a)" }} />
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button type="button" style={seg(cur === "sol")} aria-pressed={cur === "sol"} onClick={() => setCur("sol")}>SOL</button>
          {spec.solOnly ? null : <button type="button" style={seg(cur === "usd")} aria-pressed={cur === "usd"} onClick={() => setCur("usd")}>USD</button>}
          <button type="button" style={{ ...seg(!amounts), marginLeft: 6 }} aria-pressed={!amounts} onClick={() => setAmounts(!amounts)} title={spec.hideTip}>
            Hide amounts
          </button>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button type="button" style={action(true)} onClick={onPost}>Post on X</button>
          <button type="button" style={action(false)} onClick={onCopy}>Copy image</button>
          <button type="button" style={action(false)} onClick={onSave}>Save image</button>
          {note ? <span style={{ fontSize: 12, color: "var(--grey, #a6a29b)" }}>{note}</span> : null}
        </div>
        <p style={{ margin: 0, fontSize: 12, color: "var(--grey, #a6a29b)", lineHeight: 1.45 }}>
          Made in this browser from the trades the terminal knows. <span style={mono}>terminal.rings.run</span>
        </p>
      </div>
    </div>,
    document.body,
  );
}

const ShareIcon = ({ size }: { size: number }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" style={{ fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" }}>
    <path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7" />
    <path d="m16 6-4-4-4 4" />
    <path d="M12 2v13" />
  </svg>
);

function positionSpec(d: PnlData): ShareSpec {
  return {
    title: "Share P&L",
    fileName: `rings-pnl-${d.tk.replace(/[^a-z0-9]/gi, "").toLowerCase() || "coin"}.png`,
    image: d.img,
    draw: (ctx, look, image) => draw(ctx, d, look, image),
    postText: () => {
      const pct = pnlPct(d);
      const head = `${pct != null ? pctText(pct) : `${sign(d.pnlSol)}${compactSol(d.pnlSol)} SOL`} on ${ticker(d)}`;
      return `${head}${d.priv ? ", traded privately" : ""}${d.devnet ? " (devnet)" : ""}\n\nterminal.rings.run`;
    },
    hideTip: "Show only the percent",
    solOnly: !(d.solUsd > 0),
  };
}

// the small share icon next to a p&l
export function PnlShareButton({ data, size = 14, pad = 10, title = "Share P&L" }: { data: PnlData | null; size?: number; pad?: number; title?: string }) {
  const [open, setOpen] = useState(false);
  const spec = useMemo(() => (data ? positionSpec(data) : null), [data]);
  if (!data || !spec || !(data.bought > 0 || data.sold > 0)) return null;
  return (
    <>
      <button
        type="button"
        title={title}
        aria-label={title}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
        style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: size + pad, height: size + pad, padding: 0, background: "transparent", border: 0, color: "var(--grey, #a6a29b)", cursor: "pointer", verticalAlign: "middle", flex: "none" }}
        className="rings-pnl-share"
      >
        <ShareIcon size={size} />
      </button>
      {open ? <ShareDialog spec={spec} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

const PNL_TIP = "Your P&L on this coin: what you sold and what you hold now, less what you paid (fees in)";
function PnlFigure({ data, size }: { data: PnlData; size: number }) {
  const pct = pnlPct(data);
  return (
    <span style={{ ...mono, fontSize: size, color: data.pnlSol >= 0 ? "var(--up, #4fd69c)" : "var(--down, #ff7a6b)" }}>
      {sign(data.pnlSol)}
      {compactSol(data.pnlSol)} SOL
      {pct != null ? <span style={{ fontSize: size - 2, marginLeft: 6 }}>{pctText(pct)}</span> : null}
    </span>
  );
}

// row in the holding box
export function PnlRow({ data }: { data: PnlData | null }) {
  if (!data || !(data.bought > 0 || data.sold > 0)) return null;
  return (
    <div title={PNL_TIP} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, fontSize: 12.5, whiteSpace: "nowrap" }}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 2, color: "var(--grey, #a6a29b)" }}>
        Your PnL
        <PnlShareButton data={data} size={12} pad={8} />
      </span>
      <PnlFigure data={data} size={12.5} />
    </div>
  );
}

// coin page header, after the coin's figures (renderHeaderPnl). only once you've traded the coin. compact = small caps
// label like the other figures there
export function HeaderPnl({ data, compact = false }: { data: PnlData | null; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const spec = useMemo(() => (data ? positionSpec(data) : null), [data]);
  if (!data || !spec || !(data.bought > 0 || data.sold > 0)) return null;
  const label: React.CSSProperties = compact ? { ...mono, fontSize: 10.5, letterSpacing: "0.08em", textTransform: "uppercase" } : { fontSize: 12 };
  return (
    <div title={PNL_TIP} style={{ flex: "none", display: "flex", flexDirection: "column", gap: 5 }}>
      <span style={{ ...label, color: "var(--grey, #a6a29b)", whiteSpace: "nowrap" }}>Your PnL</span>
      <span style={{ display: "flex", alignItems: "center", gap: 10, whiteSpace: "nowrap" }}>
        <PnlFigure data={data} size={compact ? 13 : 14} />
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="rings-pnl-share"
          style={{ display: "inline-flex", alignItems: "center", gap: 5, height: 22, margin: compact ? "-3px 0" : 0, padding: "0 2px", background: "transparent", border: 0, color: "var(--up, #4fd69c)", fontSize: 13, fontFamily: "Archivo, sans-serif", cursor: "pointer" }}
        >
          <ShareIcon size={14} />
          Share PnL
        </button>
      </span>
      {open ? <ShareDialog spec={spec} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}
