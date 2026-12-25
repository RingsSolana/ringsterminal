// github and x send the browser back here. the account gets read once and a 2h session opens on the claim page
import { isSocial } from "@/lib/curve/redirect";
import { redirectTables, redirectsOn } from "@/server/curveRedirect";
import { claimOrigin, endSignIn, finishSignIn, openSession, socialsOn } from "@/server/curveSocial";
import { clientIp, rateLimit } from "@/server/http";

export async function GET(req: Request, { params }: { params: Promise<{ kind: string }> }) {
  const { kind } = await params;
  const { origin } = claimOrigin(req);
  const headers = new Headers({ location: `${origin}/claim`, "cache-control": "no-store", "set-cookie": endSignIn() });
  const back = (problem?: string) => {
    if (problem) headers.set("location", `${origin}/claim?problem=${problem}&with=${isSocial(kind) ? kind : ""}`);
    return new Response(null, { status: 302, headers });
  };
  if (!redirectsOn() || !isSocial(kind) || !socialsOn().includes(kind)) return back("closed");
  try {
    rateLimit(`curve-claim-callback:${clientIp(req)}`, 30, 600_000);
    const account = await finishSignIn(kind, req, origin);
    if (typeof account === "string") return back(account);
    await redirectTables();
    headers.append("set-cookie", await openSession(account));
    return back();
  } catch (e) {
    console.error(`[curve-social] ${kind} sign-in failed:`, (e as Error).message);
    return back("failed");
  }
}
