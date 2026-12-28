// a coin's trade fee and who gets what, worded for the pages
import * as ring from "@/lib/curve/ring.mjs";
import { feeText } from "@/lib/curve/opening";
import { redirectWords, type Redirect } from "@/lib/curve/redirect";

// the kind byte the curve stores -> RewardsTo
const TO: [ring.RewardsKind, ring.RewardsTo][] = [[ring.HOLDERS, "holders"], [ring.CREATOR, "creator"], [ring.FLOOR, "floor"], [ring.LOANS, "loans"]];
export const rewardsTo = (kind: number | null | undefined): ring.RewardsTo | null => TO.find(([k]) => k === kind)?.[1] ?? null;
// and back to the byte, for a coin that's being made
export const kindByte = (to: ring.RewardsTo | null) => TO.find(([, t]) => t === to)?.[0] ?? null;

// where a creator coin sends its part instead: the account, or plain words while none is picked yet
type Instead = Redirect | string | null | undefined;
const insteadWords = (r: Instead) => (typeof r === "string" ? r : r ? redirectWords(r) : null);

const partTo = (to: ring.RewardsTo, redirect?: Instead) =>
  to === "holders" ? "its stakers" : to === "floor" ? "its floor" : to === "loans" ? "its loan pot" : (insteadWords(redirect) ?? "its creator");

// an opening fee's extra goes where the coin's part goes. coins without rewards send it all to Rings
export const openingTo = (to: ring.RewardsTo | null, redirect?: Instead) => (to ? partTo(to, redirect) : "Rings");

// "0.8% to Rings, 0.7% to its stakers", or "all to Rings". an extra fee goes with the 0.7%
export function feeSplit(feeBps: number, to: ring.RewardsTo | null, redirect?: Instead) {
  if (!to) return "all to Rings";
  return `${feeText(ring.FEE_BPS)} to Rings, ${feeText(feeBps - ring.FEE_BPS)} to ${partTo(to, redirect)}`;
}

// "Each trade pays 1.5%: 0.8% to Rings, 0.7% to its stakers."
export const feeSentence = (feeBps: number, to: ring.RewardsTo | null, redirect?: Instead) =>
  `Each trade pays ${feeText(feeBps)}: ${to ? feeSplit(feeBps, to, redirect) : "all of it to Rings"}.`;

// Props for the fee badge (RingsCurveDeskFee, all but its size). While the opening fee is above the coin's own one it
// shows nowBps, and the coin's part is all of that except Rings' 0.8%. With a redirect the badge gets that account
// kind's icon, or an arrow when there are only words for it so far.
export function feeProps(feeBps: number, to: ring.RewardsTo | null, nowBps = feeBps, redirect?: Instead) {
  const opening = nowBps > feeBps;
  return {
    fee: feeText(opening ? nowBps : feeBps),
    opening,
    feeAfter: opening ? feeText(feeBps) : "",
    ringsPart: feeText(to ? ring.FEE_BPS : feeBps),
    rewardsPart: to ? feeText((opening ? nowBps : feeBps) - ring.FEE_BPS) : "",
    rewardsTo: to === "creator" && redirect ? (typeof redirect === "string" ? ("redirect" as const) : redirect.kind) : (to ?? ""),
    tip: opening
      ? `Opening fee ${feeText(nowBps)} now, the extra above ${feeText(feeBps)} to ${openingTo(to, redirect)}. ${feeSentence(feeBps, to, redirect)}`
      : feeSentence(feeBps, to, redirect),
  };
}
