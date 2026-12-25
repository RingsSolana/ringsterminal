// how the pages write numbers, times and addresses (imported as F everywhere), so they all say it the same way

const SUB = "₀₁₂₃₄₅₆₇₈₉";

/** 1,234,567 */
export const int = (n: number) => Math.round(n).toLocaleString("en-US");

// short figure for a glance: 41.2K, 1.9M, 315, 4.82, 0.0198
export function compact(n: number): string {
  if (!isFinite(n)) return "—";
  const a = Math.abs(n);
  const cut = (v: number, unit: string) => `${n < 0 ? "−" : ""}${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)}${unit}`.replace(/\.0+(?=[KMB]?$)/, "").replace(/(\.\d*?[1-9])0+(?=[KMB]?$)/, "$1");
  if (a >= 1e9) return cut(a / 1e9, "B");
  if (a >= 1e6) return cut(a / 1e6, "M");
  if (a >= 1e3) return cut(a / 1e3, "K");
  if (a >= 1) return cut(a, "");
  if (a === 0) return "0";
  return `${n < 0 ? "−" : ""}${Number(a.toPrecision(3))}`;
}
export const usd = (n: number) => `$${compact(n)}`;
export const coin = (n: number, c: string) => `${compact(n)} ${c}`;

/** Plain amount with seperators, up to `max` decimals (none from 1000 up): 0.5282, 12.4, 34,500,000 */
export function amount(n: number, max = 4): string {
  if (!isFinite(n)) return "—";
  return n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 0 : max });
}
// lamports (a bigint or the api's string) as "0.000042 SOL", cut like amount(). six places unless said otherwise,
// claims and payouts can be tiny
export const sol = (lamports: bigint | string, max = 6) => `${amount(Number(lamports) / 1e9, max)} SOL`;

// +18.4% or −6.2% (real minus sign)
export const pct = (p: number) => `${p >= 0 ? "+" : "−"}${Math.abs(p).toFixed(Math.abs(p) >= 100 ? 0 : 1)}%`;

// time since, short: 12s, 4m, 3h, 2d. nb: `now` is in ms but `at` in seconds
export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.floor(now / 1000 - at));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number) => String(n).padStart(2, "0");
/** 9 Nov 2026 */
export function day(at: number): string {
  const d = new Date(at * 1000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
/** 11 Nov 2026 · 12:21 UTC */
export const dayTime = (at: number) => `${day(at)} · ${two(new Date(at * 1000).getUTCHours())}:${two(new Date(at * 1000).getUTCMinutes())} UTC`;
/** 14:24:08 (UTC) */
export function clock(at: number): string {
  const d = new Date(at * 1000);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
}

// tiny prices in the design's subscript-zeros notation, 0.000000212 -> 0.0₆212. sub = how many zeros follow the
// point, rest = the digits after them. from 0.1 up there are none, so plain holds the normal number and sub is ""
export function priceParts(p: number): { sub: string; rest: string; plain: string | null } {
  if (!isFinite(p) || p <= 0) return { sub: "", rest: "", plain: "0" };
  if (p >= 0.1) return { sub: "", rest: "", plain: String(Number(p.toPrecision(4))) };
  const exp = Math.floor(Math.log10(p)); // -7 for 2.12e-7
  const zeros = -exp - 1;
  const digits = Math.round(p / 10 ** (exp - 2)); // three significant digits
  const rest = String(digits >= 1000 ? Math.round(digits / 10) : digits).replace(/0+$/, "") || "0";
  return { sub: String(digits >= 1000 ? zeros - 1 : zeros), rest, plain: null };
}
// the same as one string: 0.0₆212, or just 0.25 when no subscript is needed
export function price(p: number): string {
  const x = priceParts(p);
  return x.plain ?? `0.0${x.sub.replace(/\d/g, (d) => SUB[Number(d)]!)}${x.rest}`;
}

export const shortAddress = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);
