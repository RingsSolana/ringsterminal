// GitHub + X accounts for fee redirects: looked up by handle when a coin's share goes to one, and signed in on
// curve.<host>/claim to collect it. A sign-in only reads who the user is, then the token gets revoked.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { SOCIAL_KINDS, SOCIAL_NAME, type SocialKind } from "../lib/curve/redirect";
import { siteOrigin } from "../lib/hosts";
import { BoundedMap } from "./bounded";
import { one, query } from "./db";
import { env } from "./env";
import { ApiError, rateLimit, rateUsed, readCapped, warnEvery } from "./http";

export interface Account {
  kind: SocialKind;
  id: string; // the permanent number behind the handle
  name: string;
  display: string;
  avatar: string | null; // data URL, so the browser never asks github or x for it
}

const envVar = (name: string) => (process.env[name] ?? "").trim();
// RINGS_CURVE_* app keys first, the plain RINGS_* ones otherwise
const key = (name: string) => envVar(`RINGS_CURVE_${name}`) || envVar(`RINGS_${name}`);
// local stand-ins for the providers: never on mainnet, never in a production build
const standIns = () => env().network !== "mainnet" && process.env.NODE_ENV !== "production";
const providerUrl = (name: string, real: string) => (standIns() ? envVar(name).replace(/\/$/, "") || real : real);
function appKeys(kind: SocialKind) {
  const a =
    kind === "github"
      ? { id: key("GITHUB_CLIENT_ID"), secret: key("GITHUB_CLIENT_SECRET"), bearer: "", web: providerUrl("RINGS_GITHUB_WEB", "https://github.com"), api: providerUrl("RINGS_GITHUB_API", "https://api.github.com") }
      : { id: key("X_CLIENT_ID"), secret: key("X_CLIENT_SECRET"), bearer: key("X_BEARER"), web: providerUrl("RINGS_X_WEB", "https://x.com"), api: providerUrl("RINGS_X_API", "https://api.x.com") };
  return a.id && a.secret && (kind === "github" || a.bearer) ? a : null;
}
type App = NonNullable<ReturnType<typeof appKeys>>;
// the providers whose app keys are set
export const socialsOn = (): SocialKind[] => SOCIAL_KINDS.filter((k) => appKeys(k) !== null);
function appOf(kind: SocialKind): App {
  const a = appKeys(kind);
  if (!a) throw new ApiError(404, `${SOCIAL_NAME[kind]} accounts aren't open here yet.`);
  return a;
}
const basic = (a: App) => `Basic ${Buffer.from(`${encodeURIComponent(a.id)}:${encodeURIComponent(a.secret)}`).toString("base64")}`;

type Answer = { status: number; body: Record<string, unknown> };
// body is {} when the answer isn't JSON
async function fetchJson(url: string, init: RequestInit = {}): Promise<Answer> {
  const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json", "user-agent": "rings-curve", ...(init.headers as Record<string, string>) } });
  const text = Buffer.from(await readCapped(res, 200_000)).toString("utf8");
  try {
    return { status: res.status, body: (JSON.parse(text) as Record<string, unknown>) ?? {} };
  } catch {
    return { status: res.status, body: {} };
  }
}
const warning = (text: string) => `${new Date().toISOString()} [curve-social] ${text}`;
const busy = (kind: SocialKind) => new ApiError(503, `${SOCIAL_NAME[kind]} can't be asked right now. Try again in a minute.`);

// ---------------------------------------------------------------- accounts ----

// display name minus control, invisible and direction chars
const clean = (v: unknown) => (typeof v === "string" ? v.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim().slice(0, 60) : "");
const PICTURES = new Set(["avatars.githubusercontent.com", "pbs.twimg.com", "abs.twimg.com"]);
async function picture(address: unknown, a: App): Promise<string | null> {
  try {
    const u = new URL(String(address));
    const stand = standIns() && u.origin === new URL(a.api).origin;
    if (!stand && !(u.protocol === "https:" && PICTURES.has(u.hostname))) return null;
    if (u.hostname === "avatars.githubusercontent.com") u.searchParams.set("s", "96");
    u.pathname = u.pathname.replace(/_normal(\.\w+)$/, "_bigger$1");
    const res = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(5_000) });
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim();
    if (!res.ok || !/^image\/(png|jpeg|gif|webp)$/.test(type)) return null;
    return `data:${type};base64,${Buffer.from(await readCapped(res, 60_000)).toString("base64")}`;
  } catch {
    return null;
  }
}
type User = Record<string, unknown> | undefined;
async function account(kind: SocialKind, a: App, u: User): Promise<Account | null> {
  const id = String(u?.id ?? "");
  const name = String((kind === "github" ? u?.login : u?.username) ?? "");
  if (!/^\d{1,20}$/.test(id) || !name) return null;
  return { kind, id, name, display: clean(u!.name) || name, avatar: await picture(kind === "github" ? u!.avatar_url : u!.profile_image_url, a) };
}

const GITHUB = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
const HOUR = 3_600_000;
// X bills every account read, hence hourly ceilings. the form's visitors (by ip) share one, its last fifth kept for
// those with 3 reads or fewer. ip null (coins being made, the handle refresh) has a bucket of its own
function countXRead(ip: string | null) {
  // whichever limit it hits, the visitor gets this one 429
  const full = () => {
    if (rateUsed("curve-social-x") >= 32) warnEvery("curve-social-x", HOUR / 6, warning("x lookups are near or at their hourly ceiling"));
    return new ApiError(429, "Too many X accounts were looked up. Try again in an hour.");
  };
  const count = (key: string, max: number) => {
    try {
      rateLimit(key, max, HOUR);
    } catch {
      throw full();
    }
  };
  if (ip === null) return count("curve-social-x-own", 40);
  count(`curve-social-x:${ip}`, 10);
  if (rateUsed("curve-social-x") >= 32 && rateUsed(`curve-social-x:${ip}`) > 3) throw full();
  count("curve-social-x", 40);
}
// the user object at `path`, asked as the app itself. null when there's no such user
async function userAt(kind: SocialKind, a: App, path: string, ip: string | null): Promise<User | null> {
  if (kind === "x") countXRead(ip);
  const r = await fetchJson(`${a.api}${path}`, { headers: kind === "github" ? { ...GITHUB, authorization: basic(a) } : { authorization: `Bearer ${a.bearer}` } }).catch(() => null);
  if (r?.status === 404) return null;
  if (!r || r.status !== 200) {
    console.warn(warning(`${kind} lookup answered ${r?.status ?? "nothing"}`));
    throw busy(kind);
  }
  // x answers 200 with `errors` and no `data` for a handle nobody has, or a suspended one
  return kind === "github" ? r.body : ((r.body.data as User) ?? null);
}
// one cache per kind so github's free lookups cant push out the x accounts the form found
const accountCache = { github: new BoundedMap<string, { at: number; account: Account | null }>(500), x: new BoundedMap<string, { at: number; account: Account | null }>(500) };
// whoever holds handle `name` now (or null), looked up for the visitor at `ip`, or for a coin being made when ip is null.
// cached an hour, a miss 10 min
export async function accountNamed(kind: SocialKind, name: string, ip: string | null): Promise<Account | null> {
  const k = `${kind}:${name.toLowerCase()}`;
  const kept = accountCache[kind].get(k);
  if (kept && Date.now() - kept.at < (kept.account ? HOUR : HOUR / 6)) return kept.account;
  const a = appOf(kind);
  const u = await userAt(kind, a, kind === "github" ? `/users/${encodeURIComponent(name)}` : `/2/users/by/username/${encodeURIComponent(name)}?user.fields=profile_image_url`, ip);
  if (kind === "github" && u && u.type !== "User") throw new ApiError(400, `@${name} is ${u.type === "Organization" ? "an organization" : "not a person"} on GitHub: nobody can sign in as it. Use a person's account.`);
  const got = u ? await account(kind, a, u) : null;
  accountCache[kind].set(k, { at: Date.now(), account: got });
  return got;
}

// picture of an account looked up by handle within the hour, if it's still cached
export function knownPicture(kind: SocialKind, id: string, name: string) {
  const account = accountCache[kind].get(`${kind}:${name.toLowerCase()}`)?.account;
  return account?.id === id ? account.avatar : null;
}
// stores the picture of an account a coin pays and returns its new mark. without one to store (none, or it couldn't
// be read) a row that has a picture keeps it, and the answer is null
export async function keepPicture(kind: SocialKind, id: string, avatar: string | null): Promise<string | null> {
  const [, type, data] = /^data:(image\/[a-z]+);base64,(.+)$/.exec(avatar ?? "") ?? [];
  const bytes = data ? Buffer.from(data, "base64") : null;
  const [kept] = await query<{ mark: string | null }>(
    `insert into curve_redirect_accounts (kind, id, picture, type, mark) values ($1, $2, $3, $4, $5)
     on conflict (kind, id) do update set picture = excluded.picture, type = excluded.type, mark = excluded.mark where excluded.picture is not null
     returning mark`,
    [kind, id, bytes, bytes && type, bytes && createHash("sha256").update(bytes).digest("hex").slice(0, 12)],
  );
  return kept?.mark ?? null;
}
export const accountPicture = (kind: SocialKind, id: string) =>
  one<{ picture: Buffer; type: string }>("select picture, type from curve_redirect_accounts where kind = $1 and id = $2 and picture is not null", [kind, id]);

// re-reads the handle and picture of the accounts `coins` pay: weekly, 10 at a time, and right away for the ones that
// never had a picture looked up
export async function refreshHandles(coins: { mint: string; key: string }[], log: (l: string) => void) {
  const due = await query<{ kind: SocialKind; target: string }>(
    `select r.kind, r.target from curve_redirects r left join curve_redirect_accounts a on a.kind = r.kind and a.id = r.target
     where r.kind <> 'wallet' and (r.mint, r.key) in (select * from unnest($1::text[], $2::text[]))
     group by r.kind, r.target having min(r.named_at) < now() - interval '7 days' or count(a.id) = 0 limit 10`,
    [coins.map((c) => c.mint), coins.map((c) => c.key)],
  );
  for (const r of due) {
    const a = appKeys(r.kind);
    if (!a) continue;
    const u = await userAt(r.kind, a, r.kind === "github" ? `/user/${r.target}` : `/2/users/${r.target}`, null).catch(() => undefined);
    if (u === undefined) continue;
    const current = await account(r.kind, a, u ?? undefined);
    await query("update curve_redirects set name = coalesce($3, name), named_at = now() where kind = $1 and target = $2", [r.kind, r.target, current?.name ?? null]);
    await keepPicture(r.kind, r.target, current?.avatar ?? null);
    if (!current) log(`${r.kind} account ${r.target} can't be found any more: its coins keep its last handle`);
  }
}

// ---------------------------------------------------------------- sign-in ----

const PATH = "/api/curve/claim";
const STATE = "rings_curve_claim_state";
const SESSION = "rings_curve_claim";
const SESSION_S = 2 * 3600;
const cookie = (name: string, value: string, seconds: number, site: "Lax" | "Strict") =>
  `${name}=${value}; Path=${PATH}; HttpOnly; SameSite=${site}; Max-Age=${seconds}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`;
const cookieOf = (req: Request, name: string) =>
  (req.headers.get("cookie") ?? "")
    .split(/;\s*/)
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1);
const sha = (s: string) => createHash("sha256").update(s).digest();
const random = (bytes: number) => randomBytes(bytes).toString("base64url");
const callback = (kind: SocialKind, origin: string) => `${origin}${PATH}/callback/${kind}`;

// curve.<host>'s origin as this request reached us, and whether the request is on it. sign-ins only happen there
export function claimOrigin(req: Request): { origin: string; here: boolean } {
  const url = new URL(req.url);
  const host = (req.headers.get("host") ?? url.host).toLowerCase();
  const protocol = `${req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "")}:`;
  const origin = siteOrigin({ protocol, host }, "curve");
  return { origin, here: origin === `${protocol}//${host}` };
}

// where the browser goes to sign in, plus the cookie tying the answer to this browser (Lax: the answer comes back
// from the provider's site)
export function startSignIn(kind: SocialKind, origin: string): { url: string; cookie: string } {
  const a = appOf(kind);
  const state = random(24),
    verifier = random(48);
  const q = new URLSearchParams({
    client_id: a.id,
    redirect_uri: callback(kind, origin),
    state,
    code_challenge: sha(verifier).toString("base64url"),
    code_challenge_method: "S256",
    ...(kind === "x" ? { response_type: "code", scope: "users.read tweet.read" } : { allow_signup: "false", prompt: "select_account" }),
  });
  return { url: `${a.web}${kind === "x" ? "/i/oauth2/authorize" : "/login/oauth/authorize"}?${q}`, cookie: cookie(STATE, `${kind}.${state}.${verifier}`, 600, "Lax") };
}
export const endSignIn = () => cookie(STATE, "", 0, "Lax");

// the account behind the provider's answer, or why there is none
export async function finishSignIn(kind: SocialKind, req: Request, origin: string): Promise<Account | "cancelled" | "expired" | "failed"> {
  const a = appOf(kind);
  const q = new URL(req.url).searchParams;
  const [k, state, verifier] = (cookieOf(req, STATE) ?? "").split(".");
  if (k !== kind || !state || !verifier || !timingSafeEqual(sha(state), sha(q.get("state") ?? ""))) return "expired";
  const code = q.get("code") ?? "";
  if (!code) return q.get("error") === "access_denied" ? "cancelled" : "failed";
  const params = { code, redirect_uri: callback(kind, origin), code_verifier: verifier, ...(kind === "x" ? { grant_type: "authorization_code" } : { client_id: a.id, client_secret: a.secret }) };
  const got = await fetchJson(`${kind === "x" ? `${a.api}/2/oauth2/token` : `${a.web}/login/oauth/access_token`}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(kind === "x" ? { authorization: basic(a) } : {}) },
    body: new URLSearchParams(params).toString(),
  }).catch(() => null);
  const token = got?.body.access_token;
  if (typeof token !== "string" || !token) {
    console.warn(warning(`${kind} sign-in got no token (${got?.status ?? "no answer"}, ${String(got?.body.error ?? "")})`));
    return "failed";
  }
  const me = await fetchJson(kind === "x" ? `${a.api}/2/users/me?user.fields=profile_image_url` : `${a.api}/user`, { headers: { ...(kind === "github" ? GITHUB : {}), authorization: `Bearer ${token}` } }).catch(
    () => null,
  );
  // the token was only needed for that one read, revoke it whatever came of it
  void (kind === "x"
    ? fetchJson(`${a.api}/2/oauth2/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: basic(a) }, body: new URLSearchParams({ token, token_type_hint: "access_token" }).toString() })
    : fetchJson(`${a.api}/applications/${encodeURIComponent(a.id)}/token`, { method: "DELETE", headers: { ...GITHUB, "content-type": "application/json", authorization: basic(a) }, body: JSON.stringify({ access_token: token }) })
  ).catch(() => undefined);
  if (me?.status !== 200) {
    console.warn(warning(`${kind} sign-in: who it is answered ${me?.status ?? "nothing"}`));
    return "failed";
  }
  return (await account(kind, a, kind === "x" ? (me.body.data as User) : me.body)) ?? "failed";
}

// ---------------------------------------------------------------- session ----

// 2h on the claim page, the db only keeps the token's hash
export async function openSession(a: Account): Promise<string> {
  const token = random(32);
  await query("delete from curve_claim_sessions where expires_at < now()");
  await query(
    "insert into curve_claim_sessions (token_hash, kind, account_id, name, display, avatar, expires_at) values ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))",
    [sha(token).toString("hex"), a.kind, a.id, a.name, a.display, a.avatar, SESSION_S],
  );
  const paid = await query<{ mint: string }>("update curve_redirects set name = $3, named_at = now() where kind = $1 and target = $2 returning mint", [a.kind, a.id, a.name]);
  if (paid.length) await keepPicture(a.kind, a.id, a.avatar).catch(() => undefined);
  return cookie(SESSION, token, SESSION_S, "Strict");
}
export async function sessionAccount(req: Request): Promise<Account | null> {
  const token = cookieOf(req, SESSION);
  if (!token) return null;
  return one<Account>("select kind, account_id as id, name, display, avatar from curve_claim_sessions where token_hash = $1 and expires_at > now()", [sha(token).toString("hex")]);
}
export async function closeSession(req: Request): Promise<string> {
  const token = cookieOf(req, SESSION);
  if (token) await query("delete from curve_claim_sessions where token_hash = $1", [sha(token).toString("hex")]);
  return cookie(SESSION, "", 0, "Strict");
}
