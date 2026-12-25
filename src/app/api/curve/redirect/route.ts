// the create form's questions about a coin's rewards payee: which kinds are open, can this wallet be paid, which
// GitHub/X account a handle belongs to. POST hands out the claim key a coin about to be made names for one of them
import { SOCIAL_NAME, handleOf, isRedirectKind } from "@/lib/curve/redirect";
import { assertPayable, registerRedirect, redirectTerms, redirectsOn } from "@/server/curveRedirect";
import { accountNamed, socialsOn } from "@/server/curveSocial";
import { ApiError, clientIp, curveBody, handle, json, rateLimit } from "@/server/http";
import { otherSite } from "@/server/sameSite";

export const GET = (req: Request) =>
  handle(async () => {
    if (otherSite(req)) throw new ApiError(403, "Not allowed.");
    const q = new URL(req.url).searchParams;
    const ip = clientIp(req);
    rateLimit(`curve-redirect:${ip}`, 90, 600_000);
    const kind = q.get("kind");
    if (kind === null) return json(redirectsOn() ? { kinds: ["wallet", ...socialsOn()], pays: redirectTerms() } : { kinds: [] });
    if (!redirectsOn()) throw new ApiError(404, "Sending a coin's rewards to someone else isn't open here yet.");
    if (!isRedirectKind(kind)) throw new ApiError(400, "Unknown kind.");
    const text = (q.get("name") ?? "").trim().slice(0, 200);
    if (kind === "wallet") {
      await assertPayable(text);
      return json({ kind, id: text, name: "", display: "", avatar: null });
    }
    const name = handleOf(kind, text);
    if (!name) throw new ApiError(400, kind === "github" ? "That isn't a GitHub username." : "That isn't an X handle.");
    rateLimit(`curve-redirect-${kind}:${ip}`, 20, 600_000);
    const account = await accountNamed(kind, name, ip);
    if (!account) throw new ApiError(404, `There is no ${SOCIAL_NAME[kind]} account called @${name}.`);
    return json(account);
  });

export const POST = (req: Request) =>
  handle(async () => {
    if (otherSite(req)) throw new ApiError(403, "Not allowed.");
    const ip = clientIp(req);
    rateLimit(`curve-redirect-key:${ip}`, 20, 3_600_000);
    rateLimit("curve-redirect-key:all", 3_000, 3_600_000);
    const b = await curveBody(req, 2_048);
    return json(await registerRedirect(b.mint, b.to));
  });
