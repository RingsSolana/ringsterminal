// history for members' record scans, the same download for everyone. no ?from= -> full block names (./[block]) +
// the newest records after them, w/ it the records from that number on
import { curveHistory } from "@/server/curve";
import { clientIp, handle, rateLimit } from "@/server/http";

export const GET = (req: Request) =>
  handle(async () => {
    rateLimit(`curve-history:${clientIp(req)}`, 120, 60_000);
    const from = new URL(req.url).searchParams.get("from");
    const text = await curveHistory(from === null ? undefined : Number(from));
    return new Response(text, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  });
