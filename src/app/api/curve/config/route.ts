// relayer + tree a member's payment names, and the proof fee
import { curveConfig } from "@/server/curve";
import { handle, json } from "@/server/http";

export const GET = () => handle(async () => json(await curveConfig(), 200, { "cache-control": "public, max-age=60" }));
