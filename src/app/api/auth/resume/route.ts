// sign in again without a wallet prompt (resume() in server/auth.ts), for a browser that remembers its unlock but
// lost its session
import { resume } from "@/server/auth";
import { body, clientIp, handle, json, rateLimit } from "@/server/http";

export async function POST(req: Request) {
  return handle(async () => {
    rateLimit(`resume:${clientIp(req)}`, 30, 60_000);
    const input = await body<{ message: string; signature: string }>(req);
    // Host header only, same reason as in auth/verify
    const host = req.headers.get("host") ?? "";
    const { wallet, cookie } = await resume(input, host);
    return json({ wallet }, 200, { "set-cookie": cookie });
  });
}
