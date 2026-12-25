"use client";
// coin page chart on TradingView's lightweight-charts (Apache 2.0, the TV logo stays on b/c the licence asks for it),
// mounted in the design's chart area through renderChart.
// drag a scale or use the wheel to zoom, drag the plot to scroll, double-click a scale to reset.
// right-click menu: Reset chart view (also Alt+R: auto-fit price, default zoom, back to the latest candle), Copy price
// (value under the cursor), Hide / Show marks on bars.
// the design keeps its own toolbar. interval, MC/price and USD/SOL arrive as `candles`, `sec` and `tv` (tv maps a
// candle value to what's shown)
import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type AutoscaleInfo,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { BoostMark } from "./BoostMark";

type Candle = { t: number; o: number; h: number; l: number; c: number; v: number };
// with `text` the mark is an arrow with that label instead of the B / S / D circle
type Mark = { t: number; side: string; who: string; sol: number; text?: string };
// dashed level in the candles' unit (tv applies). tag = what the edge label says when it's out of view, else the title
export type ChartLine = { price: number; title: string; color: string; tag?: string };
// all optional:
// onReachStart: fires when the view gets near the oldest candle, so the page can load older ones
// onHover: start (secs) of the candle under the crosshair, null when it leaves
// keepView: a new interval keeps the view (newest candle where it was, or the same moment in the middle) instead of
//   jumping back to the newest candle. for candles that come in together with the interval, not after it
// lines: levels like the avg entry. prefix goes in front of every value shown, eg "$"
// room: free candle widths after the newest one, 12 keeps the line titles off the candles
// boosts (ms): when the boost bought, a rocket over each
export type ChartProps = {
  candles: Candle[]; sec: number; unit: string; tv: (v: number) => number; marks: Mark[]; height: number; first?: boolean; onReachStart?: () => void;
  onHover?: (t: number | null) => void; keepView?: boolean; lines?: ChartLine[]; prefix?: string; room?: number; boosts?: number[];
};

const UP = "#4FD69C", DOWN = "#FF7A6B";
// 1.2K / 3.4M for big values, 0.0₅2225 for tiny ones, same as the design writes prices
function fmt(v: number): string {
  // the scale goes negative bellow the lowest candle, no label there
  if (!Number.isFinite(v) || v < 0) return "";
  if (v === 0) return "0";
  if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (v >= 1e5) return (v / 1e3).toFixed(0) + "K";
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e4 ? 1 : 2) + "K";
  if (v >= 1) return v.toFixed(2);
  const z = Math.ceil(-Math.log10(v)) - 1;
  if (z < 3) return v.toFixed(z + 4);
  const S = "₀₁₂₃₄₅₆₇₈₉";
  const sig = String(Math.round(v * 10 ** (z + 4))).replace(/0+$/, "") || "0";
  return "0.0" + String(z).split("").map((d) => S[Number(d)]).join("") + sig;
}

export default function TerminalChart({ candles, sec, unit, tv, marks, height, first, onReachStart, onHover, keepView, lines, prefix = "", room = 4, boosts }: ChartProps) {
  const box = useRef<HTMLDivElement>(null);
  const reachStart = useRef(onReachStart);
  reachStart.current = onReachStart;
  const hover = useRef(onHover);
  hover.current = onHover;
  const pre = useRef(prefix);
  pre.current = prefix;
  const chart = useRef<IChartApi | null>(null);
  const price = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const vol = useRef<ISeriesApi<"Histogram"> | null>(null);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const boost = useRef<BoostMark | null>(null);
  const shown = useRef<{ key: string; first: number; last: number }>({ key: "", first: 0, last: 0 });
  // level prices, kept inside the auto-fit range
  const levelPx = useRef<number[]>([]);
  const drawn = useRef<Candle[]>([]);
  const [menu, setMenu] = useState<{ x: number; y: number; value: number | null } | null>(null);
  const [hideMarks, setHideMarks] = useState(false);
  const [copied, setCopied] = useState(false);
  // levels outside the visible range, tagged at the edge they're past
  const [offView, setOffView] = useState<{ title: string; color: string; up: boolean; right: number; edge: number }[]>([]);

  // auto-fit price again, default zoom, latest candle in view
  const reset = () => {
    const c = chart.current;
    if (!c) return;
    c.priceScale("right").applyOptions({ autoScale: true });
    c.timeScale().resetTimeScale();
    c.timeScale().scrollToRealTime();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = (e.target as HTMLElement | null)?.tagName ?? "";
      if (e.altKey && (e.key === "r" || e.key === "R") && !/INPUT|TEXTAREA|SELECT/.test(t)) {
        e.preventDefault();
        reset();
      }
      if (e.key === "Escape") setMenu(null);
    };
    const onDoc = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest?.("[data-chart-menu]")) setMenu(null);
    };
    addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDoc);
    return () => {
      removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDoc);
    };
  }, []);

  // the chart itself, created once
  useEffect(() => {
    if (!box.current) return;
    const label = (v: number) => {
      const t = fmt(v);
      return t && pre.current + t;
    };
    const c = createChart(box.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: "#A6A29B", fontFamily: "'IBM Plex Mono', monospace", fontSize: 11 },
      grid: { vertLines: { color: "#1D1D1D" }, horzLines: { color: "#1D1D1D" } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: "#2A2A2A", scaleMargins: { top: 0.08, bottom: 0.22 } },
      timeScale: { borderColor: "#2A2A2A", timeVisible: true, secondsVisible: false, rightOffset: room },
      handleScale: { axisPressedMouseMove: { time: true, price: true }, mouseWheel: true, pinch: true, axisDoubleClickReset: true },
      handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      localization: { priceFormatter: label },
    });
    price.current = c.addSeries(CandlestickSeries, {
      upColor: UP, downColor: DOWN, borderUpColor: UP, borderDownColor: DOWN, wickUpColor: UP, wickDownColor: DOWN,
      priceFormat: { type: "custom", formatter: label, minMove: 1e-12 },
      // a level stretches the fitted range by half its height at most; farther ones get an edge tag
      autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => {
        const r = base();
        if (!r?.priceRange || !levelPx.current.length) return r;
        const { minValue, maxValue } = r.priceRange, reach = (maxValue - minValue) / 2;
        const near = levelPx.current.filter((v) => v >= minValue - reach && v <= maxValue + reach);
        return { ...r, priceRange: { minValue: Math.min(minValue, ...near), maxValue: Math.max(maxValue, ...near) } };
      },
    });
    vol.current = c.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    c.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    markers.current = createSeriesMarkers(price.current, []);
    // has to come after the markers, the lib keeps the margins of whichever was attached last
    price.current.attachPrimitive((boost.current = new BoostMark()));
    // within 20 candles of the oldest one (scrolled or zoomed out): ask for older ones, if the page loads any
    c.timeScale().subscribeVisibleLogicalRangeChange((r) => {
      if (r && r.from < 20) reachStart.current?.();
    });
    c.subscribeCrosshairMove((p) => hover.current?.(p.time === undefined ? null : Number(p.time)));
    chart.current = c;
    return () => {
      c.remove();
      chart.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // full setData when the interval or units change, otherwise only the newest candles so a zoom/scroll survives
  // new trades coming in
  useEffect(() => {
    const p = price.current, v = vol.current, c = chart.current;
    if (!p || !v || !c) return;
    const key = `${sec}:${unit}:${tv(1)}`;
    const row = (k: Candle) => ({ time: Math.floor(k.t / 1000) as UTCTimestamp, open: tv(k.o), high: tv(k.h), low: tv(k.l), close: tv(k.c) });
    const bar = (k: Candle) => ({ time: Math.floor(k.t / 1000) as UTCTimestamp, value: k.v, color: k.c >= k.o ? "rgba(79,214,156,0.35)" : "rgba(255,122,107,0.35)" });
    const first = candles.length ? candles[0].t : 0, last = candles.length ? candles[candles.length - 1].t : 0;
    const all = () => {
      p.setData(candles.map(row));
      v.setData(candles.map(bar));
    };
    // a different set (interval/unit changed, placeholder replaced, history going further back, or older than
    // what's drawn) gets redrawn completely. same set that only grew at the end: just the new candles
    if (shown.current.key !== key) {
      const ts = c.timeScale(), old = drawn.current;
      const view = keepView && shown.current.key && old.length && candles.length ? ts.getVisibleLogicalRange() : null;
      const offset = ts.scrollPosition();
      all();
      ts.applyOptions({ secondsVisible: sec < 60 });
      if (!view) ts.scrollToRealTime();
      else if (view.to >= old.length - 1) ts.scrollToPosition(offset, false);
      else {
        // scrolled back: the candle nearest the middle stays where it is (same moment, in the new interval), same zoom
        const lo = Math.max(0, Math.ceil(view.from)), hi = Math.min(old.length - 1, Math.floor(view.to));
        const ref = Math.max(lo, Math.min(hi, Math.round((view.from + view.to) / 2))), at = old[ref].t;
        // the new candle whose span holds that moment (longer interval), else the first one after it (shorter)
        let j = candles.findIndex((k) => k.t >= at);
        if (j < 0) j = candles.length - 1;
        else if (j > 0 && candles[j].t > at && candles[j - 1].t + sec * 1000 > at) j--;
        const from = j - (ref - view.from);
        ts.setVisibleLogicalRange({ from, to: from + (view.to - view.from) });
      }
    } else if (first !== shown.current.first || last < shown.current.last) {
      all();
    } else {
      try {
        for (const k of candles) {
          if (k.t < shown.current.last) continue;
          p.update(row(k));
          v.update(bar(k));
        }
      } catch {
        all();
      }
    }
    shown.current = { key, first, last };
    drawn.current = candles;
  }, [candles, sec, unit, tv, keepView]);

  // marks on their candles: B / S for the user's own trades, D for the dev's (or the mark's text)
  useEffect(() => {
    if (!markers.current) return;
    const span = sec * 1000;
    const list = marks
      .map((m) => ({
        time: Math.floor(Math.floor(m.t / span) * span / 1000) as UTCTimestamp,
        position: m.side === "buy" ? ("belowBar" as const) : ("aboveBar" as const),
        color: m.who === "dev" ? "#E3B341" : m.side === "buy" ? UP : DOWN,
        shape: m.text ? (m.side === "buy" ? ("arrowUp" as const) : ("arrowDown" as const)) : ("circle" as const),
        text: m.text ?? (m.who === "dev" ? "D" : m.side === "buy" ? "B" : "S"),
      }))
      .sort((a, b) => a.time - b.time);
    markers.current.setMarkers(hideMarks ? [] : list);
  }, [marks, sec, hideMarks]);

  useEffect(() => {
    const span = sec * 1000;
    const above = new Set(hideMarks ? [] : marks.filter((m) => m.side !== "buy").map((m) => Math.floor(m.t / span) * span));
    boost.current?.set((!hideMarks && boosts) || [], candles, tv, above, !hideMarks && marks.some((m) => m.side === "buy"));
  }, [boosts, candles, tv, marks, sec, hideMarks]);

  // levels get redrawn only when one of them changes, and stay in view while the price scale auto-fits
  const levels = (lines ?? []).map((l) => `${tv(l.price)}|${l.title}|${l.color}|${l.tag ?? l.title}`).join("\n");
  useEffect(() => {
    const p = price.current;
    if (!p || !levels) return;
    const rows = levels.split("\n").map((s) => s.split("|"));
    levelPx.current = rows.map(([at]) => Number(at));
    const made: IPriceLine[] = rows.map(([at, title, color]) =>
      p.createPriceLine({ price: Number(at), color, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title }),
    );
    let last = "";
    const tagOff = () => {
      const c = chart.current;
      if (!c) return;
      const h = c.paneSize().height, right = c.priceScale("right").width() + 8, bottom = c.timeScale().height() + 8;
      // stacked from the edge outward in price order
      const off = rows
        .map(([at, , color, tag]) => ({ at: Number(at), title: tag, color, y: p.priceToCoordinate(Number(at)) }))
        .filter((x) => x.y != null && (x.y < 0 || x.y > h))
        .sort((a, b) => b.at - a.at);
      const out = [
        ...off.filter((x) => x.y! < 0).map((x, i) => ({ title: x.title, color: x.color, up: true, right, edge: 8 + 24 * i })),
        ...off.filter((x) => x.y! > h).reverse().map((x, i) => ({ title: x.title, color: x.color, up: false, right, edge: bottom + 24 * i })),
      ];
      const k = JSON.stringify(out);
      if (k !== last) {
        last = k;
        setOffView(out);
      }
    };
    tagOff();
    const t = setInterval(tagOff, 400);
    // on unmount the chart's cleanup runs first and takes the lines with it
    return () => {
      clearInterval(t);
      levelPx.current = [];
      setOffView([]);
      if (chart.current) made.forEach((x) => p.removePriceLine(x));
    };
  }, [levels]);

  // `first`: jump back to the oldest candle
  useEffect(() => {
    if (first && chart.current) chart.current.timeScale().scrollToPosition(-(candles.length || 0), false);
  }, [first, candles.length]);

  const item: React.CSSProperties = { display: "flex", justifyContent: "space-between", gap: 24, width: "100%", padding: "9px 14px", background: "transparent", border: 0, color: "#F3F1EC", font: "inherit", fontSize: 13, textAlign: "left", cursor: "pointer" };
  const run = (fn: () => void) => () => {
    fn();
    setMenu(null);
  };
  return (
    <div
      style={{ position: "relative", width: "100%", height }}
      onContextMenu={(e) => {
        e.preventDefault();
        const r = e.currentTarget.getBoundingClientRect();
        const x = e.clientX - r.left, y = e.clientY - r.top;
        const value = price.current?.coordinateToPrice(y) ?? null;
        setCopied(false);
        setMenu({ x: Math.min(x, r.width - 240), y: Math.min(y, r.height - 150), value: value == null ? null : Number(value) });
      }}
    >
      <div ref={box} style={{ position: "absolute", inset: 0 }} />
      {offView.map((o, i) => (
        <div
          key={`${o.title}:${i}`}
          style={{
            position: "absolute", right: o.right, [o.up ? "top" : "bottom"]: o.edge, zIndex: 3, pointerEvents: "none",
            padding: "2px 7px", border: `1px dashed ${o.color}`, borderRadius: 3, background: "rgba(14,14,14,0.85)", color: o.color,
            fontFamily: "'IBM Plex Mono', monospace", fontSize: 11, whiteSpace: "nowrap",
          }}
        >
          {o.up ? "↑" : "↓"} {o.title}
        </div>
      ))}
      {menu ? (
        <div
          data-chart-menu
          role="menu"
          style={{ position: "absolute", left: menu.x, top: menu.y, zIndex: 5, width: 232, padding: "6px 0", background: "#161616", border: "1px solid #2A2A2A", borderRadius: 4, boxShadow: "0 8px 24px rgba(0,0,0,0.5)", fontFamily: "inherit" }}
        >
          <button type="button" role="menuitem" style={item} onClick={run(reset)}>
            <span>Reset chart view</span>
            <span style={{ color: "#6E6B66", fontFamily: "'IBM Plex Mono', monospace", fontSize: 12 }}>Alt + R</span>
          </button>
          {menu.value != null && menu.value > 0 ? (
            <button
              type="button"
              role="menuitem"
              style={item}
              onClick={() => {
                void navigator.clipboard?.writeText(pre.current + fmt(menu.value!)).catch(() => null);
                setCopied(true);
                setTimeout(() => setMenu(null), 600);
              }}
            >
              <span>{copied ? "Copied" : `Copy price ${prefix}${fmt(menu.value)}`}</span>
            </button>
          ) : null}
          <div style={{ height: 1, background: "#2A2A2A", margin: "6px 0" }} />
          <button type="button" role="menuitem" style={item} onClick={run(() => setHideMarks((h) => !h))}>
            <span>{hideMarks ? "Show marks on bars" : "Hide marks on bars"}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
