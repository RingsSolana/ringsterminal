"use client";
import RingsCurveDeskBoard from "@/design/RingsCurveDeskBoard";
import { useCurveTerminalBoard } from "@/lib/adapters/useCurveBoard";
import { useOpenSearch } from "@/lib/curve/search";
import { useCurveHeader } from "@/lib/curve/useRing";

export function CurveBoardView() {
  return <RingsCurveDeskBoard {...useCurveHeader("terminal", "board")} {...useCurveTerminalBoard()} onOpenSearch={useOpenSearch()} />;
}
