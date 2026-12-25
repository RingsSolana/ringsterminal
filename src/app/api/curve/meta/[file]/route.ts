// a coin's metadata file as wallets and explorers read it: <site>/api/curve/meta/<mint>.json
import { curveMetaJson, curveOrigin } from "@/server/curveMeta";
import { handle } from "@/server/http";

export const GET = (req: Request, ctx: { params: Promise<{ file: string }> }) =>
  handle(async () => {
    const mint = (await ctx.params).file.replace(/\.json$/i, "");
    const body = curveMetaJson(curveOrigin(req), mint);
    if (!body) return new Response("Not found.", { status: 404, headers: { "cache-control": "public, max-age=30" } });
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" },
    });
  });
