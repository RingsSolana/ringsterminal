// Solana JSON-RPC proxy: the browser never sees the Helius key.
import { BoundedMap } from "@/server/bounded";
import { env } from "@/server/env";
import { ApiError, clientIp, handle, warnEvery } from "@/server/http";

// getProgramAccountsV2 is helius' paged version of the same whole-program scan. neither our code nor the SDK sends it
const BLOCKED = new Set(["getProgramAccounts", "getProgramAccountsV2", "getLargestAccounts", "requestAirdrop"]);

const MAX_BODY = 262_144; // real calls are a few KB at most, a sendTransaction is under 2 KB
const MAX_CALLS = 10; // per batch. we don't send batches, and helius takes 10 at most for some methods anyway
const CRITICAL = new Set(["sendTransaction", "getSignatureStatuses", "getLatestBlockhash", "getBlockHeight"]);

// the one program scan the SDK needs during a wallet sync: every SPL asset registration of the privacy program
// (48-byte accounts, 1-byte discriminator at offset 0). any other getProgramAccounts stays blocked
const SPP_PROGRAM = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";
type Call = { id?: unknown; method?: unknown; params?: unknown };
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const COMMITMENTS = new Set(["processed", "confirmed", "finalized"]);
// exactly the call the SDK's fetchSplAssetRegistrations makes: getProgramAccounts(SPP, { commitment, minContextSlot,
// encoding: "base64", filters: [{ dataSize: 48 }, { memcmp: { offset: 0, encoding: "base64", bytes: "BQ==" } }] }),
// filters in either order, commitment and slot optional. anything more or different (withContext, dataSlice, another
// discriminator) is just another scan and blocked like any
function isRegistryScan(call: Call) {
  if (!Array.isArray(call.params) || call.params.length !== 2) return false;
  const [program, config] = call.params as unknown[];
  if (program !== SPP_PROGRAM || !isObject(config) || !onlyKeys(config, ["commitment", "minContextSlot", "encoding", "filters"])) return false;
  if (config.minContextSlot !== undefined && !(Number.isSafeInteger(config.minContextSlot) && (config.minContextSlot as number) >= 0)) return false;
  if (config.encoding !== "base64" || (config.commitment !== undefined && !COMMITMENTS.has(config.commitment as string))) return false;
  const filters = config.filters;
  if (!Array.isArray(filters) || filters.length !== 2) return false;
  const size = (f: unknown) => isObject(f) && onlyKeys(f, ["dataSize"]) && f.dataSize === 48;
  const tag = (f: unknown) => {
    const m = isObject(f) && onlyKeys(f, ["memcmp"]) ? f.memcmp : undefined;
    return isObject(m) && onlyKeys(m, ["offset", "encoding", "bytes"]) && m.offset === 0 && m.bytes === "BQ==" && (m.encoding === undefined || m.encoding === "base64");
  };
  return (size(filters[0]) && tag(filters[1])) || (tag(filters[0]) && size(filters[1]));
}
// only for a call isRegistryScan let through
const scanConfig = (call: Call) => (call.params as unknown[])[1] as { commitment?: string; minContextSlot?: number };

// a send or a confirmation, which forward gives the long timeout
function isSend(call: Call) {
  const m = String(call.method);
  if (m !== "getSignatureStatuses") return CRITICAL.has(m);
  // the browser asks about one sig, from recent status. long lists or history searches are archive reads
  const [sigs, opts] = Array.isArray(call.params) ? (call.params as unknown[]) : [];
  return Array.isArray(sigs) && sigs.length <= 10 && !(isObject(opts) && opts.searchTransactionHistory);
}

// The registry scan reads the whole program and every wallet sync in every signed-in tab can run it, but the answer is
// the same for everyone and only changes when a coin gets registered. So browsers share one answer for 5 s, and misses
// at the same time share one request. A request with minContextSlot only gets a listing read at that slot or later,
// b/c the SDK skips the payments in a coin the listing lacks, for good. "local" calls always ask the chain and their
// answer refreshes the shared one. Kept per commitment on globalThis (next can load a module more than once), and
// byte for byte as helius sent it: rentEpoch is a u64 that a JSON round trip would round.
const REGISTRY_FRESH_MS = 5_000;
const SCAN_TRIES = 5;
const SCAN_PAUSE_MS = 400; // least gap between two browser scans, whatever slots they ask for
// the pool's asset counter (getSplAssetCounterAddress in @heliuslabs/spr/addresses). asset ids start at 2, no gaps
const ASSET_COUNTER = "5Nr5ghJqrQwXZqsQvLTSL23kMsH3kQp2JsUUtiN1DF17";
type Upstream = { status: number; type: string; bytes: ArrayBuffer };
// result is the listing's raw text
type Listing = { result: string; count: number; slot: number };
type Scan = Listing | { failed: Upstream };
type Kept = { listing?: Listing; at: number; pending?: Promise<Scan> };
const registryScans: BoundedMap<string, Kept> = ((globalThis as { __ringsRegistryScans?: BoundedMap<string, Kept> }).__ringsRegistryScans ??=
  new BoundedMap<string, Kept>(8));

// this commitment's entry, a new empty one the first time
function scanEntry(commitment: string): Kept {
  let k = registryScans.get(commitment);
  if (!k) {
    k = { at: 0 };
    registryScans.set(commitment, k);
  }
  return k;
}

// raw text of a top-level member of a JSON object, exactly as sent (big ints and all). `text` must be valid JSON
function rawMember(text: string, key: string): string | undefined {
  let i = 0;
  const ws = () => {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  const skipString = () => {
    i++; // the opening quote
    while (i < text.length) {
      const c = text[i++];
      if (c === "\\") i++;
      else if (c === '"') return;
    }
  };
  const skipValue = () => {
    const c = text[i];
    if (c === '"') return skipString();
    if (c === "{" || c === "[") {
      let depth = 0;
      while (i < text.length) {
        const d = text[i];
        if (d === '"') {
          skipString();
          continue;
        }
        i++;
        if (d === "{" || d === "[") depth++;
        else if ((d === "}" || d === "]") && --depth === 0) return;
      }
      return;
    }
    while (i < text.length && !",}] \t\n\r".includes(text[i])) i++;
  };
  ws();
  if (text[i] !== "{") return undefined;
  i++;
  for (;;) {
    ws();
    if (text[i] !== '"') return undefined;
    const start = i;
    skipString();
    const name: unknown = JSON.parse(text.slice(start, i));
    ws();
    if (text[i] !== ":") return undefined;
    i++;
    ws();
    const from = i;
    skipValue();
    if (name === key) return text.slice(from, i);
    ws();
    if (text[i] !== ",") return undefined;
    i++;
  }
}

// value, raw text and slot of a successful answer (JSON, no error, a result with a context). undefined otherwise
function parseAnswer(u: Upstream): { value: unknown; raw: string; slot: number } | undefined {
  if (u.status < 200 || u.status > 299) return undefined;
  try {
    const text = new TextDecoder().decode(u.bytes);
    const answer: unknown = JSON.parse(text);
    const result = isObject(answer) && (answer.error === undefined || answer.error === null) ? answer.result : undefined;
    if (isObject(result) && isObject(result.context) && Number.isSafeInteger(result.context.slot)) {
      return { value: result.value, raw: rawMember(rawMember(text, "result") ?? "", "value") ?? JSON.stringify(result.value), slot: result.context.slot as number };
    }
  } catch {
    // not JSON: passed on as is, never kept
  }
  return undefined;
}

// how many assets the counter account says are registered, 0 if it doesn't read as one
function registeredCount(account: unknown): number {
  const data = isObject(account) && Array.isArray(account.data) ? Buffer.from(String(account.data[0]), "base64") : null;
  return data?.length === 16 && data[0] === 6 ? Number(data.readBigUInt64LE(8)) - 2 : 0;
}

// the kept listing while the counter shows nothing new, else a fresh scan (again while the node lists fewer assets
// than the counter)
async function readRegistry(commitment: string): Promise<Scan> {
  const started = Date.now();
  const at = commitment ? { commitment } : {};
  const ask = (method: string, params: unknown[]) => forward(JSON.stringify({ jsonrpc: "2.0", id: "rings-registry", method, params }));
  const counter = () => ask("getAccountInfo", [ASSET_COUNTER, { ...at, encoding: "base64" }]).then(parseAnswer, () => undefined);
  const keep = (listing: Listing) => {
    const k = scanEntry(commitment);
    // a scan that started later may be kept already
    if (started >= k.at) Object.assign(k, { listing, at: started });
    return listing;
  };
  const had = scanEntry(commitment).listing;
  const counted = had && (await counter());
  if (had && counted && registeredCount(counted.value) > 0 && had.count >= registeredCount(counted.value)) return keep({ ...had, slot: Math.max(had.slot, counted.slot) });
  for (let tries = 1; ; tries++) {
    const [u, c] = await Promise.all([
      ask("getProgramAccounts", [SPP_PROGRAM, { ...at, withContext: true, encoding: "base64", filters: [{ dataSize: 48 }, { memcmp: { offset: 0, encoding: "base64", bytes: "BQ==" } }] }]),
      counter(),
    ]);
    const scan = parseAnswer(u);
    if (!scan || !Array.isArray(scan.value)) return { failed: u };
    const lacks = registeredCount(c?.value) - scan.value.length;
    if (lacks > 0 && tries < SCAN_TRIES) continue;
    if (lacks > 0) warnEvery("rpc-registry", 600_000, `[helius/rpc] the asset listing lacks ${lacks} registration(s)`);
    return keep({ result: scan.raw, count: scan.value.length, slot: Math.min(scan.slot, c?.slot ?? scan.slot) });
  }
}

// what the rpc itself answers while it's behind the asked slot
const behindReply = (slot: number): Upstream => ({
  status: 200,
  type: "application/json",
  bytes: new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: "rings-registry", error: { code: -32016, message: "Minimum context slot has not been reached", data: { contextSlot: slot } } })).buffer,
});

// a listing read at slot `min` or later. browsers get the kept one while it's fresh, otherwise they share one request
async function registryAt(commitment: string, min: number, local: boolean): Promise<Scan> {
  const k = scanEntry(commitment);
  const scan = async () => {
    await new Promise((r) => setTimeout(r, Math.max(0, k.at + SCAN_PAUSE_MS - Date.now())));
    return readRegistry(commitment);
  };
  for (let tries = 1; ; tries++) {
    if (!local && k.listing && k.listing.slot >= min && Date.now() - k.at < REGISTRY_FRESH_MS) return k.listing;
    const got = await (local ? scan() : (k.pending ??= scan().finally(() => (k.pending = undefined))));
    if ("failed" in got || got.slot >= min) return got;
    if (tries === SCAN_TRIES) return { failed: behindReply(got.slot) };
  }
}

// posts `body` to helius and reads the whole answer. a timeout or a dropped connection is a 504, not a 500 with a
// logged stack. sends and confirmations get nearly all of nginx's 300 s, cut them short and a payment that lands goes
// unreported
async function forward(body: string, timeoutMs = 30_000): Promise<Upstream> {
  const url = env().rpcUrl;
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, type: res.headers.get("content-type") ?? "application/json", bytes: await res.arrayBuffer() };
  } catch {
    throw new ApiError(504, "The RPC didn't answer in time.");
  }
}

const reply = (u: Upstream) => new Response(u.bytes, { status: u.status, headers: { "content-type": u.type } });

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, "Invalid request body.");
  }
}

export async function POST(req: Request) {
  return handle(async () => {
    const local = clientIp(req) === "local";
    // same-site JSON only, or a page on another site could make its visitors' browsers call this (a text/plain POST
    // needs no preflight)
    if (req.headers.get("sec-fetch-site") === "cross-site") throw new ApiError(403, "Not allowed from another site.");
    if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) throw new ApiError(415, "Send JSON.");
    if (Number(req.headers.get("content-length")) > MAX_BODY) throw new ApiError(413, "Request too large.");
    const text = await req.text();
    if (text.length > MAX_BODY) throw new ApiError(413, "Request too large.");
    const parsed = parse(text);
    if (typeof parsed !== "object" || parsed === null) throw new ApiError(400, "Invalid request body.");
    const calls: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
    if (Array.isArray(parsed) && (calls.length === 0 || calls.length > MAX_CALLS)) throw new ApiError(400, "Too many calls in one request.");
    let send = false;
    for (const call of calls) {
      // only the 4 JSON-RPC members. an extra or repeated "method" could slip a blocked call past this (JSON.parse
      // keeps the last one, another parser may keep the first, or match "Method")
      if (!isObject(call) || !onlyKeys(call, ["jsonrpc", "id", "method", "params"]) || typeof call.method !== "string" || !call.method) {
        throw new ApiError(400, "Method not allowed.");
      }
      // the registry scan only on its own (then it's served from the shared copy), inside a batch its a scan like any
      const allowedScan = call.method === "getProgramAccounts" && !Array.isArray(parsed) && isRegistryScan(call);
      if (BLOCKED.has(call.method) && !allowedScan) throw new ApiError(400, "Method not allowed.");
      if (isSend(call)) send = true;
    }
    // forwarded exactly as checked, re-serialized so no repeated keys survive. solana rpc numbers stay below 2^53
    const body = JSON.stringify(parsed);
    const one = Array.isArray(parsed) ? null : (parsed as Call);
    if (one && one.method === "getProgramAccounts") {
      const { commitment = "", minContextSlot = 0 } = scanConfig(one);
      const got = await registryAt(commitment, minContextSlot, local);
      if ("failed" in got) return reply(got.failed);
      return new Response(`{"jsonrpc":"2.0","id":${JSON.stringify(one.id ?? null)},"result":${got.result}}`, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return reply(await forward(body, send ? 280_000 : 30_000));
  });
}
