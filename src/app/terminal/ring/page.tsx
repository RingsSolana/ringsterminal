"use client";
// terminal.<host>/ring: the member's ring. balances only this browser can see, SOL in and out
import RingsCurveDeskRing from "@/design/RingsCurveDeskRing";
import { useCurveRing } from "@/lib/adapters/useCurveRing";
import { useOpenSearch } from "@/lib/curve/search";
import { useCurveHeader } from "@/lib/curve/useRing";

export default function CurveRingPage() {
  return <RingsCurveDeskRing {...useCurveHeader("terminal", "ring")} {...useCurveRing()} onOpenSearch={useOpenSearch()} />;
}
