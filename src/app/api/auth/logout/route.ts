import { signOut } from "@/server/auth";
import { handle, json } from "@/server/http";

export async function POST(req: Request) {
  return handle(async () => json({ ok: true }, 200, { "set-cookie": await signOut(req) }));
}
