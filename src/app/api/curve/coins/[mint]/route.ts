// one coin, its public trades and chart. if its rewards go to someone else: who, and what was sent to them
import { curveCoin, curveKeepWarm } from "@/server/curve";
import { coinPayouts, curveRedirects, redirectTerms } from "@/server/curveRedirect";
import { clientIp, handle, json, rateLimit } from "@/server/http";

export const GET = (req: Request, ctx: { params: Promise<{ mint: string }> }) =>
  handle(async () => {
    rateLimit(`curve-coins:${clientIp(req)}`, 240, 60_000);
    const q = new URL(req.url).searchParams;
    const mint = (await ctx.params).mint;
    const [coin, to] = await Promise.all([curveCoin(mint, Number(q.get("tf")), Number(q.get("since"))), curveRedirects().catch(() => new Map())]);
    // a coin page is open, someone may trade in a moment
    curveKeepWarm();
    const redirect = to.get(mint);
    if (!redirect) return json(coin);
    return json({ ...coin, coin: { ...coin.coin, redirect }, payouts: await coinPayouts(mint).catch(() => []), pays: redirectTerms() });
  });
