import { signIn } from "@/server/auth";
import { body, clientIp, handle, json, rateLimit } from "@/server/http";

export async function POST(req: Request) {
  return handle(async () => {
    rateLimit(`verify:${clientIp(req)}`, 30, 60_000);
    const input = await body<{ message: string; signature: string; accountSignature?: string }>(req);
    // the site the message has to name. Host only: nginx sets it to the site asked for, while X-Forwarded-Host comes
    // straight from the client and would let a message signed for another site sign in here
    const host = req.headers.get("host") ?? "";
    const { wallet, cookie } = await signIn(input, host);
    return json({ wallet }, 200, { "set-cookie": cookie });
  });
}
