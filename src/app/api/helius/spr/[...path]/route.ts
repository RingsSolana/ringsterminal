// Privacy Rings indexer + prover proxy (Helius /v1/spr), adds the API key on the server. Prover requests are
// HPKE-encrypted by the SDK to Helius' attested enclave (the Spr-Tee* headers carry the metadata), so all this relays
// is ciphertext it can't read.
import { BoundedMap } from "@/server/bounded";
import { env } from "@/server/env";
import { ApiError, handle } from "@/server/http";

const forwardsRequestHeader = (h: string) => h === "content-type" || h === "accept" || h === "x-sync" || h === "x-async" || h.startsWith("spr-");
const forwardsResponseHeader = (h: string) => h === "content-type" || h === "retry-after" || h.startsWith("spr-");

// Only the requests the SDK (@heliuslabs/spr) really makes under /v1/spr go through to helius. Recheck this list on
// every SDK upgrade, a refused path gets logged once.
const INDEXER = new Set([
  "getEncryptedUtxosByTags",
  "getShieldedTransactionsByTags",
  "getShieldedTransactionsByNullifiers",
  "getShieldedTransactionsBySignature",
  "getMerkleProofs",
  "getNonInclusionProofs",
  "getUserRecords",
]);
const PROVER_GET = new Set(["attestation", "health", "proving-keys"]);
const PROVING_KEY = /^[a-z0-9_]{1,64}$/; // a proving key's file name w/o ".key". loose so new circuits still pass

type Kind = "prove" | "status" | "other";
// which SDK request this is, null if the SDK never makes it. matched per segment as next hands them over (decoded), so
// an empty segment, "." or "..", or a "/" inside one never passes
function requestKind(method: string, path: string[]): Kind | null {
  if (path.some((s) => s === "" || s === "." || s === "..")) return null;
  const [first, key, last] = path;
  if (path.length === 1) return (method === "POST" && INDEXER.has(first)) || (method === "GET" && PROVER_GET.has(first)) ? "other" : null;
  if (first !== "prove" || !PROVING_KEY.test(key) || path.length > 3) return null;
  if (path.length === 2 || last === "indexed") return method === "POST" ? "prove" : null;
  return last === "status" && method === "GET" ? "status" : null;
}

// each refused path is logged once per proces so a missing one gets noticed. capped, made-up paths can't grow it
const refusedLogged = new BoundedMap<string, true>(200);
function logRefused(method: string, path: string[]) {
  const what = `${method} /${path.join("/")}`.slice(0, 200);
  if (refusedLogged.has(what)) return;
  refusedLogged.set(what, true);
  console.warn(`[helius/spr] refused ${JSON.stringify(what)}: not a request the Privacy Rings SDK makes`);
}

async function forward(req: Request, path: string[]) {
  // same-site only. a GET or a text/plain POST needs no preflight, so another site's page could have its visitors'
  // browsers send requests here
  if (req.headers.get("sec-fetch-site") === "cross-site") throw new ApiError(403, "Not allowed from another site.");
  const kind = requestKind(req.method, path);
  if (!kind) {
    logRefused(req.method, path);
    throw new ApiError(404, "Not found.");
  }
  if (req.method === "POST" && !/^application\/(json|octet-stream)\b/i.test(req.headers.get("content-type") ?? "")) throw new ApiError(415, "Unsupported body.");
  if (Number(req.headers.get("content-length")) > 2_200_000) throw new ApiError(413, "Request too large.");
  const incoming = new URL(req.url);
  const target = new URL(`${env().heliusHost}/v1/spr/${path.map(encodeURIComponent).join("/")}`);
  incoming.searchParams.forEach((v, k) => target.searchParams.set(k, v));
  target.searchParams.set("api-key", env().heliusKey);
  const headers = new Headers();
  req.headers.forEach((v, k) => {
    if (forwardsRequestHeader(k.toLowerCase())) headers.set(k, v);
  });
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
  // a timeout or a dropped connection is a 504, not a 500 with a logged stack. a proof can take minutes (nginx waits
  // 300 s for it), nothing else should
  let res: Response;
  let bytes: ArrayBuffer;
  try {
    res = await fetch(target, {
      method: req.method,
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(kind === "prove" ? 290_000 : 60_000),
    });
    bytes = await res.arrayBuffer();
  } catch {
    throw new ApiError(504, "The indexer didn't answer in time.");
  }
  const out = new Headers({ "cache-control": "no-store" });
  res.headers.forEach((v, k) => {
    if (forwardsResponseHeader(k.toLowerCase())) out.set(k, v);
  });
  return new Response(bytes, { status: res.status, headers: out });
}

type Ctx = { params: Promise<{ path: string[] }> };
export const GET = (req: Request, ctx: Ctx) => handle(async () => forward(req, (await ctx.params).path));
export const POST = (req: Request, ctx: Ctx) => handle(async () => forward(req, (await ctx.params).path));
