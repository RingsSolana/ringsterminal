// Jupiter's HTTP API for the server: api.jup.ag with JUPITER_API_KEY (x-api-key) when that's set, lite-api.jup.ag
// otherwise. Server only.
import { warnEvery } from "./http";

const KEYED = "https://api.jup.ag";
const KEYLESS = "https://lite-api.jup.ag";
// a key jupiter refuses (401/403) mustn't read as "no route", so calls go keyless for 10 min instead
const REFUSED_PAUSE_MS = 10 * 60_000;
const state = ((globalThis as { __ringsJupiterKey?: { refusedUntil: number } }).__ringsJupiterKey ??= { refusedUntil: 0 });

// fetch(`<jupiter host>${path}`) with the key when there is one, and a timeout (15 s unless given). the body has to be a
// string or nothing, it may get sent twice
export async function jupiterFetch(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const { timeoutMs = 15_000, headers, ...rest } = init;
  const url = path.startsWith("/") ? path : `/${path}`;
  const signal = rest.signal ?? AbortSignal.timeout(timeoutMs);
  const key = process.env.JUPITER_API_KEY;
  const send = (withKey: boolean) => {
    const h = new Headers(headers);
    if (withKey && key) h.set("x-api-key", key);
    return fetch(`${withKey ? KEYED : KEYLESS}${url}`, { ...rest, headers: h, signal });
  };
  if (!key || Date.now() < state.refusedUntil) return send(false);
  const res = await send(true);
  if (res.status !== 401 && res.status !== 403) return res;
  await res.body?.cancel().catch(() => undefined);
  state.refusedUntil = Date.now() + REFUSED_PAUSE_MS;
  warnEvery("jupiter-key", 60_000, `[jupiter] JUPITER_API_KEY refused (${res.status}): calls go to lite-api.jup.ag without it for 10 minutes. Check the key.`);
  return send(false);
}
