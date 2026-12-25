// relays a member's creation, trade, exit or stake (what gets checked first is in src/server/curve.ts)
import { curveRelay } from "@/server/curve";
import { ApiError, curveBody, handle, json } from "@/server/http";
import { otherSite } from "@/server/sameSite";

export const POST = (req: Request) =>
  handle(async () => {
    if (otherSite(req)) throw new ApiError(403, "Not allowed.");
    // a stake's or refill's payout records: up to 720 of ~250 bytes each
    return json(await curveRelay(await curveBody(req, 240_000)));
  });
