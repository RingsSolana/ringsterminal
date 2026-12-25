"use client";
// same ring page as the terminal's, with this site's header
import RingsCurveDeskRing from "@/design/RingsCurveDeskRing";
import { useCurveRing } from "@/lib/adapters/useCurveRing";
import { useCurveHeader } from "@/lib/curve/useRing";

export default function CurveRingPage() {
  return <RingsCurveDeskRing {...useCurveHeader("curve", "ring")} {...useCurveRing()} />;
}
