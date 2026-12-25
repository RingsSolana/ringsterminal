// Opening fee texts. A coin's trades can pay more at first, falling to its own fee (openingFee in ring.mjs).
import * as ring from "@/lib/curve/ring.mjs";
import type { Opening } from "@/lib/curve/ring.mjs";

// "36.8%". rounded up to a tenth so a fee that's still falling never reads as the coin's own
export const feeText = (bps: number) => `${Math.ceil(bps / 10) / 10}%`;
// "30 s", "2.5 min", "1 h"
export const spanText = (s: number) => (s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${+(s / 60).toFixed(1)} min` : `${+(s / 3600).toFixed(1)} h`);
// "8:21", "1:08:21"
export const clockText = (s: number) => {
  const two = (n: number) => String(n).padStart(2, "0");
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return `${h ? `${h}:${two(m)}` : m}:${two(s % 60)}`;
};

const numberOf = (text: string) => (/^\d*\.?\d*$/.test(text) && /\d/.test(text) ? Number(text) : NaN);
// the create page's two fields (percent, minutes) -> an Opening for a coin whose own fee is base. an empty fee, or one
// equal to base, means no opening
export function openingOf(fee: string, minutes: string, base: number = ring.FEE_BPS): { opening: Opening | null; feeBad: boolean; minutesBad: boolean } {
  const f = fee.trim();
  if (!f || Math.round(numberOf(f) * 100) === base) return { opening: null, feeBad: false, minutesBad: false };
  const feeBps = Math.round(numberOf(f) * 100), seconds = Math.round(numberOf(minutes.trim()) * 60);
  const feeBad = !(feeBps > base && feeBps <= ring.OPENING_MAX_BPS), minutesBad = !(seconds >= 1 && seconds <= ring.OPENING_MAX_SECONDS);
  return { opening: feeBad || minutesBad ? null : { feeBps, seconds }, feeBad, minutesBad };
}
