import { curveImage } from "@/server/curveMeta";
import { handle } from "@/server/http";

export const GET = (_req: Request, ctx: { params: Promise<{ mint: string }> }) =>
  handle(async () => {
    const img = curveImage((await ctx.params).mint);
    if (!img) return new Response("Not found.", { status: 404 });
    return new Response(new Uint8Array(img.bytes), {
      headers: { "content-type": img.type, "cache-control": "public, max-age=86400, immutable", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" },
    });
  });
