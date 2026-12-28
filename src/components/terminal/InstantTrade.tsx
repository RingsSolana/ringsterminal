"use client";
// axiom-style instant trade: a floating panel on the coin page, toggled by the lightning button next to the trades
// tabs, buy or sell in one click. drag it by the handle, resize from any edge or corner (tall enough and it shows a
// second row of buttons). place, size, amounts and presets stay in this browser. SOL only.
//   header: hotkeys on/off (Q W E R buy, A S D F sell, G sells the initial), preset P1 P2 P3, pencil edits the
//   amounts, the ring's SOL, close
//   buy: SOL amounts, under them the preset's slippage (click to change it)
//   sell: % of the holding, its slippage, "Sell init." sells back what was put in
//   footer: bought, sold, holding, profit
// trades go through the page's onTrade (the relayer sends them). no onTrade, or not enough SOL in the ring, and the
// buttons are off and say why
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import * as F from "@/lib/format";
import { decimalText } from "@/lib/decimalText";
import { NETWORK } from "@/lib/network";

// ---------------------------------------------------------------- stores (this browser) ----
export type PresetSide = { slip: number };
export type Presets = Record<"P1" | "P2" | "P3", { buy: PresetSide; sell: PresetSide }>;
type PresetName = keyof Presets;
const PRESETS: Presets = {
  P1: { buy: { slip: 1 }, sell: { slip: 1 } },
  P2: { buy: { slip: 3 }, sell: { slip: 3 } },
  P3: { buy: { slip: 10 }, sell: { slip: 10 } },
};
type Panel = { open: boolean; x: number; y: number; w: number; h: number; preset: PresetName; hotkeys: boolean; buy: number[]; sell: number[] };
const PANEL: Panel = {
  open: false, x: -1, y: -1, w: 384, h: 324, preset: "P1", hotkeys: false,
  // devnet curves run on a hundreth of the SOL
  buy: NETWORK === "devnet" ? [0.01, 0.02, 0.05, 0.1, 0.005, 0.015, 0.03, 0.2] : [0.1, 0.5, 1, 2, 0.25, 0.75, 3, 5],
  sell: [10, 25, 50, 100, 5, 15, 33, 75],
};

function store<T extends object>(key: string, initial: T) {
  let value = initial, loaded = false;
  const subs = new Set<() => void>();
  const load = () => {
    if (loaded || typeof window === "undefined") return;
    loaded = true;
    try {
      const raw = localStorage.getItem(key);
      if (raw) value = { ...initial, ...JSON.parse(raw) };
    } catch {
      // private window or blocked storage: the defaults
    }
  };
  return {
    get: () => (load(), value),
    server: () => initial,
    set(patch: Partial<T>) {
      load();
      value = { ...value, ...patch };
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        // kept for this visit only
      }
      subs.forEach((f) => f());
    },
    subscribe(f: () => void) {
      subs.add(f);
      return () => subs.delete(f);
    },
  };
}
const presetStore = store<{ presets: Presets }>("rings.curve.presets.v1", { presets: PRESETS });
const panelStore = store<Panel>("rings.curve.instant.v1", PANEL);
const usePresets = (): [Presets, (p: Presets) => void] => {
  const v = useSyncExternalStore(presetStore.subscribe, presetStore.get, presetStore.server);
  return [v.presets, (presets) => presetStore.set({ presets })];
};
const usePanel = (): [Panel, (p: Partial<Panel>) => void] => [
  useSyncExternalStore(panelStore.subscribe, panelStore.get, panelStore.server),
  panelStore.set,
];

// ---------------------------------------------------------------- look ----
const UP = "var(--up, #4FD69C)", DOWN = "var(--down, #FF7A6B)";
const mono: React.CSSProperties = { fontFamily: "'IBM Plex Mono', monospace" };
const ico = (d: string[], size = 14) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ display: "block", flex: "none" }}>
    {d.map((p, i) => <path key={i} d={p} />)}
  </svg>
);
const I = {
  bolt: (s = 14) => ico(["M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"], s),
  keys: (s = 15) => ico(["M10 8h.01", "M12 12h.01", "M14 8h.01", "M16 12h.01", "M18 8h.01", "M6 8h.01", "M7 16h10", "M8 12h.01", "M2 6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"], s),
  pen: (s = 14) => ico(["M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"], s),
  check: (s = 14) => ico(["M20 6 9 17l-5-5"], s),
  x: (s = 14) => ico(["M18 6 6 18", "m6 6 12 12"], s),
  grip: (s = 16) => ico(["M9 5h.01", "M9 12h.01", "M9 19h.01", "M15 5h.01", "M15 12h.01", "M15 19h.01"], s),
  slip: (s = 12) => ico(["M19 5 5 19", "M6.5 4a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5", "M17.5 15a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5"], s),
  sol: (s = 11) => (
    <svg width={s} height={s} viewBox="0 0 24 24" aria-hidden="true" style={{ display: "block", flex: "none" }}>
      <path d="M5 17.5h13l1-1.5H6zM5 8h13l1-1.5H6zM19 12.75H6l-1-1.5h13z" fill="#9EA3F5" />
    </svg>
  ),
};
const num = (x: number) => (x >= 100 ? String(Math.round(x)) : String(Math.round(x * 10000) / 10000));
const solDigits = (x: number) => (x >= 100 ? x.toFixed(1) : x >= 1 ? x.toFixed(2) : x.toFixed(x === 0 ? 0 : 3));
const whole = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: 0 });
const fine = (x: number) => (Math.abs(x) < 1 ? String(Number(x.toFixed(4))) : solDigits(x));

// ---------------------------------------------------------------- the toggle ----
// the lightning button by the trades tabs, the design mounts it through renderInstantToggle
export function InstantToggle() {
  const [p, set] = usePanel();
  const on = p.open;
  return (
    <button
      type="button"
      aria-pressed={on}
      title={on ? "Close instant trade" : "Instant trade: a floating panel to buy and sell in one click"}
      onClick={() => set({ open: !on })}
      style={{ alignSelf: "center", marginLeft: "auto", marginRight: 10, flex: "none", height: 28, display: "inline-flex", alignItems: "center", gap: 6, padding: "0 10px", borderRadius: 14, border: `1px solid ${on ? "var(--ember)" : "var(--rule)"}`, background: on ? "var(--ember-tint)" : "transparent", color: on ? "var(--bone)" : "var(--grey)", fontSize: 12, fontWeight: 500, cursor: "pointer", whiteSpace: "nowrap" }}
    >
      <span style={{ color: on ? "var(--ember)" : "inherit", display: "inline-flex" }}>{I.bolt(14)}</span>
      Instant trade
    </button>
  );
}
export const renderRingInstantToggle = () => <InstantToggle />;

// ---------------------------------------------------------------- the panel ----
export type InstantTradeProps = {
  mint: string;
  tk: string;
  keyBalance: number; // SOL in the ring
  priceSol: number; // for a sell's SOL value and "Sell init."
  priceUsd: number | null;
  position?: { tokens: number; boughtSol: number; soldSol: number } | null;
  // undefined while the ring isn't open. pct = a sell's share of the holding, progress() gets the piece updates for
  // the note. a `note` in the answer is shown instead of the usual "Bought with ..."
  onTrade?: (t: { mint: string; side: "buy" | "sell"; amount: number; unit: "SOL" | "TOKEN"; preset: string; settings: PresetSide; pct?: number; progress?: (text: string) => void }) => Promise<{ signature?: string; note?: string } | void>;
  holdingSol?: number; // what the holding sells for now (default holding * price)
  // tokens sitting in stakes or locked in loans (a sell can't touch those) and what the rest sells for in SOL
  staked?: number;
  locked?: number;
  freeSol?: number;
  allStaked?: boolean; // staked or locked, and what's left is too little to cover a sell's relay fee
  offText: string; // why trading is off while there's no onTrade
  tradeFee?: string; // only set while a trade costs more than usual
  feeBps?: number; // a sell's fee right now. "Sell init." sells enough to get back what went in after it
};

const MIN_W = 340, MAX_W = 640, MIN_H = 300, MAX_H = 540, TWO_ROWS = 396;
const NO_BUTTONS = { buy: [] as number[], sell: [] as number[] };

// the panel's buttons that are on screen (SOL to buy with, % to sell), none while it's closed or the window's too
// narrow for it. useCurveCoin gets their proofs ready ahead of a click
export function useRingInstantButtons(): { buy: number[]; sell: number[] } {
  const [p] = usePanel();
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const r = () => setWide(window.innerWidth >= 900);
    r();
    window.addEventListener("resize", r);
    return () => window.removeEventListener("resize", r);
  }, []);
  // keyed on what shows, not on x/y: a drag changes those on every pointer move
  const n = (Math.min(MAX_H, Math.max(MIN_H, p.h)) >= TWO_ROWS ? 2 : 1) * 4;
  const { open, buy, sell } = p;
  return useMemo(() => (open && wide ? { buy: buy.slice(0, n), sell: sell.slice(0, n) } : NO_BUTTONS), [open, wide, buy, sell, n]);
}

export function InstantTradePanel(props: InstantTradeProps) {
  const [p, set] = usePanel();
  const [presets, setPresets] = usePresets();
  const off = props.offText;
  const [edit, setEdit] = useState<{ buy: string[]; sell: string[] } | null>(null);
  const [form, setForm] = useState<{ side: "buy" | "sell"; slip: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // ok === null while the trade is still on its way
  const [note, setNote] = useState<{ text: string; ok: boolean | null } | null>(null);
  const [mounted, setMounted] = useState(false);
  const [vw, setVw] = useState(1440);
  useEffect(() => {
    setMounted(true);
    const r = () => setVw(window.innerWidth);
    r();
    window.addEventListener("resize", r);
    return () => window.removeEventListener("resize", r);
  }, []);

  // kept inside the window. first time it sits right of the chart, under the header
  const W = Math.min(MAX_W, Math.max(MIN_W, p.w)), H = Math.min(MAX_H, Math.max(MIN_H, p.h));
  const box = (x: number, y: number) => ({
    x: Math.max(0, Math.min((typeof window === "undefined" ? 1440 : window.innerWidth) - W, x)),
    y: Math.max(0, Math.min((typeof window === "undefined" ? 900 : window.innerHeight) - 40, y)),
  });
  const at = p.x < 0 ? box(vw - W - 420, 150) : box(p.x, p.y);
  const rows = H >= TWO_ROWS ? 2 : 1;

  // drag = move by the handle, resize by the edges/corners
  const drag = useRef<{ kind: string; sx: number; sy: number; x: number; y: number; w: number; h: number } | null>(null);
  const start = (kind: string) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    drag.current = { kind, sx: e.clientX, sy: e.clientY, x: at.x, y: at.y, w: W, h: H };
    const move = (ev: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      const dx = ev.clientX - d.sx, dy = ev.clientY - d.sy;
      if (d.kind === "move") return set({ ...box(d.x + dx, d.y + dy) });
      let { x, y, w, h } = d;
      if (d.kind.includes("e")) w = d.w + dx;
      if (d.kind.includes("s")) h = d.h + dy;
      if (d.kind.includes("w")) { w = d.w - dx; x = d.x + dx; }
      if (d.kind.includes("n")) { h = d.h - dy; y = d.y + dy; }
      const cw = Math.min(MAX_W, Math.max(MIN_W, w)), ch = Math.min(MAX_H, Math.max(MIN_H, h));
      if (d.kind.includes("w")) x = d.x + (d.w - cw);
      if (d.kind.includes("n")) y = d.y + (d.h - ch);
      set({ x: Math.max(0, x), y: Math.max(0, y), w: cw, h: ch });
    };
    const up = () => {
      drag.current = null;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const preset = presets[p.preset] ?? PRESETS.P1;
  const pos = props.position ?? null;
  const staked = props.staked ?? 0, locked = props.locked ?? 0;
  // what a sell can take
  const holding = Math.max(0, (pos?.tokens ?? 0) - staked - locked);
  const parked = [staked > 0 && "staked", locked > 0 && "locked"].filter(Boolean).join(" and ");
  const freeSol = props.freeSol ?? holding * props.priceSol;
  // why a button is off, null if it isn't
  const reason = (side: "buy" | "sell", amountSol?: number) =>
    !props.onTrade
      ? off
      : side === "buy" && amountSol != null && amountSol > props.keyBalance
        ? `Not enough SOL in your ring (${fine(props.keyBalance)} SOL)`
        : side === "sell" && props.allStaked
          ? staked > 0 ? `Your ${props.tk} is staked: unstake it to sell` : `Your ${props.tk} is locked in a loan: pay it back to sell`
          : side === "sell" && holding <= 0
            ? `You hold no ${props.tk}`
            : null;
  const go = useCallback(
    async (side: "buy" | "sell", amount: number, unit: "SOL" | "TOKEN", label: string, pct?: number) => {
      if (!props.onTrade || busy) return;
      setBusy(label);
      setNote({ text: side === "buy" ? `Buying with ${label}…` : `Selling ${label}…`, ok: null });
      const progress = (text: string) => setNote({ text, ok: null });
      try {
        const done = await props.onTrade({ mint: props.mint, side, amount, unit, preset: p.preset, settings: presets[p.preset][side], ...(pct === undefined ? {} : { pct }), progress });
        setNote({ text: (done && done.note) || (side === "buy" ? `Bought with ${label}` : `Sold ${label}`), ok: true });
      } catch (e) {
        setNote({ text: (e as Error)?.message || "The trade failed", ok: false });
      } finally {
        setBusy(null);
      }
    },
    [props, busy, p.preset, presets],
  );
  const buy = (i: number) => {
    const a = p.buy[i];
    if (!(a > 0) || reason("buy", a)) return;
    void go("buy", a, "SOL", `${num(a)} SOL`);
  };
  const sell = (i: number) => {
    const pct = p.sell[i];
    if (!(pct > 0) || reason("sell")) return;
    void go("sell", (holding * Math.min(100, pct)) / 100, "TOKEN", `${num(pct)}%`, Math.min(100, pct));
  };
  const sellInitial = () => {
    const net = props.priceSol * (1 - Math.min(9_900, props.feeBps ?? 0) / 10_000);
    if (reason("sell") || !pos || !(net > 0)) return;
    const want = Math.max(0, pos.boughtSol - pos.soldSol) / net, back = Math.min(holding, want);
    if (back > 0) void go("sell", back, "TOKEN", parked && back < want ? `all the ${props.tk} not ${parked}` : "the initial");
  };

  // hotkeys, when on. not while typing, and not while a modal is open over the page
  useEffect(() => {
    if (!p.open || !p.hotkeys) return;
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const b = ["KeyQ", "KeyW", "KeyE", "KeyR"].indexOf(e.code), s = ["KeyA", "KeyS", "KeyD", "KeyF"].indexOf(e.code);
      if (b >= 0) buy(b);
      else if (s >= 0) sell(s);
      else if (e.code === "KeyG") sellInitial();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  });

  if (!mounted || !p.open || vw < 900) return null;

  const btn = (side: "buy" | "sell", i: number) => {
    const v = side === "buy" ? p.buy[i] : p.sell[i];
    const why = side === "buy" ? reason("buy", v) : reason("sell");
    const color = side === "buy" ? UP : DOWN;
    const key = p.hotkeys && i < 4 ? (side === "buy" ? "QWER" : "ASDF")[i] : null;
    if (edit)
      return (
        <input
          key={i}
          aria-label={`${side === "buy" ? "Buy" : "Sell"} button ${i + 1} (${side === "buy" ? "SOL" : "%"})`}
          inputMode="decimal"
          value={edit[side][i]}
          onChange={(e) => setEdit({ ...edit, [side]: edit[side].map((x, j) => (j === i ? decimalText(e.target.value) : x)) })}
          style={{ ...mono, minWidth: 0, height: 32, borderRadius: 16, border: `1px solid ${color}`, background: "var(--inset)", color: "var(--bone)", textAlign: "center", fontSize: 13, outline: "none" }}
        />
      );
    const label = side === "buy" ? num(v) : `${num(v)}%`;
    return (
      <button
        key={i}
        type="button"
        disabled={!!busy}
        aria-disabled={!!why}
        title={why ?? (side === "buy" ? `Buy ${props.tk} with ${label} SOL` : `Sell ${label} of your ${props.tk}`) + (key ? ` (key ${key})` : "")}
        onClick={() => (side === "buy" ? buy(i) : sell(i))}
        style={{ position: "relative", minWidth: 0, height: 32, borderRadius: 16, border: `1px solid ${color}`, background: busy === (side === "buy" ? `${label} SOL` : label) ? `color-mix(in srgb, ${color} 18%, transparent)` : "transparent", color, ...mono, fontSize: 13, fontWeight: 500, cursor: why ? "not-allowed" : "pointer", opacity: why ? 0.55 : 1 }}
      >
        {label}
        {key ? <span style={{ position: "absolute", top: -6, right: 6, padding: "0 3px", borderRadius: 3, background: "var(--black)", border: "1px solid var(--rule)", color: "var(--grey)", fontSize: 9, lineHeight: "12px" }}>{key}</span> : null}
      </button>
    );
  };
  const settingsLine = (side: "buy" | "sell") => {
    const s = preset[side];
    return (
      <button
        type="button"
        title={`${p.preset} ${side} slippage: ${s.slip}%. Click to change.`}
        onClick={() => setForm({ side, slip: String(s.slip) })}
        style={{ display: "flex", alignItems: "center", gap: 10, padding: 0, background: "transparent", border: 0, color: "var(--grey)", fontSize: 12, cursor: "pointer", ...mono }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>{I.slip()}{s.slip}%</span>
      </button>
    );
  };
  const grid = (side: "buy" | "sell") => (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 8 }}>{Array.from({ length: rows * 4 }, (_, i) => btn(side, i))}</div>
  );
  const gripStyle = (k: string): React.CSSProperties => {
    const e = 4, c = 12;
    const cur = `${k}-resize`;
    const s: React.CSSProperties = { position: "absolute", cursor: cur, zIndex: 2 };
    if (k === "n") Object.assign(s, { top: 0, left: c, right: c, height: e });
    if (k === "s") Object.assign(s, { bottom: 0, left: c, right: c, height: e });
    if (k === "e") Object.assign(s, { right: 0, top: c, bottom: c, width: e });
    if (k === "w") Object.assign(s, { left: 0, top: c, bottom: c, width: e });
    if (k.length === 2) Object.assign(s, { width: c, height: c, [k[0] === "n" ? "top" : "bottom"]: 0, [k[1] === "w" ? "left" : "right"]: 0 });
    return s;
  };
  const tokUsd = props.priceUsd == null ? null : holding * props.priceUsd, tokSol = props.holdingSol ?? (pos?.tokens ?? 0) * props.priceSol;
  const pnl = pos ? pos.soldSol + tokSol - pos.boughtSol : 0, pnlPct = pos && pos.boughtSol > 0 ? (pnl / pos.boughtSol) * 100 : 0;
  // never bought the coin = no profit to show
  const noBasis = !(pos && pos.boughtSol > 0);
  const sums = [
    ["Bought", fine(pos?.boughtSol ?? 0), UP],
    ["Sold", fine(pos?.soldSol ?? 0), DOWN],
    ["Holding", fine(tokSol), "var(--bone)"],
    ["Profit", noBasis ? "—" : `${pnl >= 0 ? "+" : ""}${fine(Math.abs(pnl) < 1e-9 ? 0 : pnl)} (${pnl >= 0 ? "+" : ""}${pnlPct.toFixed(0)}%)`, noBasis ? "var(--grey)" : pnl >= 0 ? UP : DOWN],
  ];
  // at 12px (~7.2px per char) plus icons and padding the figures dont fit, so the footer goes smaller
  const tight = sums.reduce((n, [, v]) => n + v.length * 7.2 + 28, 0) > W - 2;
  const says = note ? note.text : !props.onTrade ? `${off}.` : props.allStaked ? `${reason("sell")}.` : null;

  return createPortal(
    <div
      role="dialog"
      aria-label={`Instant trade ${props.tk}`}
      style={{ position: "fixed", left: at.x, top: at.y, width: W, height: H, zIndex: 900, display: "flex", flexDirection: "column", background: "var(--black, #0e0e0e)", border: "1px solid var(--rule, #2a2a2a)", borderRadius: 6, boxShadow: "0 12px 32px rgba(0,0,0,0.55)", color: "var(--bone)", fontSize: 13, userSelect: "none", overflow: "hidden" }}
    >
      {["n", "s", "e", "w", "ne", "nw", "se", "sw"].map((k) => <span key={k} onPointerDown={start(k)} style={gripStyle(k)} />)}
      {/* the handle */}
      <div onPointerDown={start("move")} title="Drag to move · drag an edge or corner to resize (taller shows a second row)" style={{ height: 16, display: "flex", justifyContent: "center", alignItems: "center", color: "var(--grey-3, #555)", cursor: "grab", flex: "none" }}>
        <span style={{ transform: "rotate(90deg)", display: "inline-flex" }}>{I.grip(14)}</span>
      </div>
      {/* header, its empty space drags the panel too */}
      <div onPointerDown={(e) => { if (e.target === e.currentTarget) start("move")(e); }} style={{ display: "flex", alignItems: "center", gap: 6, padding: "0 10px 8px", borderBottom: "1px solid var(--rule)", flex: "none", cursor: "grab" }}>
        <button type="button" aria-pressed={p.hotkeys} title={p.hotkeys ? "Hotkeys on: Q W E R buy, A S D F sell, G sells the initial. Click to turn off." : "Turn on hotkeys: Q W E R buy, A S D F sell, G sells the initial"} onClick={() => set({ hotkeys: !p.hotkeys })} style={{ width: 26, height: 24, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", background: p.hotkeys ? "var(--ember-tint)" : "transparent", border: 0, borderRadius: 4, color: p.hotkeys ? "var(--ember)" : "var(--grey)", cursor: "pointer" }}>{I.keys()}</button>
        {(["P1", "P2", "P3"] as const).map((n) => (
          <button key={n} type="button" aria-pressed={p.preset === n} title={`Trade with preset ${n}`} onClick={() => set({ preset: n })} style={{ height: 24, padding: "0 6px", background: "transparent", border: 0, color: p.preset === n ? "var(--ember)" : "var(--grey)", fontSize: 14, fontWeight: 600, cursor: "pointer" }}>{n}</button>
        ))}
        {edit ? (
          <>
            <button type="button" title="Save the amounts" onClick={() => { set({ buy: edit.buy.map((x, i) => Number(x) > 0 ? Number(x) : p.buy[i]), sell: edit.sell.map((x, i) => Number(x) > 0 ? Math.min(100, Number(x)) : p.sell[i]) }); setEdit(null); }} style={{ width: 24, height: 24, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "transparent", border: 0, color: UP, cursor: "pointer" }}>{I.check()}</button>
            <button type="button" title="Cancel" onClick={() => setEdit(null)} style={{ width: 24, height: 24, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "transparent", border: 0, color: "var(--grey)", cursor: "pointer" }}>{I.x(13)}</button>
          </>
        ) : (
          <button type="button" title="Edit the amounts" onClick={() => { setForm(null); setEdit({ buy: p.buy.map(num), sell: p.sell.map(num) }); }} style={{ width: 24, height: 24, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "transparent", border: 0, color: "var(--grey)", cursor: "pointer" }}>{I.pen()}</button>
        )}
        <span title="SOL in your ring" style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 4, color: "var(--grey)", fontSize: 12, ...mono }}>{I.sol()}{fine(props.keyBalance)}</span>
        <button type="button" title="Close (the lightning button opens it again)" onClick={() => set({ open: false })} style={{ width: 24, height: 24, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "transparent", border: 0, color: "var(--grey)", cursor: "pointer" }}>{I.x()}</button>
      </div>
      {/* body */}
      <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "10px 10px 8px", display: "flex", flexDirection: "column", gap: 9 }}>
        {form ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: 12, color: "var(--grey)" }}>{p.preset} · {form.side === "buy" ? "Buy" : "Sell"} slippage (up to 50%)</span>
            {/* a span, not a label: the design's page-wide styles restyle labels */}
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ width: 92, color: "var(--grey)", fontSize: 12 }}>Slippage</span>
              <input inputMode="decimal" value={form.slip} onChange={(e) => setForm({ ...form, slip: decimalText(e.target.value) })} style={{ ...mono, flex: 1, minWidth: 0, height: 28, padding: "0 8px", background: "var(--inset)", border: "1px solid var(--rule)", borderRadius: 4, color: "var(--bone)", fontSize: 13, outline: "none" }} />
              <span style={{ width: 28, color: "var(--grey)", fontSize: 12 }}>%</span>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" onClick={() => {
                const cur = presets[p.preset][form.side];
                const next = { slip: Number(form.slip) > 0 ? Math.min(50, Number(form.slip)) : cur.slip };
                setPresets({ ...presets, [p.preset]: { ...presets[p.preset], [form.side]: next } });
                setForm(null);
              }} style={{ flex: 1, height: 30, background: "var(--ember)", border: 0, borderRadius: 4, color: "var(--black)", fontWeight: 600, cursor: "pointer" }}>Save {p.preset}</button>
              <button type="button" onClick={() => setForm(null)} style={{ flex: 1, height: 30, background: "transparent", border: "1px solid var(--rule)", borderRadius: 4, color: "var(--bone)", cursor: "pointer" }}>Cancel</button>
            </div>
          </div>
        ) : (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontWeight: 500 }}>Buy</span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "1px 8px", borderRadius: 10, background: "var(--inset)", border: "1px solid var(--rule)", fontSize: 12 }}>{I.sol()}SOL</span>
              {props.tradeFee ? <span title="The opening fee of a new coin, on buys and sells" style={{ marginLeft: "auto", color: "var(--open)", fontSize: 12, ...mono }}>{props.tradeFee}</span> : null}
            </div>
            {grid("buy")}
            {settingsLine("buy")}
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 2 }}>
              <span style={{ fontWeight: 500 }}>Sell</span>
              <span style={{ color: "var(--grey)", fontSize: 12 }}>%</span>
              {parked ? (
                <span style={{ flex: 1, minWidth: 0, textAlign: "right", color: "var(--grey)", fontSize: 12, ...mono }} title={`Your ${props.tk}: ${whole(holding)} to sell${staked > 0 ? `, ${whole(staked)} staked` : ""}${locked > 0 ? `, ${whole(locked)} locked in loans` : ""}. ${!locked ? "Staked coins can't be sold until you unstake them." : staked > 0 ? "Those can't be sold until you unstake them or pay the loans back." : "Locked coins can't be sold until you pay their loan back."}`}>
                  <span style={{ whiteSpace: "nowrap" }}>{whole(holding)} {props.tk} · {fine(freeSol)} ·</span>{" "}
                  <span style={{ whiteSpace: "nowrap" }}>{[staked > 0 && `${F.compact(staked)} staked`, locked > 0 && `${F.compact(locked)} locked`].filter(Boolean).join(" · ")}</span>
                </span>
              ) : (
                <span style={{ marginLeft: "auto", color: "var(--grey)", fontSize: 12, ...mono }} title={tokUsd == null ? `Your ${props.tk}: tokens, what they sell for in SOL` : `Your ${props.tk}: tokens, dollars, SOL`}>
                  {whole(holding)} {props.tk}
                  {tokUsd == null ? null : ` · $${tokUsd >= 1 ? tokUsd.toFixed(0) : tokUsd.toFixed(2)}`} · {fine(tokSol)}
                </span>
              )}
            </div>
            {grid("sell")}
            <div style={{ display: "flex", alignItems: "center" }}>
              {settingsLine("sell")}
              <button type="button" aria-disabled={!!reason("sell") || !pos} title={reason("sell") ?? (!pos ? "No buy to get back yet" : `Sell back what you put in (${fine(Math.max(0, pos.boughtSol - pos.soldSol))} SOL)${p.hotkeys ? " (key G)" : ""}`)} onClick={sellInitial} style={{ marginLeft: "auto", padding: 0, background: "transparent", border: 0, color: DOWN, fontSize: 12, fontWeight: 500, cursor: reason("sell") || !pos ? "not-allowed" : "pointer", opacity: reason("sell") || !pos ? 0.55 : 1 }}>Sell init.</button>
            </div>
          </>
        )}
        {says ? <span style={{ fontSize: 11, color: note && note.ok !== null ? (note.ok ? UP : DOWN) : "var(--grey)", lineHeight: 1.4 }}>{says}</span> : null}
      </div>
      {/* footer: bought, sold, holding, profit */}
      <div style={{ flex: "none", display: "flex", borderTop: "1px solid var(--rule)", ...mono, fontSize: tight ? 11 : 12 }}>
        {sums.map(([k, v, c], i) => (
          <span key={k} title={k === "Holding" ? `Holding (SOL): what it sells for now${parked ? `, ${parked} coins included` : ""}` : `${k} (SOL), over all your trades of the coin`} style={{ flex: "1 1 auto", display: "flex", alignItems: "center", justifyContent: "center", gap: tight ? 2 : 4, height: 32, padding: tight ? "0 3px" : "0 6px", color: c, borderLeft: i ? "1px solid var(--rule)" : 0, whiteSpace: "nowrap", overflow: "hidden" }}>{tight && i === 3 ? null : I.sol()}{v}</span>
        ))}
      </div>
    </div>,
    document.body,
  );
}
