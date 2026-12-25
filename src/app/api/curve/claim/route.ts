// claim page API: what the signed-in GitHub or X account's coins hold for it, and claiming that to a wallet (the
// payout itself goes out from curveRedirect.ts within a minute)
import { assertPayable, claimRedirected, redirectTables, redirectedTo, redirectsOn } from "@/server/curveRedirect";
import { closeSession, sessionAccount, socialsOn } from "@/server/curveSocial";
import { ApiError, clientIp, curveBody, handle, json, rateLimit } from "@/server/http";
import { foreignCall, foreignWrite } from "@/server/sameSite";
import { isSanctioned } from "@/server/screening";

export const GET = (req: Request) =>
  handle(async () => {
    if (foreignCall(req)) throw new ApiError(403, "This answers Rings' own pages only.");
    rateLimit(`curve-claim:${clientIp(req)}`, 120, 60_000);
    if (!redirectsOn()) return json({ kinds: [], account: null });
    await redirectTables();
    const account = await sessionAccount(req);
    if (!account) return json({ kinds: socialsOn(), account: null });
    return json({ kinds: socialsOn(), account, ...(await redirectedTo(account.kind, account.id)) });
  });

export const POST = (req: Request) =>
  handle(async () => {
    // the sign-in cookie comes along from any page of the same site, so only this page's own JSON gets in
    if (foreignWrite(req)) throw new ApiError(403, "This answers Rings' own pages only.");
    const b = await curveBody(req, 1_024);
    if (redirectsOn()) await redirectTables();
    if (b.action === "signout") return json({ ok: true }, 200, { "set-cookie": await closeSession(req) });
    if (b.action !== "claim") throw new ApiError(400, "Unknown action.");
    if (!redirectsOn()) throw new ApiError(404, "Not found.");
    const account = await sessionAccount(req);
    if (!account) throw new ApiError(401, "Your sign-in has ended. Sign in again.");
    rateLimit(`curve-claim:${account.kind}:${account.id}`, 20, 600_000);
    const wallet = typeof b.wallet === "string" ? b.wallet.trim() : "";
    await assertPayable(wallet);
    if (await isSanctioned(wallet, "curve-claim")) throw new ApiError(403, "Rings can't pay that wallet.");
    const made = await claimRedirected(account.kind, account.id, wallet, typeof b.mint === "string" ? b.mint : null);
    if (!made.claims) throw new ApiError(400, "Nothing is ready to claim right now.");
    return json(made);
  });
