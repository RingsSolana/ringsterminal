// saves a coin's name, ticker, description, links and picture before it's made, answers the uri for `create`
import { curveOrigin, curveSaveMeta } from "@/server/curveMeta";
import { ApiError, clientIp, curveBody, handle, json, rateLimit } from "@/server/http";
import { otherSite } from "@/server/sameSite";

export const POST = (req: Request) =>
  handle(async () => {
    if (otherSite(req)) throw new ApiError(403, "Not allowed.");
    rateLimit(`curve-meta:${clientIp(req)}`, 20, 3_600_000);
    // up to 1.5 MB each, kept whether the coin gets made or not
    rateLimit("curve-meta:all", 600, 3_600_000);
    rateLimit("curve-meta:day", 3_000, 86_400_000);
    return json(curveSaveMeta(curveOrigin(req), await curveBody(req, 1_500_000)));
  });
