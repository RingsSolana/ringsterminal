import { newNonce } from "@/server/auth";
import { clientIp, handle, json, rateLimit } from "@/server/http";

export async function POST(req: Request) {
  return handle(async () => {
    rateLimit(`nonce:${clientIp(req)}`, 30, 60_000);
    return json({ nonce: await newNonce(), issuedAt: new Date().toISOString() });
  });
}
