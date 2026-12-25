// a full history block, named by its content so it never changes and browsers keep it for good
import { gunzipSync } from "node:zlib";
import { curveHistoryBlock } from "@/server/curve";
import { ApiError, clientIp, handle, rateLimit } from "@/server/http";

export const GET = (req: Request, ctx: { params: Promise<{ block: string }> }) =>
  handle(async () => {
    rateLimit(`curve-block:${clientIp(req)}`, 600, 60_000);
    const zipped = await curveHistoryBlock((await ctx.params).block);
    if (!zipped) throw new ApiError(404, "Not found.");
    const gzip = /\bgzip\b/.test(req.headers.get("accept-encoding") ?? "");
    return new Response(new Uint8Array(gzip ? zipped : gunzipSync(zipped)), {
      headers: {
        "content-type": "application/json", "cache-control": "public, max-age=31536000, immutable", vary: "accept-encoding",
        ...(gzip ? { "content-encoding": "gzip" } : {}),
      },
    });
  });
