// the coin board: every coin w/ market cap, progress to the pool and 24 h volume, plus where its rewards go when
// that's someone else
import { curveCoins } from "@/server/curve";
import { curveRedirects } from "@/server/curveRedirect";
import { clientIp, handle, json, rateLimit } from "@/server/http";

export const GET = (req: Request) =>
  handle(async () => {
    rateLimit(`curve-coins:${clientIp(req)}`, 240, 60_000);
    const [out, to] = await Promise.all([curveCoins(), curveRedirects().catch(() => new Map())]);
    return json({ ...out, coins: out.coins.map((c) => (to.has(c.mint) ? { ...c, redirect: to.get(c.mint) } : c)) });
  });
