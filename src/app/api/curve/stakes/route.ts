// payout records left per stake, so a member's page refills its own before they run out
import { curveStakesLeft } from "@/server/curve";
import { handle, json } from "@/server/http";

export const GET = () => handle(async () => json(await curveStakesLeft(), 200, { "cache-control": "public, max-age=30" }));
