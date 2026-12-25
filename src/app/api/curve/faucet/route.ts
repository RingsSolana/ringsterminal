// devnet faucet: 0.1 SOL to a member's wallet once a day (checks in src/server/curveFaucet.ts), and what's left for
// the page
import { faucetClaim, faucetLeft } from "@/server/curveFaucet";
import { ApiError, clientIp, curveBody, handle, json, rateLimit } from "@/server/http";
import { otherSite } from "@/server/sameSite";

export const GET = (req: Request) =>
  handle(async () => {
    const ip = clientIp(req);
    rateLimit(`curve-faucet-left:${ip}`, 120, 60_000);
    return json(await faucetLeft(ip));
  });

export const POST = (req: Request) =>
  handle(async () => {
    if (otherSite(req)) throw new ApiError(403, "Not allowed.");
    const ip = clientIp(req);
    rateLimit(`curve-faucet:${ip}`, 10, 60_000);
    return json(await faucetClaim((await curveBody(req, 1_024)).wallet, ip));
  });
