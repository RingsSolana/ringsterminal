// picture of the GitHub or X account a coin pays, served from here so the browser never asks either site
import { isSocial } from "@/lib/curve/redirect";
import { redirectTables, redirectsOn } from "@/server/curveRedirect";
import { accountPicture } from "@/server/curveSocial";
import { clientIp, handle, rateLimit } from "@/server/http";

export const GET = (req: Request, ctx: { params: Promise<{ kind: string; id: string }> }) =>
  handle(async () => {
    rateLimit(`curve-account:${clientIp(req)}`, 600, 60_000);
    const { kind, id } = await ctx.params;
    if (!redirectsOn() || !isSocial(kind) || !/^\d{1,20}$/.test(id)) return new Response("Not found.", { status: 404 });
    await redirectTables();
    const pic = await accountPicture(kind, id);
    if (!pic) return new Response("Not found.", { status: 404 });
    return new Response(new Uint8Array(pic.picture), {
      headers: { "content-type": pic.type, "cache-control": "public, max-age=86400, immutable", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" },
    });
  });
