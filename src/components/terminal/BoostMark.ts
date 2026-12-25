// rocket badges over the candles where the boost bought (TerminalChart's `boosts`), one per candle with a count when
// there's more than one. drawn on the chart's canvas as a series primitive so they move with it, above candles + marks
import type { AutoscaleInfo, IPrimitivePaneView, ISeriesPrimitive, Logical, SeriesAttachedParameter, Time } from "lightweight-charts";

const R = 15, GAP = 9; // badge radius, gap to whatever is under it (px)
// badges can overlap, rockets can't: min distance side by side / stacked (px)
const BESIDE = 14, ABOVE = 19;
const GOLD = "#F2C14E";
// 24x24: body, fins, flame. the window is a dot drawn seperately
const ROCKET =
  "M12 2.6c2.9 2.4 4.3 5.5 4.3 9.2v5H7.7v-5c0-3.7 1.4-6.8 4.3-9.2Z" +
  "M7.7 11.8 5 14.7v4.1l2.7-2M16.3 11.8l2.7 2.9v4.1l-2.7-2" +
  "M10.3 19.4c.3 1.1.9 1.9 1.7 2.5.8-.6 1.4-1.4 1.7-2.5";

type Bar = { t: number; h: number };
type Badge = { x: number; y: number; n: number };

// count pill width w/o its round ends
const flat = (b: Badge) => Math.max(0.01, 6 * String(b.n).length - 7);
// would a's count sit on b's rocket
const covers = (a: Badge, b: Badge) => a !== b && b.x > a.x - 1 && b.x < a.x + 26 + flat(a) && b.y > a.y - 5 && b.y < a.y + 28;

export class BoostMark implements ISeriesPrimitive<Time> {
  private on: SeriesAttachedParameter<Time> | null = null;
  // highs: each candle's high as shown. buys: [candle index, count]. marked: candles with a mark over them
  private highs: number[] = [];
  private buys: [at: number, n: number][] = [];
  private marked: number[] = [];
  private below = 0;
  private rocket: Path2D | null = null;
  private readonly views: readonly IPrimitivePaneView[] = [
    { zOrder: () => "top", renderer: () => ({ draw: (target) => target.useMediaCoordinateSpace(({ context }) => this.draw(context)) }) },
  ];

  attached(on: SeriesAttachedParameter<Time>) {
    this.on = on;
  }
  detached() {
    this.on = null;
  }
  paneViews() {
    return this.views;
  }

  // boosts = buy times (ms), above = start times (ms) of the candles that have a mark over them
  set(boosts: readonly number[], bars: readonly Bar[], shown: (v: number) => number, above: ReadonlySet<number>, below: boolean) {
    const buys = new Map<number, number>();
    for (const t of boosts) {
      const at = bars.findLastIndex((b) => b.t <= t);
      if (at >= 0) buys.set(at, (buys.get(at) ?? 0) + 1);
    }
    this.buys = [...buys].sort(([a], [b]) => a - b);
    this.highs = buys.size ? bars.map((b) => shown(b.h)) : [];
    this.marked = buys.size ? bars.flatMap((b, i) => (above.has(b.t) ? [i] : [])) : [];
    this.below = below ? 24 : 0;
    this.on?.requestUpdate();
  }

  // room above the candles for the badges in view, keeps the marks' room below
  autoscaleInfo(from: Logical, to: Logical): AutoscaleInfo | null {
    const seen = this.buys.filter(([at]) => at >= from && at <= to), wide = this.wide();
    if (!this.on || !wide || !seen.length) return null;
    const rows = seen.some(([at], i) => i > 0 && (at - seen[i - 1][0]) * wide < BESIDE) ? this.rows() : 1;
    const mark = this.marked.some((m) => seen.some(([at]) => Math.abs(at - m) * wide < R + 1 + wide)) ? 34 : 0;
    const free = this.on.chart.paneSize().height * this.on.series.priceScale().options().scaleMargins.top;
    return { priceRange: null, margins: { above: Math.max(0, GAP + 2 * R + (rows - 1) * ABOVE + 4 + mark - free), below: this.below } };
  }

  // px from one candle to the next, 0 until the chart has drawn
  private wide() {
    const ts = this.on?.chart.timeScale(), a = ts?.logicalToCoordinate(0 as Logical), b = ts?.logicalToCoordinate(1 as Logical);
    return a == null || b == null ? 0 : b - a;
  }

  // how many rows close badges can stack into, fewer on a short (phone) chart
  private rows() {
    return this.on && this.on.chart.paneSize().height < 240 ? 2 : 3;
  }

  private places(): Badge[] {
    const out: Badge[] = [], wide = this.wide(), rows = this.rows();
    if (!this.on || !wide) return out;
    const { chart, series } = this.on, reach = Math.ceil((R + 1) / wide);
    for (const [at, n] of this.buys) {
      const x = chart.timeScale().logicalToCoordinate(at as Logical);
      let top = Infinity;
      for (let i = Math.max(0, at - reach); i <= Math.min(this.highs.length - 1, at + reach); i++) {
        const y = series.priceToCoordinate(this.highs[i]);
        // leave room for a mark's circle + letter
        if (y !== null) top = Math.min(top, y - (this.marked.includes(i) ? Math.min(30, Math.max(12, wide)) + 20 : 0));
      }
      if (x === null || top === Infinity) continue;
      // lowest row that clears the rockets before it, else the clearest. none if they'd be too close to tell apart
      const near = out.filter((b) => x - b.x < BESIDE);
      let clear = 0.5, y: number | null = null;
      for (let row = 0; row < rows && clear < 1; row++) {
        const to = top - GAP - R - row * ABOVE;
        const is = Math.min(1, ...near.map((b) => Math.max((x - b.x) / BESIDE, Math.abs(to - b.y) / ABOVE)));
        if (is > clear) [clear, y] = [is, to];
      }
      if (y !== null) out.push({ x, y, n });
    }
    return out;
  }

  private draw(c: CanvasRenderingContext2D) {
    const badges = this.places();
    c.lineWidth = 1.5;
    c.fillStyle = "rgba(227,179,65,0.16)";
    c.strokeStyle = "rgba(227,179,65,0.42)";
    for (const { x, y } of badges) {
      c.beginPath();
      c.arc(x, y, R, 0, Math.PI * 2);
      c.fill();
      c.stroke();
    }
    c.lineCap = c.lineJoin = "round";
    c.lineWidth = 1.7;
    c.fillStyle = c.strokeStyle = GOLD;
    for (const { x, y } of badges) {
      c.save();
      c.translate(x, y);
      c.scale(0.9, 0.9);
      c.translate(-12, -12.3);
      c.stroke((this.rocket ??= new Path2D(ROCKET)));
      c.beginPath();
      c.arc(12, 10, 1.6, 0, Math.PI * 2);
      c.fill();
      c.restore();
    }
    // counts at the lower right, all or nothing: if one would cover a rocket none are drawn
    const many = badges.filter((b) => b.n > 1);
    if (many.some((a) => badges.some((b) => covers(a, b)))) return;
    c.font = "600 9.5px 'IBM Plex Mono', monospace";
    c.textAlign = "center";
    c.textBaseline = "middle";
    for (const b of many) {
      const x = b.x + 12.5, y = b.y + 11.5;
      c.beginPath();
      c.moveTo(x, y);
      c.lineTo(x + flat(b), y);
      for (const [width, color] of [[16, "#0E0E0E"], [13, GOLD]] as const) {
        c.lineWidth = width;
        c.strokeStyle = color;
        c.stroke();
      }
      c.fillStyle = "#1A1508";
      c.fillText(String(b.n), x + flat(b) / 2, y + 0.5);
    }
  }
}
