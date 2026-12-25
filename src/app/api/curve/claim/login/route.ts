// "Sign in with GitHub / X" on the claim page: off to the provider, then back to ./callback/[kind]. always on
// curve.<host>, the cookies and the callback registered with the provider belong to it
import { isSocial } from "@/lib/curve/redirect";
import { redirectsOn } from "@/server/curveRedirect";
import { claimOrigin, socialsOn, startSignIn } from "@/server/curveSocial";
import { clientIp, rateLimit } from "@/server/http";

export async function GET(req: Request) {
  const kind = new URL(req.url).searchParams.get("kind");
  const { origin, here } = claimOrigin(req);
  const go = (to: string, cookie?: string) => new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store", ...(cookie ? { "set-cookie": cookie } : {}) } });
  if (!redirectsOn() || !isSocial(kind) || !socialsOn().includes(kind)) return go(`${origin}/claim?problem=closed`);
  if (!here) return go(`${origin}/api/curve/claim/login?kind=${kind}`);
  try {
    rateLimit(`curve-claim-login:${clientIp(req)}`, 20, 600_000);
  } catch {
    return go(`${origin}/claim?problem=busy`);
  }
  const { url, cookie } = startSignIn(kind, origin);
  return go(url, cookie);
}
