// SOL's USD price from Jupiter's price API, via jupiter.ts (our key and host when set, lite-api.jup.ag without)
import { jupiterFetch } from "./jupiter";

const SOL = "So11111111111111111111111111111111111111112";
const PRICE = "/price/v3?ids=";

let solUsdCache: { at: number; usd: number } | null = null;
// cached for 10 s
export async function solUsd(): Promise<number> {
  if (solUsdCache && Date.now() - solUsdCache.at < 10_000) return solUsdCache.usd;
  const res = await jupiterFetch(`${PRICE}${SOL}`, { headers: { accept: "application/json" }, timeoutMs: 10_000 });
  const usd = ((await res.json()) as Record<string, { usdPrice?: number }>)[SOL]?.usdPrice;
  if (!res.ok || !usd) throw new Error("SOL price unavailable");
  solUsdCache = { at: Date.now(), usd };
  return usd;
}
