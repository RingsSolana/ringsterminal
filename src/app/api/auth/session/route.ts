// the wallet this browser's session cookie belongs to (null if none or expired). a page that remembers its unlock
// asks this before it signs in again
import { sessionWallet } from "@/server/auth";
import { clientIp, handle, json, rateLimit } from "@/server/http";

export async function GET(req: Request) {
  return handle(async () => {
    rateLimit(`session:${clientIp(req)}`, 60, 60_000);
    return json({ wallet: await sessionWallet(req) });
  });
}
