"use client";
// curve.<host>/, every coin made on the curve
import RingsCurveDeskLaunch from "@/design/RingsCurveDeskLaunch";
import { useCurveBoard } from "@/lib/adapters/useCurveBoard";
import { useCurveFooter, useCurveHeader } from "@/lib/curve/useRing";

export default function CurveHome() {
  return <RingsCurveDeskLaunch {...useCurveHeader("curve", "launch")} {...useCurveFooter()} {...useCurveBoard()} />;
}
