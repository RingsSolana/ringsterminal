// Helpers shared by the routes and server modules: errors as JSON, rate limits, capped reads, the client's ip, waits.
import { createHash } from "node:crypto";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra: Record<string, unknown> = {},
    public headers: Record<string, string> = {}, // extra response headers, eg retry-after on a 429
  ) {
    super(message);
  }
}

// bigints go out as strings
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.message, ...e.extra }, e.status, e.headers);
    console.error(e);
    return json({ error: "Something went wrong. Try again." }, 500);
  }
}

// Rate limits: one fixed-window counter per key, all in one map per process (on globalThis, next can load this module
// more than once). Expired windows get swept every 10 s and the map is capped at MAX_KEYS, oldest window dropped
// first, so a stream of made-up keys can't grow the process forever.
type Hit = { count: number; resetAt: number };
type Limiter = { hits: Map<string, Hit>; sweptAt: number };
const MAX_KEYS = 50_000;
const SWEEP_MS = 10_000;
const limiter: Limiter = ((globalThis as { __ringsLimiter?: Limiter }).__ringsLimiter ??= { hits: new Map(), sweptAt: 0 });

// counts `weight` hits on `key`, 429 once more than `max` land in one `windowMs` window. the window starts at the
// key's first hit
export function rateLimit(key: string, max: number, windowMs: number, weight = 1) {
  const now = Date.now();
  const { hits } = limiter;
  if (now - limiter.sweptAt >= SWEEP_MS) {
    limiter.sweptAt = now;
    for (const [k, h] of hits) if (h.resetAt <= now) hits.delete(k);
  }
  let h = hits.get(key);
  if (!h || h.resetAt <= now) {
    if (h) hits.delete(key);
    while (hits.size >= MAX_KEYS) {
      const oldest = hits.keys().next();
      if (oldest.done) break;
      hits.delete(oldest.value);
    }
    h = { count: 0, resetAt: now + windowMs };
    hits.set(key, h);
  }
  h.count += weight;
  if (h.count > max) {
    throw new ApiError(429, "Too many requests. Wait a moment.", {}, { "retry-after": String(Math.max(1, Math.ceil((h.resetAt - now) / 1000))) });
  }
}

// hits `key` has in its current window (0 if none), without counting one
export function rateUsed(key: string): number {
  const h = limiter.hits.get(key);
  return h && h.resetAt > Date.now() ? h.count : 0;
}

// reads a response body whole, `max` bytes at most: past that it stops reading and throws Error("too large")
export async function readCapped(res: Response, max: number): Promise<ArrayBuffer> {
  if (Number(res.headers.get("content-length")) > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error("too large");
  }
  if (!res.body) return new ArrayBuffer(0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error("too large");
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out.buffer;
}

// console.warn at most once per `ms` for the same `key`, so a flood doesn't flood the logs as well
export function warnEvery(key: string, ms: number, message: string) {
  const seen = ((globalThis as { __ringsWarned?: Map<string, number> }).__ringsWarned ??= new Map());
  const now = Date.now();
  if ((seen.get(key) ?? 0) > now - ms) return;
  seen.delete(key);
  seen.set(key, now);
  while (seen.size > 500) seen.delete(seen.keys().next().value as string);
  console.warn(message);
}

// A request without X-Real-IP (so not through nginx) only counts as "local" when it carries this header, so nothing
// else that reaches 127.0.0.1 (another app on the box, an nginx location that forgets X-Real-IP) passes as us. The
// value is a hash of the Helius key: the same in every process that has the key, and it tells nothing about it.
// Without a key it's random per process. nb: nothing in this app sends it, the server talks to Helius directly.
export const SELF_HEADER = "x-rings-self";
export function selfToken(): string {
  const shared = globalThis as { __ringsSelfToken?: string };
  if (shared.__ringsSelfToken) return shared.__ringsSelfToken;
  const seed = process.env.HELIUS_API_KEY;
  return (shared.__ringsSelfToken = seed
    ? createHash("sha256").update(`rings-self:${seed}`).digest("hex")
    : Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join(""));
}
function isSelf(req: Request): boolean {
  const got = req.headers.get(SELF_HEADER) ?? "";
  const want = selfToken();
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

// "2a02:4780:12::/48" for an ipv6 address, null when it isn't a well-formed one
function v6Block(addr: string): string | null {
  const a = addr.toLowerCase().split("%")[0];
  if (!/^[0-9a-f:.]+$/.test(a) || a.split("::").length > 2) return null;
  const words = (part: string) => {
    if (!part) return [];
    const out: string[] = [];
    for (const w of part.split(":")) {
      if (IPV4.test(w)) out.push("0", "0"); // an IPv4 tail counts as two groups
      else if (/^[0-9a-f]{1,4}$/.test(w)) out.push(w);
      else return null;
    }
    return out;
  };
  const [head, tail] = a.includes("::") ? a.split("::") : [a, null];
  const h = words(head);
  const t = tail === null ? [] : words(tail);
  if (!h || !t) return null;
  if (tail === null ? h.length !== 8 : h.length + t.length > 7) return null;
  const full = tail === null ? h : [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t];
  return `${full.slice(0, 3).map((w) => parseInt(w, 16).toString(16)).join(":")}::/48`;
}

// Who a request is from, for rate limits. Only X-Real-IP: our nginx overwrites it with the connecting address on every
// request. X-Forwarded-For is never read, its first entry is whatever the client put there. IPv6 counts per /48 since
// one machine can hold a whole /64 or /48. No X-Real-IP means it didn't come through nginx: "local" with the self header
// or in dev, otherwise "unknown" (one shared, limited bucket).
export function clientIp(req: Request): string {
  const raw = (req.headers.get("x-real-ip") ?? "").trim();
  if (!raw) return isSelf(req) || process.env.NODE_ENV !== "production" ? "local" : "unknown";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(raw)?.[1];
  if (mapped && IPV4.test(mapped)) return mapped;
  if (IPV4.test(raw)) return raw;
  return v6Block(raw) ?? "unknown";
}

export async function body<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new ApiError(400, "Invalid request body.");
  }
}

// JSON object body of at most `max` bytes. the curve routes read theirs w/ this, the sign-in routes w/ body()
export async function curveBody(req: Request, max: number): Promise<Record<string, unknown>> {
  if (Number(req.headers.get("content-length") ?? 0) > max) throw new ApiError(413, "Too large.");
  const text = await req.text();
  if (text.length > max) throw new ApiError(413, "Too large.");
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    // below
  }
  throw new ApiError(400, "Invalid request body.");
}

// a base64 field of 1..max bytes, else 400 "Bad <what>."
export const base64Bytes = (v: unknown, max: number, what: string) => {
  if (typeof v !== "string" || v.length > Math.ceil(max / 3) * 4) throw new ApiError(400, `Bad ${what}.`);
  const b = Buffer.from(v, "base64");
  if (b.length === 0 || b.length > max) throw new ApiError(400, `Bad ${what}.`);
  return b;
};

// the value of cookie `name` as the request sent it, undefined w/o one
export const cookieOf = (req: Request, name: string) =>
  (req.headers.get("cookie") ?? "")
    .split(/;\s*/)
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1);

export const sleep = (ms: number) => new Promise<undefined>((r) => setTimeout(r, ms));
export const timeout = (ms: number) => ({ abortSignal: AbortSignal.timeout(ms) }); // rpc .send() option

type SigStatus = { confirmationStatus?: string | null };
export const settled = <S extends SigStatus>(st: S | null | undefined): st is S =>
  st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized";

// reads `status` till it's confirmed. `wait(asked)` runs before each read, sleeps however the caller wants and returns
// false to give up (-> undefined)
export async function untilConfirmed<S extends SigStatus>(
  status: () => Promise<S | null | undefined>,
  wait: (asked: number) => Promise<boolean>,
) {
  for (let asked = 0; await wait(asked); asked++) {
    const st = await status();
    if (settled(st)) return st;
  }
  return undefined;
}
