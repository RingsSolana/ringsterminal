// once at server start: coin boosts left halfway go on
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  const { resumeBoosts } = await import("./server/curve");
  void resumeBoosts();
}
