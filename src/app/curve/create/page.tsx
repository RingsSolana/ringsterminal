"use client";
import RingsCurveDeskCreate from "@/design/RingsCurveDeskCreate";
import { useCurveCreate } from "@/lib/adapters/useCurveCreate";
import { useCurveFooter, useCurveHeader } from "@/lib/curve/useRing";

export default function CurveCreatePage() {
  return <RingsCurveDeskCreate {...useCurveHeader("curve", "create")} {...useCurveFooter()} {...useCurveCreate()} />;
}
