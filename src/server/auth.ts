// Wallet sign-in, SIWS style. The signed message also binds the user's public message keys and account key, so the
// server can't swap in keys of its own.
import { ed25519 } from "@noble/curves/ed25519";
import { fromB64, fromBase58, utf8 } from "@/core/codec";
import { parseLoginMessage, parseResumeMessage } from "@/core/keys";
import { ApiError, cookieOf } from "./http";
import { one, query } from "./db";
import { isSanctioned } from "./screening";

const SESSION_COOKIE = "rings_session";
const SESSION_DAYS = 7;

export async function newNonce() {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  await query("insert into nonces (nonce) values ($1)", [nonce]);
  await query("delete from nonces where created_at < now() - interval '10 minutes'");
  return nonce;
}

// before any other work: a real message is ~440 chars, a signature 88 at most
function checkSize(input: { message: unknown; signature: unknown }) {
  const fits = (v: unknown, max: number) => typeof v === "string" && v.length <= max;
  if (!fits(input?.message, 2000) || !fits(input?.signature, 100)) throw new ApiError(400, "That sign-in isn't valid.");
}

// a key or signature that doesnt even decode counts as a mismatch too
function verifies(check: () => boolean) {
  try {
    return check();
  } catch {
    return false;
  }
}

export async function signIn(input: { message: string; signature: string; accountSignature?: string }, host: string) {
  checkSize(input);
  const f = parseLoginMessage(input.message);
  if (f.domain !== host) throw new ApiError(400, "This sign-in message is for another site.");
  const used = await one<{ nonce: string }>("delete from nonces where nonce = $1 and created_at > now() - interval '10 minutes' returning nonce", [f.nonce]);
  if (!used) throw new ApiError(400, "Sign-in expired. Try again.");
  if (!verifies(() => ed25519.verify(fromBase58(input.signature), utf8(input.message), fromBase58(f.wallet)))) {
    throw new ApiError(401, "The wallet signature doesn't match.");
  }
  // the account key has to sign the same message, or anyone could bind someone else's key (or one of Rings' own
  // one-time keys) to their wallet. 32 bytes, proven by its own signature, one wallet per key
  const accountSigned = verifies(() => {
    const key = fromBase58(f.account);
    return key.length === 32 && Boolean(input.accountSignature) && ed25519.verify(fromBase58(String(input.accountSignature)), utf8(input.message), key);
  });
  if (!accountSigned) throw new ApiError(401, "Rings was updated: reload the page and sign in again.");
  const taken = await one<{ wallet: string }>("select wallet from users where account_key = $1 and wallet <> $2 limit 1", [f.account, f.wallet]);
  if (taken) throw new ApiError(409, "These Rings keys belong to another wallet. Reload the page and unlock with this wallet.");
  if (await isSanctioned(f.wallet, "sign-in")) throw new ApiError(403, "This wallet can't use Rings.");
  const existing = await one<{ account_key: string }>("select account_key from users where wallet = $1", [f.wallet]);
  if (existing && existing.account_key !== f.account) {
    // same wallet, other derived keys: its signatures aren't determinstic, so the old keys can't be recovered
    throw new ApiError(409, "Your wallet produced different Rings keys than last time. Funds in your old Rings account are safe but this wallet can't recover its keys deterministically. Contact support.");
  }
  await query(
    `insert into users (wallet, msg_x25519, msg_ed25519, account_key, login_message, login_signature)
     values ($1,$2,$3,$4,$5,$6)
     on conflict (wallet) do update set msg_x25519 = $2, msg_ed25519 = $3, login_message = $5, login_signature = $6, updated_at = now()`,
    [f.wallet, f.x25519, f.ed25519, f.account, input.message, input.signature],
  );
  return newSession(f.wallet);
}

async function newSession(wallet: string) {
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
  await query(`insert into sessions (token, wallet, expires_at) values ($1, $2, now() + interval '${SESSION_DAYS} days')`, [token, wallet]);
  return {
    wallet,
    cookie: `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`,
  };
}

// sign in again without the wallet (resumeMessage in core/keys.ts): a fresh nonce signed by the message-signing key
// the wallet bound at its last real sign-in, so only for wallets that signed in before
export async function resume(input: { message: string; signature: string }, host: string) {
  checkSize(input);
  const f = parseResumeMessage(input.message);
  if (!f || f.domain !== host) throw new ApiError(400, "This sign-in message is for another site.");
  const used = await one<{ nonce: string }>("delete from nonces where nonce = $1 and created_at > now() - interval '10 minutes' returning nonce", [f.nonce]);
  if (!used) throw new ApiError(400, "Sign-in expired. Try again.");
  const user = await one<{ msg_ed25519: string }>("select msg_ed25519 from users where wallet = $1", [f.wallet]);
  if (!user) throw new ApiError(404, "Sign in with your wallet first.");
  if (!verifies(() => ed25519.verify(fromB64(input.signature), utf8(input.message), fromB64(user.msg_ed25519)))) {
    throw new ApiError(401, "These Rings keys don't match this wallet. Unlock with your wallet.");
  }
  if (await isSanctioned(f.wallet, "sign-in")) throw new ApiError(403, "This wallet can't use Rings.");
  return newSession(f.wallet);
}

export async function sessionWallet(req: Request): Promise<string | null> {
  const token = cookieOf(req, SESSION_COOKIE);
  if (!token) return null;
  const row = await one<{ wallet: string }>("select wallet from sessions where token = $1 and expires_at > now()", [token]);
  return row?.wallet ?? null;
}

// nothing calls this yet: no route is gated on the session, only /api/auth/session reads it. so the sanctions check at
// sign-in screens the page's own flow and nothing else
export async function requireWallet(req: Request): Promise<string> {
  const w = await sessionWallet(req);
  if (!w) throw new ApiError(401, "Sign in first.");
  return w;
}

export async function signOut(req: Request) {
  const token = cookieOf(req, SESSION_COOKIE);
  if (token) await query("delete from sessions where token = $1", [token]);
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}
