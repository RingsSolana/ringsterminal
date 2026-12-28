// Fee redirects: coins whose rewards share goes to someone else (shared types in lib/curve/redirect.ts).
// The coin's creator key is a claim key of ours, derived from RINGS_CURVE_REDIRECT_KEY (a file with 32 bytes of hex)
// plus the mint and the payee, so a key is good for exactly one pairing and the chain tells us which one a coin picked.
// We claim the share into our own ring and pass it straight on: wallets get paid once a round when enough has piled
// up, github/x accounts once the owner signs in on /claim and names a wallet. Each claim lands in a note named after
// it, and only that claim's payout spends it. A pair coin's share is in its pair coin (USDC) and goes out in it.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SOL_MINT } from "@heliuslabs/spr";
import { isAddress, isOffCurveAddress, type Address } from "@solana/kit";
import * as pairs from "@/lib/curve/pairs.mjs";
import type { Pair } from "@/lib/curve/pairs.mjs";
import * as ring from "@/lib/curve/ring.mjs";
import { ADDRESS, SOCIAL_NAME, handleOf, isRedirectKind, ownerOf, type Redirect, type RedirectPaid } from "@/lib/curve/redirect";
import { curveCreatorKeys, curveInPair, curveLogs, curveRecords, curveRelay, curveRewardsOf, curveService, ringClient } from "@/server/curve";
import { tell } from "@/server/curvePurse";
import { accountNamed, keepPicture, knownPicture, refreshHandles } from "@/server/curveSocial";
import { query } from "@/server/db";
import { curveOn, env } from "@/server/env";
import { ApiError, sleep, warnEvery } from "@/server/http";
import { isSanctioned } from "@/server/screening";
import { KEY_SEND_FEE, keySignedField, wireIx, type RelayExtras } from "../lib/curve/relay";

const CLAIM_MIN = 1_000_000n; // smallest claim, has to cover the rent of a brand new wallet
// on the STUCK-th send of one claim we get a message. a claim is never given up, its sends just get further apart
const STUCK = 5;
// pause before the next send once `tries` went out: none below 3, then 1, 2, 4... min, an hour at most
const pauseAfter = (tries: number) => (tries < 3 ? 0 : Math.min(60, 2 ** (tries - 3)) * 60_000);

// a wallet gets paid once this many lamports wait. RINGS_CURVE_REDIRECT_MIN, 0.01 SOL by default, never below CLAIM_MIN
export function payMin() {
  const v = process.env.RINGS_CURVE_REDIRECT_MIN?.trim();
  const n = v && /^\d{1,15}$/.test(v) ? BigInt(v) : 10_000_000n;
  return n > CLAIM_MIN ? n : CLAIM_MIN;
}
// length of a wallet payout round. RINGS_CURVE_REDIRECT_EVERY is in minutes (1..60), an hour if unset
function roundMs() {
  const n = Number(process.env.RINGS_CURVE_REDIRECT_EVERY?.trim() || 60);
  return (Number.isInteger(n) && n >= 1 && n <= 60 ? n : 60) * 60_000;
}

export const redirectsOn = () => curveOn() && !!process.env.RINGS_CURVE_REDIRECT_KEY?.trim();
// for the pages: a wallet's minimum, the round in minutes, and an account's minimum claim
export const redirectTerms = () => ({ min: String(payMin()), every: roundMs() / 60_000, claimMin: String(CLAIM_MIN) });
export type PayTerms = ReturnType<typeof redirectTerms>;
// the 404 while redirects are off, the redirect route answers it too
export const redirectsClosed = () => new ApiError(404, "Sending a coin's rewards to someone else isn't open here yet.");

// what a coin's share is in: undefined = SOL, else its pair, null for a pair this server doesn't trade
const pairOfShare = (rw: { pair?: string }) => (rw.pair ? (pairs.pairOn(env().network, rw.pair) ?? null) : undefined);
// a minimum in lamports as a share counts it: SOL, or SOL's worth of the pair coin
const least = async (pair: Pair | null | undefined, lamports: bigint) => (pair ? await curveInPair(pair, lamports) : lamports);
// a fee the relay checks against the pool's price, w/ a 20th more for the price moving till then
const pairFee = async (pair: Pair, lamports: bigint) => ((await curveInPair(pair, lamports)) * 21n) / 20n;

type Wallet = InstanceType<typeof ring.RingWallet>;
// the ring, the bot's started flag, the queue run under way and "run again after it"
const slots = globalThis as {
  __ringsCurveRedirect?: Promise<Wallet>;
  __ringsCurveRedirectBot?: boolean;
  __ringsCurveRedirectRun?: Promise<void>;
  __ringsCurveRedirectAgain?: boolean;
};

// our ring for these claims, every key in it comes from the secret alone
function redirectRing(): Promise<Wallet> {
  if (!redirectsOn()) throw redirectsClosed();
  slots.__ringsCurveRedirect ??= (async () => {
    const hex = readFileSync(resolve(/* turbopackIgnore: true */ process.env.RINGS_CURVE_REDIRECT_KEY!.trim()), "utf8").trim();
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("RINGS_CURVE_REDIRECT_KEY doesn't hold 32 bytes in hex");
    const master = createHmac("sha256", Buffer.from(hex, "hex")).update("rings-curve/redirect/ring").digest();
    const w = await ring.RingWallet.create(await ringClient(), master);
    master.fill(0);
    return w;
  })().catch((e) => {
    slots.__ringsCurveRedirect = undefined;
    throw e;
  });
  return slots.__ringsCurveRedirect;
}

// names the claim key of one coin + payee pairing, and the notes its claims make
const claimId = (mint: string, to: { kind: string; id: string }) => `redirect:${mint}:${to.kind}:${to.id}`;
// claim rows keep the payee as owner = "kind:id"
const ownerTo = (owner: string) => ({ kind: owner.slice(0, owner.indexOf(":")), id: owner.slice(owner.indexOf(":") + 1) });
const keyFor = async (mint: string, to: Pick<Redirect, "kind" | "id">) => (await redirectRing()).signKey(claimId(mint, to)).address;

// ------------------------------------------------------------------ tables ----

const TABLES = [
  `create table if not exists curve_redirects (
    mint text not null,
    key text not null,
    kind text not null check (kind in ('wallet', 'github', 'x')),
    target text not null,
    name text not null default '',
    at timestamptz not null default now(),
    named_at timestamptz not null default now(),
    primary key (mint, key)
  )`,
  "create index if not exists curve_redirects_owner on curve_redirects (kind, target)",
  `create table if not exists curve_redirect_claims (
    id bigserial primary key,
    mint text not null,
    owner text not null,
    wallet text not null,
    state text not null check (state in ('queued', 'claiming', 'claimed', 'paying', 'paid')),
    claim_index integer,
    claimed bigint,
    claim_sig text,
    paid bigint,
    pay_sig text,
    tries integer not null default 0,
    error text,
    at timestamptz not null default now(),
    done_at timestamptz
  )`,
  "alter table curve_redirect_claims add column if not exists claim_until bigint",
  "alter table curve_redirect_claims add column if not exists pay_until bigint",
  "alter table curve_redirect_claims add column if not exists parked boolean not null default false",
  "create unique index if not exists curve_redirect_claims_open on curve_redirect_claims (mint) where state <> 'paid'",
  "create index if not exists curve_redirect_claims_owner on curve_redirect_claims (owner, id desc)",
  `create table if not exists curve_claim_sessions (
    token_hash text primary key,
    kind text not null,
    account_id text not null,
    name text not null,
    display text not null,
    avatar text,
    expires_at timestamptz not null
  )`,
  // pictures of the paid accounts, `mark` changes whenever the picture does
  `create table if not exists curve_redirect_accounts (
    kind text not null,
    id text not null,
    picture bytea,
    type text,
    mark text,
    primary key (kind, id)
  )`,
];
let made: Promise<void> | undefined;
export function redirectTables() {
  made ??= (async () => {
    for (const t of TABLES) await query(t);
  })().catch((e) => {
    made = undefined;
    throw e;
  });
  return made;
}

// ----------------------------------------------------------------- targets ----

// throws a 400 with the reason when `address` can't be paid SOL, and a 503 when the chain can't be read
export async function assertPayable(address: string) {
  if (!ADDRESS.test(address) || !isAddress(address)) throw new ApiError(400, "That isn't a Solana address.");
  if (isOffCurveAddress(address)) throw new ApiError(400, "That address is a program's, not a wallet's.");
  const s = await curveService();
  if (address === s.relayer.address) throw new ApiError(400, "That wallet is one of Rings' own. Use another one.");
  const v = await s.rpc
    .getAccountInfo(address as Address, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 } })
    .send({ abortSignal: AbortSignal.timeout(10_000) })
    .then((r) => r.value, () => undefined);
  if (v === undefined) throw new ApiError(503, "Solana can't be asked right now. Try again in a moment.");
  if (v && (v.owner !== ring.SYSTEM || Number(v.space) > 0)) {
    throw new ApiError(400, "That address is a token's or a program's, not a wallet's.");
  }
}

// checks who a new coin's share goes to. the page shows a handle, but the money follows the account's number
export async function checkTarget(ask: unknown, ip: string | null): Promise<Redirect> {
  const { kind, id, name } = (ask ?? {}) as Partial<Record<keyof Redirect, unknown>>;
  if (!isRedirectKind(kind) || typeof id !== "string") throw new ApiError(400, "Choose the wallet, GitHub account or X account the rewards go to.");
  if (kind === "wallet") {
    await assertPayable(id);
    if (await isSanctioned(id, "curve-redirect")) throw new ApiError(403, "Rings can't pay that wallet.");
    return { kind, id, name: "" };
  }
  const handle = handleOf(kind, String(name ?? "").slice(0, 200));
  const account = handle ? await accountNamed(kind, handle, ip) : null;
  if (account?.id !== id) throw new ApiError(409, `That ${SOCIAL_NAME[kind]} account has changed since you found it. Find it again.`);
  return { kind, id, name: account.name };
}

// the claim key a coin about to be made should name for `ask`, stored with who it pays. nothing is paid unless the
// coin, once made, really names this key
export async function registerRedirect(mint: unknown, ask: unknown) {
  if (!redirectsOn()) throw redirectsClosed();
  if (typeof mint !== "string" || !ADDRESS.test(mint) || !isAddress(mint)) throw new ApiError(400, "Bad mint.");
  if ((await curveCreatorKeys()).has(mint)) throw new ApiError(409, "That coin is made already.");
  const to = await checkTarget(ask, null);
  const key = await keyFor(mint, to);
  await redirectTables();
  await query("insert into curve_redirects (mint, key, kind, target, name) values ($1, $2, $3, $4, $5) on conflict (mint, key) do update set name = excluded.name", [mint, key, to.kind, to.id, to.name]);
  if (fresh.size < 500) fresh.set(mint, Date.now());
  return { key, to };
}

// ------------------------------------------------------------------- reads ----

// mark: version of the account's picture. asked: a picture was looked for at least once
type Live = Redirect & { mint: string; key: string; mark: string | null; asked: boolean };
// redirected coins by mint, ie the ones whose creator key on chain is one of our pairing keys
async function liveRedirects(): Promise<Map<string, Live>> {
  const keys = await curveCreatorKeys();
  if (!keys.size) return new Map();
  await redirectTables();
  const rows = await query<Live>(
    `select r.mint, r.key, r.kind, r.target as id, r.name, a.mark, a.id is not null as asked from curve_redirects r left join curve_redirect_accounts a on a.kind = r.kind and a.id = r.target
     where (r.mint, r.key) in (select * from unnest($1::text[], $2::text[]))`,
    [[...keys.keys()], [...keys.values()]],
  );
  return new Map(rows.map((r) => [r.mint, r]));
}

const seen = { at: 0, map: new Map<string, RedirectPaid>(), reading: undefined as Promise<Map<string, RedirectPaid>> | undefined };
// coins about to be made -> when their key was handed out. untill they show up (10 min at most) we read every 3 s
const fresh = new Map<string, number>();
function readEvery() {
  for (const [mint, at] of fresh) if (seen.map.has(mint) || Date.now() - at > 600_000) fresh.delete(mint);
  return fresh.size ? 3_000 : 20_000;
}
const pictureAt = (r: Live) => (r.mark ? `/api/curve/account/${r.kind}/${r.id}?v=${r.mark}` : null);
// who each redirected coin pays and how much went out so far, by mint. re-read after 20 s (3 s while a fresh coin is
// due), empty while off. not a pure read: it stores the account pictures the create form found
export async function curveRedirects(): Promise<Map<string, RedirectPaid>> {
  if (!redirectsOn()) return new Map();
  if (Date.now() - seen.at < readEvery()) return seen.map;
  seen.reading ??= (async () => {
    const live = await liveRedirects();
    // a coin that was just made: the create form's lookup still has the account picture in memory
    for (const r of live.values()) {
      if (r.kind === "wallet" || r.asked) continue;
      const avatar = knownPicture(r.kind, r.id, r.name);
      if (avatar) r.mark = await keepPicture(r.kind, r.id, avatar);
    }
    const paid = live.size
      ? await query<{ mint: string; paid: string }>("select mint, coalesce(sum(paid), 0)::text as paid from curve_redirect_claims where state = 'paid' and mint = any($1) group by mint", [[...live.keys()]])
      : [];
    const sums = new Map(paid.map((p) => [p.mint, p.paid]));
    const map = new Map([...live].map(([mint, r]) => [mint, { kind: r.kind, id: r.id, name: r.name, paid: sums.get(mint) ?? "0", avatar: pictureAt(r) }]));
    Object.assign(seen, { at: Date.now(), map });
    return map;
  })().finally(() => (seen.reading = undefined));
  return seen.reading;
}
function dropRedirectCache() {
  seen.at = 0;
}

export type Payout = { at: string; amount: string; wallet: string; sig: string | null; state: "sending" | "sent" };
const payoutOf = (r: Row): Payout => ({
  at: (r.done_at ?? r.at).toISOString(),
  amount: String(r.paid ?? r.claimed ?? "0"),
  wallet: r.wallet,
  sig: r.pay_sig,
  state: r.state === "paid" ? "sent" : "sending",
});

// a coin's payouts, newest first, the ones still on their way included
export async function coinPayouts(mint: string): Promise<Payout[]> {
  if (!redirectsOn()) return [];
  await redirectTables();
  const rows = await query<Row>("select * from curve_redirect_claims where mint = $1 and state <> 'queued' and not parked order by id desc limit 50", [mint]);
  return rows.map(payoutOf);
}

// for the claim page: the coins paying this account, what each holds for it right now and has sent, and its payouts
export async function redirectedTo(kind: Redirect["kind"], id: string) {
  const live = [...(await liveRedirects()).values()].filter((r) => r.kind === kind && r.id === id);
  const owner = ownerOf({ kind, id });
  const [held, rows, open, sums] = await Promise.all([
    live.length ? curveRewardsOf(live.map((r) => r.mint)) : new Map(),
    query<Row>("select * from curve_redirect_claims where owner = $1 and state <> 'queued' and not parked order by id desc limit 100", [owner]),
    query<Row>("select * from curve_redirect_claims where owner = $1 and state <> 'paid'", [owner]),
    query<{ mint: string; paid: string }>("select mint, coalesce(sum(paid), 0)::text as paid from curve_redirect_claims where owner = $1 and state = 'paid' group by mint", [owner]),
  ]);
  const sent = new Map(sums.map((x) => [x.mint, x.paid]));
  const coins = await Promise.all(
    live.map(async (r) => {
      const o = open.find((x) => x.mint === r.mint);
      // a parked payout waits for the next wallet they name
      const back = o?.parked ? BigInt(o.claimed ?? 0) : 0n;
      const rw = held.get(r.mint);
      const pair = rw && pairOfShare(rw);
      return {
        mint: r.mint, held: String((rw?.held ?? 0n) + back), paid: sent.get(r.mint) ?? "0", sending: !!o && !o.parked,
        // a pair coin's amounts are in its pair coin
        pair: pair ? { symbol: pair.symbol, decimals: pair.decimals } : null, min: String(await least(pair, CLAIM_MIN).catch(() => CLAIM_MIN)),
      };
    }),
  );
  return { coins, payments: rows.map((r) => ({ ...payoutOf(r), mint: r.mint })), min: String(CLAIM_MIN) };
}

// queues claims for what this account's coins hold (only `mint`'s if given), paid to `wallet` within a minute
export async function claimRedirected(kind: Redirect["kind"], id: string, wallet: string, mint: string | null) {
  const live = [...(await liveRedirects()).values()].filter((r) => r.kind === kind && r.id === id && (!mint || r.mint === mint));
  const held = live.length ? await curveRewardsOf(live.map((r) => r.mint)) : new Map();
  let claims = 0;
  for (const r of live) {
    const moved = await query<{ id: string }>("update curve_redirect_claims set wallet = $3, parked = false, error = null where mint = $1 and owner = $2 and parked returning id", [r.mint, ownerOf(r), wallet]);
    claims += moved.length;
    const rw = held.get(r.mint);
    const pair = rw && pairOfShare(rw);
    if (moved.length || !rw || pair === null || rw.held < (await least(pair, CLAIM_MIN))) continue;
    const got = await query<{ id: string }>("insert into curve_redirect_claims (mint, owner, wallet, state) values ($1, $2, $3, 'queued') on conflict (mint) where state <> 'paid' do nothing returning id", [
      r.mint,
      ownerOf(r),
      wallet,
    ]);
    claims += got.length;
  }
  if (claims) kickQueue();
  return { claims };
}

// ----------------------------------------------------------------- payouts ----

type Row = {
  id: string;
  mint: string;
  owner: string;
  wallet: string;
  state: "queued" | "claiming" | "claimed" | "paying" | "paid";
  claim_index: number | null;
  claimed: string | null;
  claim_sig: string | null;
  paid: string | null;
  pay_sig: string | null;
  tries: number;
  error: string | null;
  at: Date;
  done_at: Date | null;
  claim_until: string | null;
  pay_until: string | null;
  parked: boolean;
};

const logRedirect = (text: string) => console.error(`curve: redirect payouts: ${text}`);

// wallets get paid once a round, 2/3 of the way in (staker payouts go at 1/20 and 1/3 of it). the claims queue runs
// every minute
export function redirectBot() {
  if (!redirectsOn() || slots.__ringsCurveRedirectBot) return;
  slots.__ringsCurveRedirectBot = true;
  void (async () => {
    let last = -1;
    for (;;) {
      await sleep(60_000);
      const w = roundMs();
      const now = Date.now();
      if (Math.floor(now / w) !== last && now % w >= (2 * w) / 3) {
        last = Math.floor(now / w);
        await queueWallets().catch((e) => logRedirect((e as Error).message));
        await liveRedirects().then((live) => refreshHandles([...live.values()], logRedirect)).catch((e) => logRedirect((e as Error).message));
        await prune().catch((e) => logRedirect((e as Error).message));
      }
      await runQueue().catch((e) => logRedirect((e as Error).message));
    }
  })();
}

// drops pairings 2+ days old whose coin doesn't name their key on chain: never made, or made with another one
async function prune() {
  const old = await query<{ mint: string; key: string }>("select mint, key from curve_redirects where at < now() - interval '2 days' limit 500");
  if (!old.length) return;
  const rewards = await curveRewardsOf([...new Set(old.map((r) => r.mint))]);
  const gone = old.filter((r) => rewards.get(r.mint)?.kind !== ring.CREATOR || rewards.get(r.mint)?.key !== r.key);
  if (!gone.length) return;
  await query("delete from curve_redirects where (mint, key) in (select * from unnest($1::text[], $2::text[]))", [gone.map((r) => r.mint), gone.map((r) => r.key)]);
  await query("delete from curve_redirect_accounts a where not exists (select 1 from curve_redirects r where r.kind = a.kind and r.target = a.id)");
}

async function queueWallets() {
  const live = [...(await liveRedirects()).values()].filter((r) => r.kind === "wallet");
  if (!live.length) return;
  const held = await curveRewardsOf(live.map((r) => r.mint));
  for (const r of live) {
    const rw = held.get(r.mint);
    const pair = rw && pairOfShare(rw);
    if (!rw || pair === null || rw.held < (await least(pair, payMin()))) continue;
    // sanctioned wallet: the share just stays on the coin
    if (await isSanctioned(r.id, "curve-redirect-pay")) continue;
    await query("insert into curve_redirect_claims (mint, owner, wallet, state) values ($1, $2, $3, 'queued') on conflict (mint) where state <> 'paid' do nothing", [r.mint, ownerOf(r), r.id]);
  }
}

// runs the queue now, or right after the run that's under way
function kickQueue() {
  if (slots.__ringsCurveRedirectRun) slots.__ringsCurveRedirectAgain = true;
  else void runQueue().catch((e) => logRedirect((e as Error).message));
}

// every open claim, oldest first and one at a time, after a scan of our ring's whole history
function runQueue(): Promise<void> {
  slots.__ringsCurveRedirectRun ??= (async () => {
    do {
      slots.__ringsCurveRedirectAgain = false;
      await redirectTables();
      const rows = await query<Row>("select * from curve_redirect_claims where state <> 'paid' and not parked order by id");
      if (!rows.length) return;
      const [w, live] = await Promise.all([redirectRing(), liveRedirects()]);
      const creators = new Map([...live.values()].map((r) => [r.mint, { mint: r.mint as Address, key: r.key as Address, id: claimId(r.mint, r) }]));
      // a claim that's under way gets finished even if its coin doesn't pay anyone anymore
      for (const row of rows) {
        if (row.state === "queued" || creators.has(row.mint)) continue;
        const id = claimId(row.mint, ownerTo(row.owner));
        creators.set(row.mint, { mint: row.mint as Address, key: w.signKey(id).address, id });
      }
      await w.scan(await curveRecords(), { creators: [...creators.values()] });
      for (const row of rows) {
        await advancePayout(w, live, row).catch(async (e) => {
          const text = (e as Error).message.slice(0, 300);
          await query("update curve_redirect_claims set error = $2 where id = $1", [row.id, text]);
          warnEvery(`curve-redirect:${row.id}`, 3_600_000, `curve: redirect payout ${row.id} (${row.mint}): ${text}`);
        });
      }
      dropRedirectCache();
    } while (slots.__ringsCurveRedirectAgain);
  })().finally(() => (slots.__ringsCurveRedirectRun = undefined));
  return slots.__ringsCurveRedirectRun;
}

// sends `ix`, signed by the claim key of `seed`, through the relay like a page would. `before` gets each attempt's
// last valid block height before it goes out. one retry on an expired blockhash
async function sendSigned(ix: ring.Ix, seed: Uint8Array, before: (until: bigint) => Promise<unknown>) {
  const s = await curveService();
  for (let tries = 0; ; tries++) {
    const { value: lifetime } = await s.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    await before(lifetime.lastValidBlockHeight);
    const signed = keySignedField(ix, s.relayer.address, lifetime, seed);
    try {
      return await curveRelay({ ix: wireIx(ix), signed });
    } catch (e) {
      if (tries > 0 || !(e instanceof ApiError) || e.extra.code !== "Blockhash") throw e;
    }
  }
}

const noteOf = (w: Wallet, cr: ring.RingCreator, index: number) => w.utxos.find((u) => u.id === `claim:${cr.key}:${index}`);

// can a send valid up to block height `until` still land? yes while the finalized height hasn't passed it. without
// a height: the first 3 minutes
async function mayLand(until: string | null, sentAt: Date) {
  if (until === null) return Date.now() - sentAt.getTime() < 180_000;
  const s = await curveService();
  return BigInt(await s.rpc.getBlockHeight({ commitment: "finalized" }).send()) <= BigInt(until);
}
const tooSoon = (tries: number, sentAt: Date) => Date.now() - sentAt.getTime() < pauseAfter(tries);
function alertIfStuck(row: Row, tries: number) {
  if (tries === STUCK) void tell(`Rings Curve: a fee redirect payout of coin ${row.mint} has been sent ${tries} times without going through (${row.error ?? "no answer"}). It goes on trying, an hour apart at most.`).catch(() => {});
}

// Moves one claim along: queued -> claiming -> claimed -> paying -> paid. The coin's share gets claimed into our ring,
// then that note goes out whole to the wallet, less the relay fees. The row says what's under way *before* each send,
// so after a restart the chain decides: a claim landed if the coin's claim count is past it, a payout if its note is
// spent.
async function advancePayout(w: Wallet, live: Map<string, Live>, row: Row) {
  const r = live.get(row.mint);
  const cr = w.creators.get(row.mint);
  if (row.state === "queued" && (!r || !cr || ownerOf(r) !== row.owner)) {
    await query("delete from curve_redirect_claims where id = $1 and state = 'queued'", [row.id]);
    return;
  }
  if (!cr) throw new Error("its claim key isn't known");
  const s = await curveService();

  if (row.state === "claiming") {
    const index = row.claim_index!;
    const got = cr.claims.get(index);
    const note = noteOf(w, cr, index);
    if (got && note) {
      await query("update curve_redirect_claims set state = 'claimed', claimed = $2, claim_sig = $3 where id = $1 and state = 'claiming'", [row.id, String(got.amount), got.sig]);
      Object.assign(row, { state: "claimed", claimed: String(got.amount), claim_sig: got.sig });
    } else {
      // mayLand before the count, so a claim landing in between still gets counted
      if (await mayLand(row.claim_until, row.at)) return;
      // landed, but our history doesnt have it yet: next time
      if (((await curveRewardsOf([row.mint])).get(row.mint)?.claims ?? 0) > index) return;
      // blockhash ran out, it never landed
      await query("update curve_redirect_claims set state = 'queued' where id = $1 and state = 'claiming'", [row.id]);
      return;
    }
  }

  if (row.state === "queued") {
    const rw = (await curveRewardsOf([row.mint])).get(row.mint);
    const pair = rw && pairOfShare(rw);
    if (pair === null) throw new Error("its pair isn't traded here");
    const min = await least(pair, row.owner.startsWith("wallet:") ? payMin() : CLAIM_MIN);
    if (!rw || rw.held < min) {
      await query("delete from curve_redirect_claims where id = $1 and state = 'queued'", [row.id]);
      return;
    }
    if (tooSoon(row.tries, row.at)) return;
    const index = rw.claims;
    // a pair coin's claim pays its fee in the pair coin
    const relayFee = pair ? await pairFee(pair, KEY_SEND_FEE) : KEY_SEND_FEE;
    const took = await query<{ tries: number }>(
      "update curve_redirect_claims set state = 'claiming', claim_index = $2, claimed = $3, claim_until = null, tries = tries + 1, at = now() where id = $1 and state = 'queued' returning tries",
      [row.id, index, String(rw.held - relayFee)],
    );
    if (!took.length) return;
    alertIfStuck(row, took[0]!.tries);
    const c = await ring.curveAccounts(row.mint as Address, pair?.mint);
    const relayerPair = pair && (await ring.tokenAccount(s.relayer.address, pair.mint));
    const ix = w.claimIx(c, cr, { relayer: s.relayer.address, relayFee, index, ...(relayerPair ? { relayerPair } : {}) });
    const l = await sendSigned(ix, w.seedOf(cr), (until) => query("update curve_redirect_claims set claim_until = $2 where id = $1", [row.id, String(until)]));
    const logs = l.logs ?? (await curveLogs(l.sig));
    const ev = logs ? ring.claimEvent(logs) : undefined;
    // logs unread, the history settles it next time
    if (!ev) return;
    w.claimed(cr, ev, l.sig, index, pair?.mint);
    await query("update curve_redirect_claims set state = 'claimed', claimed = $2, claim_sig = $3 where id = $1 and state = 'claiming'", [row.id, String(ev.amount), l.sig]);
    Object.assign(row, { state: "claimed", claim_index: index, claimed: String(ev.amount), claim_sig: l.sig });
  }

  if (row.state === "claimed" || row.state === "paying") {
    const note = noteOf(w, cr, row.claim_index!);
    if (!note) {
      if (row.state === "claimed") throw new Error("its claim's note isn't in the ring yet");
      return;
    }
    // a pair coin's note goes out in it, the fee too, plus the rent of the wallet's acct of it if it has none
    const pair = note.asset === SOL_MINT ? undefined : pairs.pairOn(env().network, note.asset);
    if (pair === undefined && note.asset !== SOL_MINT) throw new Error("its pair isn't traded here");
    const toTokens = pair && (await ring.tokenAccount(row.wallet as Address, pair.mint));
    const opens = toTokens && !(await s.rpc.getAccountInfo(toTokens, { encoding: "base64", commitment: "confirmed" }).send()).value;
    const cost = await ring.relayCost(s.client);
    const relayFee = pair ? await pairFee(pair, cost + (opens ? BigInt(await s.rpc.getMinimumBalanceForRentExemption(165n).send()) : 0n)) : cost;
    if (note.spent) {
      // sent and the answer got lost. only a payout spends a claim's note
      await query("update curve_redirect_claims set state = 'paid', paid = coalesce(paid, $2), done_at = now() where id = $1 and state in ('claimed', 'paying')", [row.id, String(note.amount - relayFee)]);
      return;
    }
    if (row.state === "paying") {
      // not landed: it still may, or it never will and goes again after the backoff
      if (await mayLand(row.pay_until, row.done_at ?? row.at)) return;
      if (tooSoon(row.tries, row.done_at ?? row.at)) return;
    }
    if (await isSanctioned(row.wallet, "curve-redirect-pay")) {
      // parked untill the account names another wallet (claimRedirected). a wallet payee's share stays parked
      await query("update curve_redirect_claims set parked = true, error = 'its wallet is on the sanctions list' where id = $1", [row.id]);
      return;
    }
    if (note.amount <= relayFee) throw new Error("its claim is too small to send");
    const vault = await ring.exitVault(row.wallet as Address);
    const pay = pair
      ? await w.withdrawal({ asset: pair.mint, amount: note.amount, to: await ring.tokenAccount(vault, pair.mint), payer: s.relayer.address, mint: pair.mint, spends: [note] })
      : await w.withdrawal({ asset: SOL_MINT, amount: note.amount, to: vault, payer: s.relayer.address, spends: [note] });
    const ix = pair
      ? await ring.exitPairIx(row.wallet as Address, pay, { relayer: s.relayer.address, relayFee, mint: pair.mint })
      : await ring.exitIx(row.wallet as Address, pay, { relayer: s.relayer.address, relayFee });
    const took = await query<{ tries: number }>(
      "update curve_redirect_claims set state = 'paying', paid = $3, pay_sig = null, pay_until = null, tries = tries + 1, done_at = now() where id = $1 and state = $2 returning tries",
      [row.id, row.state, String(note.amount - relayFee)],
    );
    if (!took.length) return;
    alertIfStuck(row, took[0]!.tries);
    let l: Awaited<ReturnType<typeof curveRelay>>;
    try {
      l = await curveRelay({ ix: wireIx(ix) });
    } catch (e) {
      // sent but not confirmed within a minute, it can still land until `until`
      const x: RelayExtras = e instanceof ApiError ? e.extra : {};
      if (typeof x.sig === "string" && typeof x.until === "number") await query("update curve_redirect_claims set pay_sig = $2, pay_until = $3 where id = $1", [row.id, x.sig, String(x.until)]);
      throw e;
    }
    w.exited({ pay });
    await query("update curve_redirect_claims set state = 'paid', pay_sig = $2, pay_until = $3, error = null, done_at = now() where id = $1 and state = 'paying'", [row.id, l.sig, String(l.until)]);
  }
}
