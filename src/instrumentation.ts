// once at server start: coin boosts left halfway go on. the sync that does it sets up curveService() first, which is
// what starts the trade feed, the payout bots and the purse watch
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  const { resumeBoosts } = await import("./server/curve");
  void resumeBoosts();
}
