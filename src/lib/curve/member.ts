// The member's ring, browser side. Keys come from one wallet signature (remembered like an unlock, see
// lib/unlockStore.ts), notes get rebuilt from the served history and kept in sync accross tabs and devices, and every
// create/trade/exit goes through /api/curve/relay. SOL only comes in as a top-up from the Rings balance (one note of
// it), there's no wallet entry on this site.
import { Buffer } from "buffer";
import { createKeyPairSignerFromPrivateKeyBytes, signature, type Address, type Signature } from "@solana/kit";
import { SOL_MINT } from "@heliuslabs/spr";
import * as ring from "@/lib/curve/ring.mjs";
import * as pairs from "@/lib/curve/pairs.mjs";
import type { Pool } from "@/lib/curve/pairs.mjs";
import type {
  BorrowPiece, BuyPiece, BuyProof, Curve, ExitPiece, Floor, HandedInEvent, HandInPiece, HistoryRecord, Ix, LoanPlan, Note, Opening, Part, Payment, Ready, Reserves, RewardsTo, RingCreator, RingLoan, RingMade, RingStake, Route, SellPiece, SellProof, StakeAccount,
  StakePiece, StakePlan,
} from "@/lib/curve/ring.mjs";
import { b64 } from "@/core/codec";
import { privateTransfer, ringsClient, type Network, type SprClient } from "@/core/chain";
import type { RingsSession, WalletSigner } from "@/core/session";
import { kindByte } from "@/lib/curve/fees";
import { keyHostOf } from "@/lib/hosts";
import { forgetUnlock, recallUnlock, rememberUnlock } from "@/lib/unlockStore";
import { NETWORK } from "@/lib/network";
import { KEY_SEND_FEE, REFILL_AT, SIGNATURE_FEE, keySignedField, wireIx, type RelayExtras, type RelayRecords } from "./relay";

// the program's devnet build runs the curve on 1/100 of the SOL
export const NEW_CURVE: Reserves = NETWORK === "devnet" ? ring.DEVNET_START : ring.START;
const BOOST = NETWORK === "devnet" ? ring.DEVNET_BOOST_SOL : ring.BOOST_SOL;

// Reserves as a buy sent at `now` (unix s) might find them, for its min out. The opening fee is taken from 2s earlier
// since it only falls and `now` is just our guess of the chain clock. A bonded pool also gets the boost that's due
// before the buy lands: after a lot of selling a boost moves the price by more than the usual 1%. A late boost (more
// than 10s of pace) gets no extra room.
export function beforeBuy(coin: Reserves, now = Math.floor(Date.now() / 1000)): Reserves {
  const r = ring.tradingAt(coin, now - 2);
  if (!r.bonded || !r.bonded_at) return r;
  const spent = Number((r.base_sol * BigInt(ring.BOOST_SECONDS)) / BOOST);
  const b = ring.quoteBoost(r, ring.TOTAL_SUPPLY, Math.min(now - Number(r.bonded_at) + 3, spent + 10), BOOST);
  return b ? ring.afterBoost(r, b) : r;
}
// same for a sell, minus the boost (a boost only adds to what a sell gets)
export function beforeSell(coin: Reserves, now = Math.floor(Date.now() / 1000)): Reserves {
  return ring.tradingAt(coin, now - 2);
}
// proofFee: lamports per trade piece for the relayer, on top of the network cost
export type CurveConfig = { curve: Address; relayer: Address; tree: Address; network: Network; proofFee?: string };
// logs null = landed but the relayer's node didn't have them stored yet. `at` is the commitment it was answered at
// (the relay's json key): "processed" for trades, "confirmed" for the rest. until = last block height the blockhash
// is good for
export type Landed = { sig: string; slot: number; logs: string[] | null; at?: "processed" | "confirmed"; until?: number };
export type CoinMeta = {
  name: string;
  symbol: string;
  description?: string;
  website?: string;
  x?: string;
  telegram?: string;
  image?: { type: "png" | "jpeg" | "webp" | "gif"; data: string } | null;
};
// MemberRing.create's optional part
type CreateOptions = {
  onStep?: (step: "saving" | "proving" | "sending") => void; firstBuy?: bigint; rewards?: RewardsTo | null; claimKeyFor?: (mint: Address) => Promise<Address>; extraBps?: number;
  pair?: Address; // the coin's curve runs in this pair mint (pairsOn), trades stay in SOL
};

// error answer from the curve api. data is the json body, wait the retry-after in seconds
export class CurveError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly data: RelayExtras & Record<string, unknown>,
    readonly wait = 0,
  ) {
    super(message);
  }
  get code() {
    return typeof this.data.code === "string" ? this.data.code : "";
  }
  // refused before sending or failed on chain, either way the notes are unspent
  get unspent() {
    return this.status === 400 || (this.status === 409 && this.data.landed === true);
  }
  // Maybe sent, outcome not known yet: a server failure (5xx) or no answer (0). api() itself never throws a 0, send()
  // wraps a failed fetch as one and insist() treats any non-CurveError the same way (historyPart's cut-short answer is
  // a 0 too). A 409 for notes already on their way wasn't sent.
  get unknown() {
    return this.status === 0 || this.status >= 500;
  }
}

// when the proof proxy lets this page prove again, from its last 429
let waitUntil = 0;
const overLimit = (e: unknown) => (e as { details?: { status?: number } } | null)?.details?.status === 429;

// error -> words. the SDK throws bare codes (SOME_CODE), those get a generic line
export function errorText(e: unknown) {
  if (overLimit(e)) {
    const min = Math.ceil((waitUntil - Date.now()) / 60_000);
    return `Too many payments in a short time. Try again in ${min > 1 ? `${min} minutes` : "a minute"}.`;
  }
  const message = (e as Error)?.message ?? String(e);
  return /^[A-Z]+(_[A-Z0-9]+)+$/.test(message) ? "The payment couldn't be proved. Try again in a moment." : message;
}

// lamports a create takes from the ring: the relayer's exact outlay plus the vault rent
export type CreateCost = { total: bigint; metadata: bigint; network: bigint; rent: bigint };
export async function createCost(client: SprClient, paired = false): Promise<CreateCost> {
  const total = (await ring.createCost(client, paired)) + BigInt(await client.solanaRpc.getMinimumBalanceForRentExemption(0n).send());
  const network = SIGNATURE_FEE + (await ring.relayCost(client));
  return { total, metadata: ring.METADATA_FEE, network, rent: total - ring.METADATA_FEE - network };
}

// proof failed = refused, nothing went out
const unproved = (e: unknown) => new CurveError(errorText(e), overLimit(e) ? 429 : 400, {});

async function api<T>(path: string, body?: unknown, ms?: number, cache?: RequestCache): Promise<T> {
  const signal = ms ? AbortSignal.timeout(ms) : undefined;
  const res = await fetch(path, body === undefined ? { signal, cache } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new CurveError(typeof data.error === "string" ? data.error : `Request failed (${res.status})`, res.status, data, Number(res.headers.get("retry-after")) || 0);
  }
  return data as T;
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const HISTORY_LAG = 4_000; // ms until something just confirmed is in the served history

let config: Promise<CurveConfig> | null = null;
export function curveConfig(): Promise<CurveConfig> {
  config ??= api<CurveConfig>("/api/curve/config").catch((e) => {
    config = null;
    throw e;
  });
  return config;
}

let sdk: Promise<SprClient> | null = null;
export function curveSdk(): Promise<SprClient> {
  const watched: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    if (res.status === 429) waitUntil = Date.now() + 1_000 * (Number(res.headers.get("retry-after")) || 60);
    return res;
  };
  sdk ??= ringsClient(location.origin, NETWORK, { fetch: ring.ringFetch(watched) }).catch((e) => {
    sdk = null;
    throw e;
  });
  return sdk;
}

// a proof made ahead lives 5 min and gets remade in its last minute while it's still wanted
const AHEAD_S = 300;
const AHEAD_RENEW_S = 60;
const AHEAD_MARGIN_S = 20; // never sent this close to expiry, the relay and the block need the time

// buttons to keep proved on one coin page: buys in lamports, sells in tokens, likeliest first
export type AheadWant = { mint: Address; buys: bigint[]; sells: bigint[]; reserves: Reserves | null };
// A trade proved ahead. pays[i] is set once that proof started, expiry is unix s on the chain clock (the pool refuses
// it after), prev = the one it renews, still good to send meanwhile.
type Ahead = {
  proofs: (BuyProof | SellProof)[];
  pays: (Promise<Payment> | undefined)[];
  done: boolean[];
  expiry: number;
  prev?: Ahead;
  taken?: boolean;
  failed?: boolean;
};
// keyed by what the pieces spend, which notes it comes from doesnt matter
const planId = (mint: Address, side: "buy" | "sell", plan: readonly Part[]) => `${mint}:${side}:${plan.map((p) => p.amount).join(",")}`;
// just the record: its proofs start in aheadNext's jobs, or in aheadPay at the click
const newAhead = (proofs: (BuyProof | SellProof)[], expiry: number): Ahead => ({ proofs, pays: proofs.map(() => undefined), done: proofs.map(() => false), expiry });

// mintSeed: a new coin's mint key, ms: how long to wait for the answer, extra: payout records that go with the ix
export const relay = (ix: Ix, { mintSeed, ms, extra }: { mintSeed?: Uint8Array; ms?: number; extra?: RelayRecords } = {}) =>
  api<Landed>("/api/curve/relay", { ix: wireIx(ix), ...(mintSeed ? { mintSeed: b64(mintSeed) } : {}), ...extra }, ms);

const CLAIM_FLOOR = 2n * KEY_SEND_FEE; // claiming this much or less isn't worth the send
// CLAIM_FLOOR for a coin, what claim() refuses at or under: a pair coin's is twice the relay fee in the pair coin, at
// its pool's price, so null until that pool is read
export const claimFloor = (pairMint: Address | null | undefined, pool: Pool | null | undefined) =>
  !pairMint ? CLAIM_FLOOR : pool ? 2n * pairs.feeInPair(pool, pairMint, KEY_SEND_FEE) : null;

// Sends an ix signed by a stake or creator key (`seed`). The tx is compiled here exactly like the server does it
// (keySignedTx) and signed, the relayer adds its own signature there. Retried once if the relayer's node doesn't know
// the blockhash yet.
async function relaySigned(client: SprClient, cfg: CurveConfig, ix: Ix, seed: Uint8Array, extra?: RelayRecords): Promise<Landed> {
  for (let tries = 0; ; tries++) {
    const { value: lifetime } = await client.solanaRpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const signed = keySignedField(ix, cfg.relayer, lifetime, seed);
    try {
      return await api<Landed>("/api/curve/relay", { ix: wireIx(ix), signed, ...extra });
    } catch (e) {
      if (tries > 0 || !(e instanceof CurveError) || e.code !== "Blockhash") throw e;
    }
  }
}

// payout records left per stake account, same public list for everyone
export const stakesLeft = () => api<{ left: Record<string, number> }>("/api/curve/stakes").then((r) => r.left);

// devnet faucet, 0.1 SOL a day
export const faucetClaim = (wallet: string) => api<{ sig: string; lamports: string; nextAt: number }>("/api/curve/faucet", { wallet });
export const faucetLeft = () => api<{ left: string; amount: string; nextAt: number | null }>("/api/curve/faucet");

// one part of the served history. a part cut short on the way counts as no answer
async function historyPart<T extends { records: HistoryRecord[] }>(path: string, ms: number, cache?: RequestCache): Promise<T> {
  const part = await api<T>(`/api/curve/history${path}`, undefined, ms, cache);
  if (!Array.isArray(part.records)) throw new CurveError("The curve's history didn't arrive whole. Try again.", 0, {});
  return part;
}

// retries ask(): when told to wait it waits (10 times max), other failures get 2 more tries. a 4xx is final
async function insist<T>(ask: (failed: number) => Promise<T>): Promise<T> {
  for (let failed = 0, waited = 0; ; ) {
    try {
      return await ask(failed);
    } catch (e) {
      const { status, wait } = e instanceof CurveError ? e : { status: 0, wait: 0 };
      if (!wait && status > 0 && status < 500) throw e;
      if (wait ? ++waited > 10 : ++failed > 2) throw e;
      await pause(1_000 * (wait || failed));
    }
  }
}

// The whole curve history as the server serves it, oldest first, same download for everyone: the full blocks (4 at a
// time, cached by the browser), then the newest records. patient = keep going after waits and cut-offs. behind = the
// chain may have more.
export async function servedHistory(patient = false): Promise<{ records: HistoryRecord[]; behind: boolean }> {
  const get: typeof insist = patient ? insist : (ask) => ask(0);
  for (let tries = 0; ; tries++) {
    const head = await get(() => historyPart<{ blocks: string[]; records: HistoryRecord[]; behind?: true }>("", 60_000));
    const blocks: HistoryRecord[][] = [];
    let next = 0;
    const work = async () => {
      while (next < head.blocks.length) {
        const i = next++;
        blocks[i] = (await get((failed) => historyPart(`/${head.blocks[i]}`, 60_000, failed ? "reload" : "force-cache"))).records;
      }
    };
    try {
      await Promise.all([work(), work(), work(), work()]);
      return { records: [...blocks.flat(), ...head.records], behind: !!head.behind };
    } catch (e) {
      next = head.blocks.length;
      // 404: the server rebuilt that block meanwhile and it has a new name, start over
      if (!(e instanceof CurveError) || e.status !== 404 || tries > 1) throw e;
    }
  }
}

// history with nothing missing, so what isn't in it never landed. refused while the server may be missing some
async function wholeHistory() {
  for (let tries = 0; ; tries++) {
    const { records, behind } = await servedHistory();
    if (!behind) return records;
    if (tries > 2) throw new CurveError("The curve's history is behind the chain. Try again in a moment.", 503, {});
    await pause(HISTORY_LAG);
  }
}

// a coin's pair mint, null for a SOL coin. every read of its curve sets it, it never changes
const pairMints = new Map<string, Address | null>();

// curve accounts + reserves read at "processed" (what trades are answered and simulated at), from minSlot on if given,
// and the slot they were read at
export async function readCoin(client: SprClient, mint: Address, minSlot?: number): Promise<{ c: Curve; r: Reserves; slot: number }> {
  let c = await ring.curveAccounts(mint);
  for (let tries = 0; ; tries++) {
    let res;
    try {
      res = await client.solanaRpc.getAccountInfo(c.curve, { encoding: "base64", commitment: "processed", ...(minSlot ? { minContextSlot: BigInt(minSlot) } : {}) }).send();
    } catch (e) {
      // node is behind minSlot, it catches up in a moment
      if (!minSlot || tries >= 20) throw e;
      await pause(150);
      continue;
    }
    if (!res.value) throw new Error("No curve for this coin.");
    const r = ring.readCurve(Buffer.from(res.value.data[0], "base64"));
    pairMints.set(mint, r.pair?.mint ?? null);
    if (r.pair) c = await ring.curveAccounts(mint, r.pair.mint);
    return { c, r, slot: Number(res.context.slot) };
  }
}

// the pool a pair mint's trades swap through, as it is now
export async function readPairPool(client: SprClient, pairMint: Address): Promise<Pool> {
  const pair = pairs.pairOn(NETWORK, pairMint);
  if (!pair) throw new CurveError("This coin's pair isn't traded here.", 400, {});
  return pairs.readPool(client.solanaRpc, pair);
}

// a coin's rewards + token supply in one read so they match
async function readPot(client: SprClient, mint: Address) {
  const c = await ring.curveAccounts(mint);
  const [curve, token] = (await client.solanaRpc.getMultipleAccounts([c.curve, mint], { encoding: "base64", commitment: "processed" }).send()).value;
  if (!curve || !token) throw new Error("No curve for this coin.");
  return { rewards: ring.readCurve(Buffer.from(curve.data[0], "base64")).rewards, supply: Buffer.from(token.data[0], "base64").readBigUInt64LE(36) };
}

export async function readFloor(client: SprClient, mint: Address): Promise<Floor> {
  const { rewards, supply } = await readPot(client, mint);
  if (rewards?.kind !== ring.FLOOR) throw new CurveError("This coin has no floor to hand coins in to.", 400, {});
  return { held: rewards.held, supply };
}

// a loans coin's pot and what's lent out of it, what quoteLoan takes
export async function readLoans(client: SprClient, mint: Address) {
  const { rewards, supply } = await readPot(client, mint);
  if (rewards?.kind !== ring.LOANS) throw new CurveError("This coin has no loans.", 400, {});
  return { held: rewards.held, paid: rewards.paid, supply };
}

// a landed tx's logs from this browser's node, for when the relayer's didn't have them. null after ms
async function landedLogs(client: SprClient, sig: string, ms = 20_000): Promise<string[] | null> {
  for (const end = Date.now() + ms; ; ) {
    const got = await client.solanaRpc
      .getTransaction(signature(sig), { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" })
      .send()
      .catch(() => null);
    if (got?.meta?.logMessages?.length) return [...got.meta.logMessages];
    if (Date.now() > end) return null;
    await pause(500);
  }
}

// what a trade left in its curve, from the logs
function curveLeft(logs: readonly string[]): CurveLeft | undefined {
  const ev = ring.tradeEvent(logs);
  return ev?.baseSol === undefined
    ? undefined
    : { base_sol: ev.baseSol, sol_reserve: ev.solReserve, tokens_for_sale: ev.tokensForSale, pool_tokens: ev.poolTokens, bonded: ev.pool || !!ring.bondedEvent(logs) };
}

function amountsOf(logs: readonly string[]) {
  const t = ring.tradeEvent(logs);
  if (t) return { sol: t.sol, tokens: t.tokens, relayFee: t.relayFee };
  const h = ring.handedInEvent(logs);
  return h && { sol: h.sol, tokens: h.tokens, relayFee: h.fee };
}

// do two logs of the same trade give the member the same amounts
function sameTrade(a: readonly string[], b: readonly string[]) {
  const x = amountsOf(a);
  const y = amountsOf(b);
  return !!x && !!y && x.sol === y.sol && x.tokens === y.tokens && x.relayFee === y.relayFee;
}

// made: the notes it gave the ring, once booked. extra: sent to the relay along with the ix. seed: a key that signs it
// too, a stake's or loan's
type Piece = { ix: Ix; pay: ring.Payment; made?: Note[]; extra?: RelayRecords; seed?: Uint8Array };

// tokens and SOL at the curve itself, ie before its 1%
const atCurve = (ev: { buy: boolean; sol: bigint; fee: bigint; tokens: bigint }) => ({ tokens: ev.tokens.toString(), curveSol: (ev.buy ? ev.sol - ev.fee : ev.sol + ev.fee).toString() });

// how a kind of piece gets booked once it lands
type Booking<P> = {
  // settles it from the logs ([] if logs is false), returns the SOL it paid or got back if it moves any
  landed: (p: P, logs: string[]) => bigint | undefined;
  noteOf: (p: P, sig: string, sol?: bigint) => Omit<Activity, "at">;
  logs?: boolean;
  exit?: boolean; // exits can be sent by anyone who sees them, not just the relayer
};

// a buy's or a sell's note, the same for a SOL coin and a pair coin. traded: what each piece did at the curve, their
// landed() fills it in once the logs are read
function buyNotes(text: string, mint: Address) {
  const traded = new Map<BuyPiece, ReturnType<typeof atCurve>>();
  const noteOf = (p: BuyPiece, sig: string, sol?: bigint): Omit<Activity, "at"> => ({
    kind: "buy", text, amount: (p.spend + p.relayFee).toString(), sig, mint, sol: String(sol ?? p.spend + p.relayFee), ...(sol === undefined ? {} : traded.get(p)),
  });
  return { traded, noteOf };
}
function sellNotes(text: string, mint: Address) {
  const traded = new Map<SellPiece, ReturnType<typeof atCurve>>();
  const noteOf = (p: SellPiece, sig: string, sol?: bigint): Omit<Activity, "at"> => ({
    kind: "sell", text, amount: p.tokens.toString(), sig, mint, ...(sol === undefined ? {} : { sol: sol.toString(), ...traded.get(p) }),
  });
  return { traded, noteOf };
}

let warmedAt = 0; // last time this page checked the prover's enclave

const keySlot = () => `curve:${keyHostOf(location.host)}`;

async function signedKey(signer: WalletSigner) {
  const signature = await signer.signMessage(new TextEncoder().encode(ring.KEY_MESSAGE));
  const master = new Uint8Array(ring.ringMaster(signature));
  signature.fill(0);
  return master;
}
const keyHash = (master: Uint8Array) => b64(ring.ringMaster(master));
// wallet -> key hash of the first signature for a ring with no past, until the second one is compared
const signedOnce = new Map<string, string>();
// a wallet that signed for two different keys could never open its ring again
function assertSameKey(owner: string, first: string, second: Uint8Array) {
  signedOnce.delete(owner);
  if (first === keyHash(second)) return;
  throw new CurveError("This wallet signs the same message differently each time, so it couldn't open your ring again and what's in it would be lost. Use another wallet.", 400, {});
}
const activityKey = (wallet: string) => `rings:curve:activity:${wallet}`;

// what a tab tells the ring's other tabs after a payment: notes spent and made, the trade, or that it got undone
type Told = { owner: string; sig: string; slot: number; spends: Note[]; made: Note[]; trade?: Activity; undone?: true };

// "unknown" = maybe sent and the answer got lost, it ends as landed or refused once the chain says
export type PieceState = "proving" | "sending" | "landed" | "refused" | "unknown";
// amount: on exits, what the piece takes out. step "sol": the exit that sends a stake its SOL first
export type PieceUpdate = { n: number; state: PieceState; sig?: string; error?: CurveError; amount?: bigint; step?: "sol" };
export type CurveLeft = Pick<Reserves, "base_sol" | "sol_reserve" | "tokens_for_sale" | "pool_tokens" | "bonded">;
// landed[].curve: what the piece left in the curve (from its logs). unread: landed but the logs were never read, what
// it bought or got back shows once the history is read. refused: nothing spent, notes = the ones it was planned on.
// unknown: maybe sent and the chain silent on it for minutes, its notes stay held until the record is rebuilt
export type PiecesResult = {
  landed: { n: number; sig: string; slot: number; curve?: CurveLeft; unread?: true }[];
  refused: { n: number; error: CurveError; amount: bigint; notes: Note[] }[];
  unknown: { n: number; error: CurveError; amount: bigint }[];
};
// adds from's pieces to into's lists, each one's n moved to at(n)
function appendAt(into: PiecesResult, from: PiecesResult, at: (n: number) => number) {
  into.landed.push(...from.landed.map((x) => ({ ...x, n: at(x.n) })));
  into.refused.push(...from.refused.map((x) => ({ ...x, n: at(x.n) })));
  into.unknown.push(...from.unknown.map((x) => ({ ...x, n: at(x.n) })));
}
// sol: what a trade cost the ring or brought in, relay fee counted. tokens/curveSol, when the trade's log was read:
// what changed hands at the curve, without the 1%
export type Activity = {
  at: number; kind: "entry" | "topUp" | "exit" | "buy" | "sell" | "handIn" | "create" | "stake" | "unstake" | "claim" | "borrow" | "repay"; text: string; amount: string;
  sig: string | null; mint?: string;
  sol?: string; tokens?: string; curveSol?: string;
};

// one of the ring's trades, amounts like Activity's. time = its block time once the history has it. handIn: handed in
// to the floor, not sold
export type RingTrade = { sig: string; buy: boolean; tokens: bigint; curveSol: bigint; sol: bigint; time?: number; handIn?: true };

export class MemberRing {
  // the ring changed by itself: a trade fixed up once confirmed, or one made in another tab or device
  onChange?: () => void;
  // a trade answered at "processed" didn't land after all
  onUndone?: (what: { kind: Activity["kind"]; mint?: string }) => void;
  // trades noted by this page or another tab, by sig, until the history has them
  private noted = new Map<string, Activity>();
  // how many history txs the record holds + the last one's sig
  private upTo = { count: 0, last: "" };
  private stale = false; // the record misses something until it's rebuilt
  private rebuilding?: ReturnType<ring.RingWallet["scan"]>;
  private reading: Promise<unknown> = Promise.resolve(); // one history read at a time
  private tabs?: BroadcastChannel; // undefined while no page uses this ring (see attach)
  // newest slot a piece of ours landed in, the next trade reads reserves from there on
  private landedSlot = 0;
  // ahead trades by planId, and the buttons wanted (keepAhead)
  private ahead = new Map<string, Ahead>();
  private want: AheadWant | null = null;
  private wantOn = false;
  private aheadBusy = false;
  private aheadTimer: ReturnType<typeof setTimeout> | undefined;
  private aheadPaused = 0;
  // trades in flight: nothing new gets proved ahead or moved in meanwhile, the prover is theirs
  private trading = 0;
  // SOL move-in (joinUp): the run, its payment in flight, and when it may be tried again
  private joining: Promise<unknown> | undefined;
  private moving: Promise<void> | undefined;
  private joinAfter = 0;
  private moveFee = 10_000n; // what each move-in payment costs, warm() reads it
  private lost = new Set<Payment>(); // payments whose answer got lost, until we know if they landed
  // chain clock minus ours in ms, and when that was read (warm)
  private skew = 0;
  private skewAt = 0;

  private constructor(
    readonly owner: string,
    readonly w: ring.RingWallet,
    readonly cfg: CurveConfig,
    readonly client: SprClient,
  ) {}

  // Opens signer's ring with the key this browser remembers, else (unless quiet) a fresh signature. A ring with no past
  // takes a second signature to check this wallet can open it again: asked right away after onAgain(), or by the next
  // call when every signature needs its own tap (taps, ie a phone wallet).
  static async open(signer: WalletSigner, { quiet = false, taps = false, onAgain }: { quiet?: boolean; taps?: boolean; onAgain?: () => void } = {}): Promise<MemberRing | null> {
    const owner = signer.address;
    let master = await recallUnlock(owner, keySlot());
    const kept = !!master;
    let sure = kept;
    if (!master) {
      if (quiet) return null;
      master = await signedKey(signer);
      const first = signedOnce.get(owner);
      if (first) {
        assertSameKey(owner, first, master);
        sure = true;
      } else signedOnce.set(owner, keyHash(master));
    }
    const [client, cfg] = await Promise.all([curveSdk(), curveConfig()]);
    const m = new MemberRing(signer.address, await ring.RingWallet.create(client, master), cfg, client);
    // ask about each new note as its trade lands (public then anyway), not just before it's spent
    m.w.precheck = true;
    m.w.proofFee = BigInt(cfg.proofFee ?? "0");
    m.warm();
    await m.rescan(true);
    if (!sure && m.w.utxos.length + m.w.stakes.size + m.w.creators.size + m.w.made.size === 0) {
      if (taps) throw new CurveError("Your ring is new: tap Open your ring once more and sign again, to check that this wallet can always open it.", 400, { code: "Again" });
      onAgain?.();
      assertSameKey(owner, keyHash(master), await signedKey(signer));
    }
    signedOnce.delete(owner);
    if (!kept) void rememberUnlock(owner, keySlot(), master);
    return m;
  }

  // a trade's first steps, done early: the prover's enclave checked against its signed policy (good for 10 min) and the
  // tree fee read. nothing about this ring is asked
  warm() {
    // chain clock, ahead payments are timed by it. read per ring, again a minute after a failure
    if (Date.now() - this.skewAt >= 540_000) {
      this.skewAt = Date.now();
      void (async () => {
        const rpc = this.client.solanaRpc;
        const t = await rpc.getBlockTime(await rpc.getSlot({ commitment: "confirmed" }).send()).send();
        if (t === null) throw new Error("no block time");
        this.skew = Number(t) * 1000 - Date.now();
      })().catch(() => {
        this.skewAt = Date.now() - 480_000;
      });
    }
    if (Date.now() - warmedAt < 540_000) return;
    warmedAt = Date.now();
    // same here, a failed check goes again a minute later
    void this.client.attestProver().catch(() => {
      warmedAt = Date.now() - 480_000;
    });
    void ring.relayCost(this.client).then((fee) => {
      this.moveFee = fee;
    }, () => {});
  }

  // Keeps the payments for want's buttons proved ahead of a click, one proof at a time in the background while `on`
  // (page visible and in use), so a click sends right away. Each lasts 5 min and is remade in its last minute while
  // still wanted. null keeps none.
  keepAhead(want: AheadWant | null, on = true) {
    if (!want || (this.want && this.want.mint !== want.mint)) this.ahead.clear();
    this.want = want;
    this.wantOn = on && !!want;
    this.aheadRun();
  }

  // takes the proof fee a ProofFee refusal came with. true if it changed, then the ahead trades made with the old one
  // (and the cached config) go
  private updateProofFee(fee: unknown) {
    if (typeof fee !== "string" || !/^\d{1,9}$/.test(fee) || BigInt(fee) === this.w.proofFee) return false;
    this.w.proofFee = BigInt(fee);
    this.ahead.clear();
    config = null;
    return true;
  }

  // unix s on the chain's clock as far as we measured it, trade limits go by this
  chainNow() {
    return Math.floor((Date.now() + this.skew) / 1000);
  }

  // still sendable: not near expiry, and every piece's notes unspent and unchanged
  private aheadHolds(a: Ahead, now = this.chainNow()) {
    return !a.taken && !a.failed && a.expiry - now > AHEAD_MARGIN_S && a.proofs.every((p) => !!this.w.current(p.list));
  }

  private aheadRun() {
    if (this.aheadBusy) return;
    this.aheadBusy = true;
    void this.aheadWork()
      // the prover or its limits said no, pause for a minute
      .catch(() => {
        this.aheadPaused = Date.now() + 60_000;
      })
      .finally(() => {
        this.aheadBusy = false;
        this.aheadLater();
      });
  }

  // Next look: when the first ahead payment is due for renewal, a minute out at most, but never before a pause ends.
  // A trade in flight looks again by itself when it ends.
  private aheadLater() {
    clearTimeout(this.aheadTimer);
    if (!this.want || !this.wantOn || this.trading > 0) return;
    const now = Date.now();
    let at = now + 60_000;
    for (const a of this.ahead.values()) at = Math.min(at, (a.expiry - AHEAD_RENEW_S) * 1000 - this.skew);
    at = Math.max(at, this.aheadPaused);
    this.aheadTimer = setTimeout(() => this.aheadRun(), Math.max(1_000, at - now));
  }

  private async aheadWork() {
    for (;;) {
      const want = this.want;
      // notes about to be moved in would void anything proved from them, joinUp looks again when its done
      if (!want || !this.wantOn || this.trading > 0 || this.joining || Date.now() < this.aheadPaused) return;
      const job = await this.aheadNext(want);
      // want changed while we planned, plan again
      if (this.want !== want) continue;
      if (!job) return;
      await job();
    }
  }

  // Plans `want` against what the ring holds now, sells and buys taking turns: one trade per button, kept, new, or
  // renewed in its last minute (the old one still sendable meanwhile), the rest dropped. Returns the first proof not
  // started yet as a job.
  private async aheadNext(want: AheadWant): Promise<(() => Promise<void>) | undefined> {
    // a pair coin's payments sign their swap's rate, so they can't be made ahead
    if (want.reserves) pairMints.set(want.mint, want.reserves.pair?.mint ?? null);
    if (pairMints.get(want.mint)) return undefined;
    const c = await ring.curveAccounts(want.mint);
    const relayer = this.cfg.relayer;
    const now = this.chainNow();
    const kept = new Map<string, Ahead>();
    const order: Ahead[] = [];
    const plan = async (side: "buy" | "sell", amount: bigint) => {
      let proofs: (BuyProof | SellProof)[];
      try {
        if (side === "buy") {
          if (amount > this.w.balance(SOL_MINT)) return;
          proofs = await this.w.buyProofs({ c, amount, relayer });
          if (proofs.some((p) => (p as BuyProof).spend <= 0n)) return;
        } else {
          const r = want.reserves && beforeSell(want.reserves, now);
          if (!r || amount > this.w.balance(want.mint)) return;
          const sells = await this.w.sellProofs({ c, plan: await this.w.sellPlan(want.mint, amount, r), relayer });
          // a piece that wouldn't cover its relay fee is refused at the click anyway (sellPiece)
          const short = (p: SellProof, i: number) =>
            ring.quoteSell(sells.filter((_, j) => j !== i).reduce((x, o) => ring.afterSell(x, ring.quoteSell(x, o.amount)), r), p.amount).solOut <= p.relayFee;
          if (sells.some(short)) return;
          proofs = sells;
        }
      } catch {
        return;
      }
      const id = planId(want.mint, side, proofs);
      if (kept.has(id)) return;
      let a = this.ahead.get(id);
      if (a?.prev && !this.aheadHolds(a.prev, now)) a.prev = undefined;
      if (!a || !this.aheadHolds(a, now)) a = newAhead(proofs, now + AHEAD_S);
      else if (a.expiry - now < AHEAD_RENEW_S) {
        a.prev = undefined;
        a = { ...newAhead(proofs, now + AHEAD_S), prev: a };
      }
      kept.set(id, a);
      order.push(a);
    };
    // sells first: with a position open, the next click is more likely an exit
    for (let i = 0; i < Math.max(want.buys.length, want.sells.length); i++) {
      if (i < want.sells.length) await plan("sell", want.sells[i]);
      if (i < want.buys.length) await plan("buy", want.buys[i]);
    }
    // dropped, or changed while this was planned
    if (this.want !== want) return undefined;
    this.ahead = kept;
    for (const a of order) {
      const i = a.pays.findIndex((x) => x === undefined);
      if (i < 0 || a.taken || a.failed) continue;
      return async () => {
        // a click came in meanwhile, the prover is its now
        if (this.trading > 0 || a.taken) return;
        const pay = curveSdk().then((sdk) => a.proofs[i].prove(a.expiry, sdk));
        pay.catch(() => {});
        a.pays[i] = pay;
        try {
          await pay;
          a.done[i] = true;
        } catch (e) {
          a.failed = true;
          // notes of a trade still settling: no reason to pause, the next round plans with them fixed
          if (!(e as { settling?: boolean }).settling) throw e;
        }
      };
    }
    return undefined;
  }

  // takes plan's ahead trade for sending if it's still good: a fully proved one first (newest first), else the newest
  // that holds
  private aheadTake(mint: Address, side: "buy" | "sell", plan: readonly Part[]) {
    const id = planId(mint, side, plan);
    const a = this.ahead.get(id);
    if (!a) return undefined;
    const now = this.chainNow();
    const good = [a, a.prev].filter((x): x is Ahead => !!x && this.aheadHolds(x, now));
    const pick = good.find((x) => x.done.every(Boolean)) ?? good[0];
    if (!pick) return undefined;
    pick.taken = true;
    this.ahead.delete(id);
    return pick;
  }

  // payment i of a (started now if it wasn't), spending the record's notes as they are now
  private async aheadPay(a: Ahead, i: number): Promise<Payment> {
    const timed = a.pays[i] !== undefined;
    const pay = await (a.pays[i] ??= a.proofs[i].prove());
    // if it was still proving at the click it can come back too close to expiry to land
    if (timed && a.expiry - this.chainNow() <= AHEAD_MARGIN_S) throw new Error("Too near its end.");
    const spends = this.w.current(pay.spends);
    if (!spends) throw new Error("Its notes changed meanwhile.");
    return { ...pay, spends };
  }

  private inTurn<T>(job: () => Promise<T>): Promise<T> {
    const run = this.reading.then(job);
    // a job hanging on a dead connection holds the others up 90s at most
    this.reading = Promise.race([run, pause(90_000)]).catch(() => {});
    return run;
  }

  // tells the page, and unpauses the ahead proofs in case the old notes had paused them
  private notifyChange() {
    this.aheadPaused = 0;
    this.onChange?.();
  }

  // rebuilds the record from the history. a rebuild already running serves whoever asks meanwhile
  rescan(patient = false) {
    return (this.rebuilding ??= this.rebuild(patient).finally(() => {
      this.rebuilding = undefined;
    }));
  }

  private async rebuild(patient: boolean) {
    // download outside the turns so a long one holds up nothing else
    const history = patient ? (await servedHistory(true)).records : await wholeHistory();
    return this.inTurn(async () => {
      const found = await this.w.scan(history);
      this.upTo = { count: history.length, last: history.at(-1)?.sig ?? "" };
      this.stale = false;
      // history lags the chain a few secs, read again for a trade from just before
      setTimeout(() => void this.catchUp().catch(() => {}), 3_000);
      return found;
    });
  }

  // adds what the history gained since the last read to the record: this ring's trades, made anywhere
  async catchUp() {
    await this.inTurn(async () => {
      while (!this.stale) {
        const { count, last } = this.upTo;
        // start at the last one read, to check it's still the same list
        const { records, next, total } = await historyPart<{ records: HistoryRecord[]; next: number; total: number }>(`?from=${Math.max(0, count - 1)}`, 15_000);
        const fresh = records.slice(count ? 1 : 0);
        const got = count === 0 || records[0]?.sig === last ? await this.w.read(fresh) : undefined;
        if (!got || got.late) {
          this.stale = true;
          return;
        }
        if (fresh.length) this.upTo = { count: count + fresh.length, last: fresh.at(-1)!.sig };
        if (got.news) this.notifyChange();
        if (!fresh.length || next >= total) return;
      }
    });
    if (!this.stale) return;
    await this.rescan();
    this.notifyChange();
  }

  // A page has the ring until it calls the returned fn: the ring hears the other tabs meanwhile, and its background
  // SOL move-ins (joinUp) only run while a page has it.
  attach(): () => void {
    const tabs = new BroadcastChannel("rings:curve");
    tabs.onmessage = (e: MessageEvent<Told>) => void this.hear(e.data);
    this.tabs = tabs;
    this.joinUp();
    return () => {
      tabs.close();
      if (this.tabs === tabs) this.tabs = undefined;
    };
  }

  private tell(sig: string, slot: number, spends: Note[], made: Note[] = [], undone?: true) {
    try {
      this.tabs?.postMessage({ owner: this.owner, sig, slot, spends, made, trade: this.noted.get(sig), undone } satisfies Told);
    } catch {
      // the other tabs read it from the history then
    }
  }

  private async hear(t: Told) {
    if (t.owner !== this.owner) return;
    // wait for a running rebuild first, it would drop this
    while (this.rebuilding) await this.rebuilding.catch(() => {});
    void this.inTurn(async () => {
      const behind = !t.spends.every((u) => this.w.known(u));
      if (t.undone) this.w.unsettle(t.spends, t.made);
      else this.w.settle(t.spends, ...t.made);
      if (t.trade && !t.undone) this.noted.set(t.sig, t.trade);
      else this.noted.delete(t.sig);
      this.landedSlot = Math.max(this.landedSlot, t.slot);
      this.notifyChange();
      if (behind) void this.catchUp().catch(() => {});
    });
  }

  // closes the ring on this device: forgets the key and this browser's activity list
  async forget() {
    await forgetUnlock(this.owner, keySlot());
    localStorage.removeItem(activityKey(this.owner));
  }

  // SOL as it'll be once moved in: those payments' fees are allready off, so the number doesn't change by itself
  sol() {
    return this.held(SOL_MINT) - this.moveFee * BigInt(this.w.moves(this.moveFee));
  }

  // balance plus the change of payments whose answer got lost, that much is there either way
  held(asset: Address) {
    let sum = this.w.balance(asset);
    for (const { spends, rest } of this.lost) if (rest.asset === asset && !this.w.current(spends) && !this.w.known(rest)) sum += rest.amount;
    return sum;
  }

  // throws unless the ring can pay amount of asset right now
  assertCanPay(asset: Address, amount: bigint) {
    if (amount <= this.w.balance(asset)) return;
    throw new CurveError(amount <= this.held(asset) ? "Your last payment is still being checked. Try again in a minute." : "More than your ring holds.", 400, {});
  }

  coins(): { mint: Address; amount: bigint }[] {
    const mints = new Set([...this.w.utxos.filter((u) => !u.spent).map((u) => u.asset), ...[...this.lost].map((p) => p.rest.asset)]);
    mints.delete(SOL_MINT);
    return [...mints].map((mint) => ({ mint, amount: this.held(mint) })).filter((c) => c.amount > 0n).sort((a, b) => (a.amount < b.amount ? 1 : -1));
  }

  // how many pieces amount goes out in, their relay fees and what they add up to. a sell's total is cut unless it's
  // everything the ring holds, and pieces too small for their fee are left out
  async pieces(asset: Address, amount: bigint, reserves?: Reserves): Promise<{ count: number; relayFees: bigint; amount: bigint }> {
    if (amount <= 0n || amount > this.w.balance(asset)) return { count: 0, relayFees: 0n, amount: 0n };
    const pairMint = asset === SOL_MINT ? null : await this.pairOf(asset);
    const curve = () => this.selling(reserves ?? this.coin(asset).then((x) => x.reserves));
    const plan =
      asset === SOL_MINT
        ? await this.w.buyPlan(amount)
        : pairMint
          ? await pairs.pairSellPlan(this.w, asset, amount, curve(), await readPairPool(this.client, pairMint), pairMint)
          : await this.w.sellPlan(asset, amount, curve());
    return { count: plan.length, relayFees: (await this.w.tradeFee()) * BigInt(plan.length), amount: plan.reduce((s, p) => s + p.amount, 0n) };
  }

  activity(): Activity[] {
    try {
      return JSON.parse(localStorage.getItem(activityKey(this.owner)) ?? "[]");
    } catch {
      return [];
    }
  }

  // The ring's trades of mint, oldest first: the history's (whichever browser made them), then the ones noted since,
  // same as the record's notes. One whose logs weren't read has no amounts until the history has it.
  trades(mint: string): RingTrade[] {
    const out = new Map<string, RingTrade>();
    for (const t of this.w.trades) {
      if (t.mint !== mint) continue;
      const sol = BigInt(t.sol), fee = BigInt(t.fee), relayFee = BigInt(t.relayFee);
      // a pair coin's curve runs in the pair coin, the ring paid or got SOL
      const curve = t.pair === undefined ? sol : BigInt(t.pair);
      out.set(t.sig, {
        sig: t.sig, buy: t.buy, tokens: BigInt(t.tokens), curveSol: t.buy ? curve - fee : curve + fee, sol: t.buy ? sol + relayFee : sol - relayFee, time: t.time,
        ...(t.handIn ? { handIn: true as const } : {}),
      });
    }
    for (const a of [...this.noted.values()].sort((x, y) => x.at - y.at)) {
      if (a.mint !== mint || !a.sig || !a.sol || !a.tokens || !a.curveSol || out.has(a.sig)) continue;
      out.set(a.sig, { sig: a.sig, buy: a.kind === "buy", tokens: BigInt(a.tokens), curveSol: BigInt(a.curveSol), sol: BigInt(a.sol), ...(a.kind === "handIn" ? { handIn: true as const } : {}) });
    }
    return [...out.values()];
  }

  private keep(list: Activity[]) {
    try {
      localStorage.setItem(activityKey(this.owner), JSON.stringify(list.slice(0, 200)));
    } catch {
      // storage full or blocked, just not kept
    }
  }

  private note(a: Omit<Activity, "at">) {
    const n = { at: Date.now(), ...a };
    if (a.sig && a.mint) this.noted.set(a.sig, n);
    this.keep([n, ...this.activity()]);
  }

  // replaces sig's entry with a (keeps its time), null drops it
  private renote(sig: string, a: Omit<Activity, "at"> | null) {
    const list = this.activity();
    this.keep(a ? list.map((x) => (x.sig === sig ? { at: x.at, ...a } : x)) : list.filter((x) => x.sig !== sig));
    const was = this.noted.get(sig);
    if (a && was) this.noted.set(sig, { at: was.at, ...a });
    else this.noted.delete(sig);
  }

  // SOL or a pair coin (asset) in from the session's Rings balance: a note of exactly amount + relay fee (split off by
  // a private transfer to itself if there's none), then that note into the ring. On chain it shows that the account
  // paid, not how much. A pair coin pays its relay fee in that coin, its exit goes to the relayer like SOL's. fee: the
  // one a deposit for it was sized by, so a pool that moved since doesn't miss the note
  async topUp(session: RingsSession, amount: bigint, text: string, o: { onStep?: (step: "splitting" | "proving" | "sending") => void; asset?: Address; fee?: bigint } = {}) {
    const { onStep, asset = SOL_MINT } = o;
    // another device may have used the next entry key
    await this.catchUp().catch(() => {});
    const fee = o.fee ?? (await this.topUpFee(asset));
    const need = amount + fee;
    const account = session.account;
    const exact = async (slot?: bigint) => (await ring.mainPoolNotes(this.client, account, asset, slot)).filter((n) => n.utxo.amount === need);
    let notes = await exact();
    if (!notes.length) {
      onStep?.("splitting");
      const seed = session.keys.accountSeed;
      // the pool wants this one signed by the prover, which ring payments aren't
      const sent = await privateTransfer(session.client, { fromSeed: seed, payerSeed: seed, to: account.shieldedAddress(), mint: asset, amount: need, mints: [asset] });
      notes = await exact(sent.slot);
      if (!notes.length) throw new Error("The note for the top-up isn't readable yet. Try again in a moment.");
    }
    onStep?.("proving");
    const relayer = this.cfg.relayer;
    const top = await this.w.topUp({ owner: account, notes: notes.slice(0, 1), relayer, relayFee: fee, asset });
    onStep?.("sending");
    const ix = asset === SOL_MINT ? await ring.exitIx(relayer, top, { relayer }) : await ring.exitPairIx(relayer, top, { relayer, mint: asset });
    const l = await relay(ix).catch(async (e) => {
      const there = await this.landedAnyway(e, () => !!this.w.known(top.utxo), (history) => this.w.madeIn(history, top.utxo));
      if (!there) throw e;
      return there;
    });
    this.w.add(top.utxo);
    this.note({ kind: "topUp", text, amount: amount.toString(), sig: l.sig, ...(asset === SOL_MINT ? {} : { mint: asset }) });
    this.tell(l.sig, l.slot, [], [top.utxo]);
    this.joinUp();
    return l.sig;
  }

  // a top-up's relay fee, in its asset: the network cost, a pair coin's at its pool's price
  async topUpFee(asset: Address = SOL_MINT) {
    const fee = await ring.relayCost(this.client);
    return asset === SOL_MINT ? fee : pairs.feeInPair(await readPairPool(this.client, asset), asset, fee);
  }

  // Sends each piece as soon as its payment is proved and reports each outcome as it comes. A piece that wasn't
  // proved was never sent. Landed ones get booked and noted, and read again once confirmed if answered at "processed".
  // One whose answer got lost is held from other trades till the chain says, then counted as landed or refused. An
  // ahead piece the relay refuses for anything but its price or fee is proved again once (again(), which may decline).
  private async send<P extends Piece>(
    pieces: (Ready<P> & { notes?: Note[]; again?: () => Promise<P> | undefined })[],
    b: Booking<P>,
    onPiece?: (u: PieceUpdate) => void,
  ): Promise<PiecesResult> {
    const out: PiecesResult = { landed: [], refused: [], unknown: [] };
    const attempt = (q: P) =>
      (q.seed ? relaySigned(this.client, this.cfg, q.ix, q.seed, q.extra) : relay(q.ix, { extra: q.extra })).then(
        (l) => ({ l, error: undefined }),
        (e) => ({ l: undefined, error: e instanceof CurveError ? e : new CurveError((e as Error).message, 0, {}) }),
      );
    await Promise.all(
      pieces.map(async ({ amount, notes = [], ready, again }, n) => {
        const refuse = (error: CurveError) => {
          out.refused.push({ n, error, amount, notes });
          onPiece?.({ n, state: "refused", error });
        };
        let p: P;
        try {
          p = await ready;
        } catch (e) {
          return refuse(unproved(e));
        }
        onPiece?.({ n, state: "sending" });
        let got = await attempt(p);
        // the relayer's proof fee went up since this page read it, the next trade pays the new one
        if (got.error?.code === "ProofFee") {
          const changed = this.updateProofFee(got.error.data.proofFee);
          return refuse(changed ? new CurveError("The relayer's fee changed. Nothing was spent: try again.", 400, got.error.data) : got.error);
        }
        // expired, or its tree moved on: refused before sending, nothing spent
        const next = got.error && got.error.status === 400 && got.error.code !== "Slippage" ? again?.() : undefined;
        if (next) {
          onPiece?.({ n, state: "proving" });
          try {
            p = await next;
          } catch (e) {
            return refuse(unproved(e));
          }
          onPiece?.({ n, state: "sending" });
          got = await attempt(p);
        }
        let l: Landed;
        if (got.error && !got.error.unknown) {
          const there = b.exit
            ? await this.landedAnyway(got.error, () => !this.w.current(p.pay.spends), (history) => this.w.paymentIn(history, p.pay).tx)
            : undefined;
          if (!there) return refuse(got.error);
          l = there;
        } else if (got.error) {
          const error = got.error;
          this.w.settle(p.pay.spends);
          this.lost.add(p.pay);
          onPiece?.({ n, state: "unknown", error });
          const found = await this.settleUnknown(p, error, b.exit).catch(() => undefined);
          if (found === undefined) {
            out.unknown.push({ n, error, amount });
            void this.findLost(p.pay);
            return;
          }
          if (found === null) {
            this.lost.delete(p.pay);
            return refuse(new CurveError("It didn't land.", 400, {}));
          }
          l = found;
        } else l = got.l;
        this.landedSlot = Math.max(this.landedSlot, l.slot);
        const read = b.logs === false ? [] : (l.logs ?? (await landedLogs(this.client, l.sig)));
        const sol = this.book(p, b, read);
        this.lost.delete(p.pay);
        const curve = read ? curveLeft(read) : undefined;
        out.landed.push({ n, sig: l.sig, slot: l.slot, ...(curve ? { curve } : {}), ...(sol === null ? { unread: true as const } : {}) });
        this.note(b.noteOf(p, l.sig, sol ?? undefined));
        this.tell(l.sig, l.slot, p.pay.spends, p.made);
        if (l.at === "processed") void this.recheck(p, b, l, read ?? []).catch(() => {});
        onPiece?.({ n, state: "landed", sig: l.sig });
      }),
    );
    return out;
  }

  // An exit (top-ups too) the relay refused or didn't answer may have landed anyway: someone else sent it first and
  // got the relay fee, or the answer got lost. shown() says when the record has it (once the history does), find()
  // tells its tx apart from another one that took the same notes.
  private async landedAnyway(e: unknown, shown: () => boolean, find: (history: HistoryRecord[]) => HistoryRecord | undefined): Promise<Landed | undefined> {
    const refused = e instanceof CurveError && !e.unknown;
    const logs = refused && Array.isArray(e.data.logs) ? (e.data.logs as string[]) : [];
    // a code = the program itself refused it. logs with no failing program = too little for an empty wallet. a 429
    // never went out
    if (refused && (e.code || e.status === 429 || (logs.length && !logs.some((l) => / failed/.test(l))))) return undefined;
    // no answer: it may still land as long as its blockhash is valid
    for (const end = Date.now() + (refused ? 10_000 : 100_000); ; await pause(1_000)) {
      await this.catchUp().catch(() => {});
      if (shown()) break;
      if (Date.now() > end) return undefined;
    }
    const tx = await servedHistory().then(({ records }) => find(records), () => undefined);
    return tx && { sig: tx.sig, slot: tx.slot, logs: null, at: "confirmed" };
  }

  // settles a landed piece from its logs. null if they can't be read, then only its spends and change get settled
  // (those are known without the logs)
  private book<P extends Piece>(p: P, b: Booking<P>, logs: string[] | null): bigint | undefined | null {
    if (logs) {
      try {
        return b.landed(p, logs);
      } catch {
        // logs it can't make sense of count as none
      }
    }
    p.made ??= this.w.settle(p.pay.spends, p.pay.rest);
    return null;
  }

  // A piece answered at "processed", read again at "confirmed". Same block as first heard: nothing to do. Otherwise the
  // ring and its note get fixed from the logs where it did land, or undone if it failed or can't land anymore.
  private async recheck<P extends Piece>(p: P, b: Booking<P>, l: Landed, heard: string[]) {
    if (l.until === undefined) return;
    const st = await this.confirmedStatus(signature(l.sig), BigInt(l.until));
    if (st === undefined) return;
    const ok = st !== null && !st.err;
    if (ok && Number(st.slot) === l.slot && amountsOf(heard)) return;
    const logs = ok ? await landedLogs(this.client, l.sig) : null;
    if (ok && (!logs || sameTrade(logs, heard))) return;
    this.w.unsettle(p.pay.spends, p.made);
    this.tell(l.sig, l.slot, p.pay.spends, p.made, true);
    p.made = undefined;
    if (logs) {
      this.renote(l.sig, b.noteOf(p, l.sig, this.book(p, b, logs) ?? undefined));
      this.tell(l.sig, l.slot, p.pay.spends, p.made);
    } else {
      this.renote(l.sig, null);
      this.notifyUndone(p, b);
    }
    this.onChange?.();
  }

  private notifyUndone<P extends Piece>(p: P, b: Booking<P>) {
    const a = b.noteOf(p, "");
    this.onUndone?.({ kind: a.kind, ...(a.mint ? { mint: a.mint } : {}) });
  }

  // Where a piece with a lost answer ended up: Landed, null if it never will (notes given back), undefined if still
  // unknown. With a sig and blockhash end we go by its confirmed status; otherwise (and for an exit someone else may
  // have sent first) by the served history, once any blockhash it could have had is expired. Notes another trade of
  // this ring spent stay spent.
  private async settleUnknown(p: Piece, error: CurveError, exit = false): Promise<Landed | null | undefined> {
    const sig = typeof error.data.sig === "string" ? error.data.sig : undefined;
    const until = typeof error.data.until === "number" ? BigInt(error.data.until) : undefined;
    if (sig && until !== undefined) {
      const st = await this.confirmedStatus(signature(sig), until);
      if (st === undefined) return undefined;
      if (st && !st.err) return { sig, slot: Number(st.slot), logs: null, at: "confirmed" };
      if (!exit) {
        this.w.unsettle(p.pay.spends);
        return null;
      }
      await pause(HISTORY_LAG);
    } else {
      // stop sooner if its change shows up in the history, which the page keeps reading
      for (const end = Date.now() + 100_000; Date.now() < end && !this.w.known(p.pay.rest)?.seen; ) await pause(1_000);
    }
    const { tx, taken } = this.w.paymentIn(await wholeHistory(), p.pay);
    if (tx) return { sig: tx.sig, slot: tx.slot, logs: null, at: "confirmed" };
    this.w.unsettle(p.pay.spends.filter((s) => !taken.includes(s)));
    return null;
  }

  // for a payment settleUnknown couldn't place: rebuild once the whole history reads, by then it's in there or it
  // never will be
  private async findLost(pay: Payment) {
    for (let found = false; !found; ) {
      await pause(60_000);
      found = await this.rescan().then(() => true, () => false);
    }
    this.lost.delete(pay);
    this.notifyChange();
  }

  // sig's status once "confirmed", or null once it can't land (chain past until, no trace of it). undefined if neither
  // is known within 5 min
  private async confirmedStatus(sig: Signature, until: bigint) {
    const rpc = this.client.solanaRpc;
    for (const end = Date.now() + 300_000; Date.now() < end; ) {
      await pause(800);
      try {
        const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
        if (st) {
          if (st.confirmationStatus !== "processed") return st;
          continue;
        }
        if ((await rpc.getBlockHeight({ commitment: "confirmed" }).send()) <= until) continue;
        // not in the recent statuses: landed a while ago, or never
        return (await rpc.getSignatureStatuses([sig], { searchTransactionHistory: true }).send()).value[0];
      } catch {
        // ask again
      }
    }
    return undefined;
  }

  // the coin read from our last landed slot on, which a lagging node wouldn't show yet. if it's still behind after
  // that, read as is
  private readLanded(mint: Address) {
    const from = this.landedSlot || undefined;
    return readCoin(this.client, mint, from).catch((e) => (from ? readCoin(this.client, mint) : Promise.reject(e)));
  }

  // The coin's accounts, plus its reserves (readLanded) read while the payments get proved, only the min outs need them
  private async coin(mint: Address) {
    const reserves = this.readLanded(mint).then((x) => x.r);
    reserves.catch(() => {});
    return { c: await ring.curveAccounts(mint), reserves };
  }

  // the coin's pair mint, null for a SOL coin. read once
  private async pairOf(mint: Address) {
    if (!pairMints.has(mint)) await readCoin(this.client, mint);
    return pairMints.get(mint) ?? null;
  }

  // a pair coin's accounts and reserves (read like coin()'s) and its pair's pool
  private async pairCoin(mint: Address, pairMint: Address) {
    const [{ c, r }, pool] = await Promise.all([this.readLanded(mint), readPairPool(this.client, pairMint)]);
    return { c, r, pool };
  }

  private async selling(reserves: Reserves | Promise<Reserves>) {
    return beforeSell(await reserves, this.chainNow());
  }

  // runs job as a trade: nothing new is proved ahead or moved in until it ends
  private async trade<T>(job: () => Promise<T>): Promise<T> {
    this.trading++;
    try {
      return await job();
    } finally {
      this.trading--;
      this.joinUp();
    }
  }

  // Merges the ring's SOL so one payment can spend all of it, in the background and in one tab at a time, then goes on
  // with the ahead proofs. A trade stops it, and after a failure it waits 10 min.
  private joinUp() {
    if (!this.tabs || Date.now() < this.joinAfter) return this.aheadRun();
    const name = `rings:curve:join:${this.owner}`;
    this.joining ??= (navigator.locks ? navigator.locks.request(name, () => this.join()) : this.join())
      .catch(() => {
        this.joinAfter = Date.now() + 600_000;
        setTimeout(() => this.joinUp(), 601_000);
      })
      .finally(() => {
        this.joining = undefined;
        this.aheadRun();
      });
  }

  // moves the strays in, a payment each: all of them, or with `enough` only until one payment can make that much
  private async join(enough?: bigint) {
    const done = () => (enough === undefined ? this.trading > 0 || !this.tabs : this.onePaymentCovers(enough));
    for (;;) {
      const [next] = this.w.strays(await ring.relayCost(this.client));
      if (!next || done()) return;
      const p = await this.w.moveIn(next, { relayer: this.cfg.relayer, prover: enough === undefined ? await curveSdk() : undefined });
      if (done()) return;
      // spent by a trade made while this was proving
      if (!this.w.current(next.list)) continue;
      // past the relay's own minute there's no answer to wait for
      const sent = relay(p.ix, { ms: 75_000 }).then((l) => {
        this.w.exited(p);
        this.tell(l.sig, l.slot, p.pay.spends, p.made);
      });
      this.moving = sent.catch(() => {});
      try {
        await sent;
      } catch (e) {
        // another tab or device moved it in meanwhile, on to the next
        if (!(e instanceof CurveError) || e.unknown || !(await this.spentElsewhere([{ n: 0, error: e, amount: 0n, notes: next.list }])).length) throw e;
      }
      this.notifyChange();
    }
  }

  // for payments that may need the notes being moved in: 10s max, after that the payment gets refused if it does
  private waitForMoves() {
    return Promise.race([this.moving, pause(10_000)]);
  }

  private onePaymentCovers(amount: bigint, asset: Address = SOL_MINT) {
    return this.w.holdings(asset).some((h) => h.total >= amount);
  }

  // Runs go(amount), then once more for pieces refused b/c this ring spent their notes in another tab or on another
  // device: from what it holds now, at the click's prices. If the click was for all the ring held, all that's left is
  // meant, unless that's under a 20th (the other trade sold it all).
  private async inStep(
    asset: Address,
    amount: bigint,
    go: (amount: bigint, onPiece: (u: PieceUpdate) => void) => Promise<PiecesResult>,
    onPiece?: (u: PieceUpdate) => void,
  ): Promise<PiecesResult> {
    const began = Date.now();
    const all = amount >= (asset === SOL_MINT ? this.sol() : this.w.balance(asset));
    // refusals that may be one of those are held back until we know they aren't
    const kept: PieceUpdate[] = [];
    const res = await go(amount, (u) => {
      if (u.state === "refused" && !u.error?.code) kept.push(u);
      else onPiece?.(u);
    });
    const lost = Date.now() - began < 30_000 ? await this.spentElsewhere(res.refused) : [];
    for (const u of kept) if (!lost.some((f) => f.n === u.n)) onPiece?.(u);
    if (!lost.length) return res;
    // resent pieces take the places (n) of the refused ones
    const places = lost.map((f) => f.n).sort((a, b) => a - b);
    const count = res.landed.length + res.refused.length + res.unknown.length;
    const place = (n: number) => places[n] ?? count + n - places.length;
    const asked = lost.reduce((sum, f) => sum + f.amount, 0n);
    const left = this.w.balance(asset);
    const amountNow = left >= asked ? asked : all && left * 20n > asked ? left : 0n;
    const more = amountNow > 0n ? await go(amountNow, (u) => onPiece?.({ ...u, n: place(u.n) })).catch(() => undefined) : undefined;
    if (!more) {
      const error = new CurveError("Your ring already used that balance in another tab or on another device. Nothing was spent here.", 400, {});
      for (const n of places) onPiece?.({ n, state: "refused", error });
      return { ...res, refused: res.refused.map((f) => (lost.includes(f) ? { ...f, error } : f)) };
    }
    res.refused = res.refused.filter((f) => !lost.includes(f));
    appendAt(res, more, place);
    return res;
  }

  // The refused pieces whose notes this ring spent elsewhere. Another tab says so right away, another device's trade is
  // in the history a few secs after it was sent, so a 409 (the relay says it's being sent) is waited on longer.
  private async spentElsewhere(refused: PiecesResult["refused"]) {
    // a code is the program's own refusal so the notes were fine, and a 429 says nothing about them
    const maybe = refused.filter((f) => !f.error.code && f.error.status !== 429);
    if (!maybe.length) return [];
    const end = Date.now() + (maybe.some((f) => f.error.status === 409) ? 12_000 : 5_000);
    for (let wait = 0; ; wait = 700) {
      const lost = maybe.filter((f) => !this.w.current(f.notes));
      if (lost.length === maybe.length || Date.now() > end) return lost;
      await pause(wait);
      await this.catchUp().catch(() => {});
    }
  }

  // Pieces for buy, sell and hand in. With `a` each piece goes out with its payment made ahead, and only those are
  // proved again if refused; without it they're all proved now.
  private piecesOf<P>(proofs: (BuyProof | SellProof)[], a: Ahead | undefined, finish: (i: number) => (pay: Payment) => P | Promise<P>, onPiece: (u: PieceUpdate) => void) {
    const made: boolean[] = [];
    const took = (i: number) => (pay: Payment) => {
      made[i] = true;
      return pay;
    };
    const pieces = proofs.map((p, i) => ({
      amount: p.amount,
      notes: p.list,
      ready: (a ? this.aheadPay(a, i).then(took(i), () => p.prove()) : p.prove()).then(finish(i)),
      again: () => (made[i] ? p.prove().then(finish(i)) : undefined),
    }));
    if (!a) pieces.forEach((_, n) => onPiece({ n, state: "proving" }));
    return pieces;
  }

  // buys for lamports from the ring, one buy per piece, each sent once proved (right away if it was made ahead)
  buy(mint: Address, lamports: bigint, slippageBps: bigint, text: string, onPiece?: (u: PieceUpdate) => void) {
    return this.trade(async () => {
      await this.waitForMoves();
      this.assertCanPay(SOL_MINT, lamports);
      const pairMint = await this.pairOf(mint);
      if (pairMint) return this.inStep(SOL_MINT, lamports, (amount, onPiece) => this.buyPair(mint, pairMint, amount, slippageBps, text, onPiece), onPiece);
      const { c, reserves } = await this.coin(mint);
      const relayer = this.cfg.relayer;
      const go = async (amount: bigint, onPiece: (u: PieceUpdate) => void) => {
        const fresh = await this.w.buyProofs({ c, amount, relayer });
        const a = this.aheadTake(mint, "buy", fresh);
        // an ahead payment holds its own relay fee and spend
        const proofs = (a?.proofs ?? fresh) as BuyProof[];
        const finish = (i: number) => async (pay: Payment) => this.w.buyPiece(c, proofs, i, pay, { reserves: beforeBuy(await reserves, this.chainNow()), relayer, slippageBps });
        const pieces = this.piecesOf(proofs, a, finish, onPiece);
        const { traded, noteOf } = buyNotes(text, mint);
        return this.send<BuyPiece>(
          pieces,
          {
            landed: (p, logs) => {
              const ev = this.w.bought(p, logs, mint);
              traded.set(p, atCurve(ev));
              return ev.sol + p.relayFee;
            },
            noteOf,
          },
          onPiece,
        );
      };
      return this.inStep(SOL_MINT, lamports, go, onPiece);
    });
  }

  // Sells about `tokens` (exactly that if it's all the ring holds, see sellPlan), one sell per piece, each sent once
  // proved. The SOL comes back into the ring. near = reserves the caller already has, so the plan doesn't wait on the
  // fresh read (a pair coin's plan waits for its own read, near isn't used there).
  sell(mint: Address, tokens: bigint, slippageBps: bigint, text: string, onPiece?: (u: PieceUpdate) => void, near?: Reserves) {
    return this.trade(async () => {
      this.assertCanPay(mint, tokens);
      const pairMint = await this.pairOf(mint);
      if (pairMint) return this.inStep(mint, tokens, (amount, onPiece) => this.sellPair(mint, pairMint, amount, slippageBps, text, onPiece), onPiece);
      const { c, reserves } = await this.coin(mint);
      const relayer = this.cfg.relayer;
      const go = async (amount: bigint, onPiece: (u: PieceUpdate) => void) => {
        const plan = await this.w.sellPlan(mint, amount, this.selling(near ?? reserves));
        const a = this.aheadTake(mint, "sell", plan);
        const proofs = (a?.proofs ?? (await this.w.sellProofs({ c, plan, relayer }))) as SellProof[];
        const finish = (i: number) => async (pay: Payment) => this.w.sellPiece(c, proofs, i, pay, { reserves: await this.selling(reserves), relayer, slippageBps });
        const pieces = this.piecesOf(proofs, a, finish, onPiece);
        const { traded, noteOf } = sellNotes(text, mint);
        return this.send<SellPiece>(
          pieces,
          {
            landed: (p, logs) => {
              const ev = this.w.sold(p, logs);
              traded.set(p, atCurve(ev));
              return ev.sol - ev.relayFee;
            },
            noteOf,
          },
          onPiece,
        );
      };
      return this.inStep(mint, tokens, go, onPiece);
    });
  }

  // A pair coin's buy: each piece's SOL gets swapped into the pair coin and that buys, at the swap rate its payment
  // signs. Nothing is made ahead for these.
  private async buyPair(mint: Address, pairMint: Address, amount: bigint, slippageBps: bigint, text: string, onPiece: (u: PieceUpdate) => void) {
    const { c, r, pool } = await this.pairCoin(mint, pairMint);
    const relayer = this.cfg.relayer;
    const proofs = await pairs.pairBuyProofs(this.w, { c, amount, relayer, pool, slippageBps });
    const finish = (i: number) => (pay: Payment) => pairs.pairBuyPiece(this.w, c, proofs, i, pay, { reserves: beforeBuy(r, this.chainNow()), relayer, slippageBps });
    const { traded, noteOf } = buyNotes(text, mint);
    return this.send<BuyPiece>(
      this.piecesOf(proofs, undefined, finish, onPiece),
      {
        // a bonding buy's leftover comes back in the pair coin, all the SOL went in
        landed: (p, logs) => {
          traded.set(p, atCurve(pairs.pairBought(this.w, p, logs, mint, pairMint)));
          return p.spend + p.relayFee;
        },
        noteOf,
      },
      onPiece,
    );
  }

  // a pair coin's sell: what the tokens sell for gets swapped into SOL, which comes back into the ring
  private async sellPair(mint: Address, pairMint: Address, amount: bigint, slippageBps: bigint, text: string, onPiece: (u: PieceUpdate) => void) {
    const { c, r, pool } = await this.pairCoin(mint, pairMint);
    const relayer = this.cfg.relayer;
    const curve = beforeSell(r, this.chainNow());
    const plan = await pairs.pairSellPlan(this.w, mint, amount, curve, pool, pairMint);
    const proofs = await pairs.pairSellProofs(this.w, { c, plan, relayer, curve, pool, slippageBps });
    const { traded, noteOf } = sellNotes(text, mint);
    return this.send<SellPiece>(
      this.piecesOf(proofs, undefined, (i) => (pay) => pairs.pairSellPiece(this.w, c, proofs, i, pay, { relayer, slippageBps }), onPiece),
      {
        landed: (p, logs) => {
          const ev = pairs.pairSold(this.w, p, logs);
          traded.set(p, atCurve(ev));
          return ev.swapped ? ev.swapped.sol - ev.relayFee : undefined;
        },
        noteOf,
      },
      onPiece,
    );
  }

  // Hands tokens in to the coin's floor, pieced like a sell (handInPlan), the SOL comes back into the ring. Every piece
  // is held to the floor read here, which only goes up. A pair coin's floor pays in the pair coin, the relay fee too.
  handIn(mint: Address, tokens: bigint, text: string, onPiece?: (u: PieceUpdate) => void) {
    return this.trade(async () => {
      this.assertCanPay(mint, tokens);
      const pairMint = await this.pairOf(mint);
      const relayer = this.cfg.relayer;
      const [c, floor, pool, relayerPair] = await Promise.all([
        ring.curveAccounts(mint, pairMint ?? undefined),
        readFloor(this.client, mint),
        pairMint ? readPairPool(this.client, pairMint) : undefined,
        pairMint ? ring.tokenAccount(relayer, pairMint) : undefined,
      ]);
      // null for a SOL coin. the pool and the relayer's acct get read exactly when there's a pair mint
      const pair = pairMint && pool && relayerPair ? { mint: pairMint, pool, relayerPair } : null;
      const go = async (amount: bigint, onPiece: (u: PieceUpdate) => void) => {
        const plan = pair ? await pairs.pairHandInPlan(this.w, mint, amount, floor, pair.pool, pair.mint) : await this.w.handInPlan(mint, amount, floor);
        const proofs = pair ? await pairs.pairHandInProofs(this.w, { c, plan, relayer, pool: pair.pool }) : await this.w.handInProofs({ c, plan, relayer });
        const piece = (i: number) => (pay: Payment) =>
          pair ? pairs.pairHandInPiece(this.w, c, proofs, i, pay, { floor, relayer, relayerPair: pair.relayerPair }) : this.w.handInPiece(c, proofs, i, pay, { floor, relayer });
        const pieces = this.piecesOf(proofs, undefined, piece, onPiece);
        const got = new Map<HandInPiece, HandedInEvent>();
        return this.send<HandInPiece>(
          pieces,
          {
            landed: (p, logs) => {
              const ev = this.w.handedIn(p, logs, pairMint ?? undefined);
              got.set(p, ev);
              return ev.sol;
            },
            noteOf: (p, sig, sol) => {
              const ev = got.get(p);
              const amounts = sol === undefined || !ev ? {} : { sol: sol.toString(), tokens: ev.tokens.toString(), curveSol: (ev.sol + ev.fee).toString() };
              return { kind: "handIn", text, amount: p.tokens.toString(), sig, mint, ...amounts };
            },
          },
          onPiece,
        );
      };
      return this.inStep(mint, tokens, go, onPiece);
    });
  }

  // like pieces(), for a hand in at floor. a pair coin's relay fees are in the pair coin
  async handInPieces(mint: Address, amount: bigint, floor: Floor): Promise<{ count: number; relayFees: bigint; amount: bigint }> {
    if (amount <= 0n || amount > this.w.balance(mint)) return { count: 0, relayFees: 0n, amount: 0n };
    const pairMint = await this.pairOf(mint);
    const pair = pairMint ? { mint: pairMint, pool: await readPairPool(this.client, pairMint) } : null;
    const plan = pair ? await pairs.pairHandInPlan(this.w, mint, amount, floor, pair.pool, pair.mint) : await this.w.handInPlan(mint, amount, floor);
    const fee = await this.w.tradeFee();
    const each = pair ? pairs.feeInPair(pair.pool, pair.mint, fee) : fee;
    return { count: plan.length, relayFees: each * BigInt(plan.length), amount: plan.reduce((s, p) => s + p.amount, 0n) };
  }

  // an exit settles from its payment alone, its logs aren't read. mint: a pair coin's exit
  private exitBooking(text: string, mint?: Address): Booking<ExitPiece> {
    return { landed: (p) => void this.w.exited(p), noteOf: (p, sig) => ({ kind: "exit", text, amount: p.amount.toString(), sig, ...(mint ? { mint } : {}) }), logs: false, exit: true };
  }

  // lamports out to the wallet `to`, one exit per piece. kept = what stays in the ring, too small for its fee. A small
  // piece into an empty wallet is refused until a bigger one paid its rent, so refused ones go again one at a time once
  // the others landed.
  exit(to: Address, lamports: bigint, text: string, onPiece?: (u: PieceUpdate) => void) {
    return this.trade(async () => {
      await this.waitForMoves();
      await this.catchUp().catch(() => {});
      this.assertCanPay(SOL_MINT, lamports);
      const pieces = await this.w.exitPieces({ to, amount: lamports, relayer: this.cfg.relayer });
      const report = (u: PieceUpdate) => onPiece?.({ ...u, amount: pieces[u.n].amount });
      pieces.forEach((_, n) => report({ n, state: "proving" }));
      const booking = this.exitBooking(text);
      const res = await this.send<ExitPiece>(pieces, booking, report);
      if (res.landed.length) {
        for (const f of [...res.refused]) {
          if (!f.error.unspent) continue;
          // resent like any piece (an unproved one stays refused), its outcome replaces the first
          const again = await this.send<ExitPiece>([pieces[f.n]], booking, (u) => report({ ...u, n: f.n }));
          if (again.refused.length) continue;
          res.refused = res.refused.filter((x) => x !== f);
          appendAt(res, again, () => f.n);
        }
      }
      return { ...res, kept: lamports - pieces.reduce((s, p) => s + p.amount, 0n) };
    });
  }

  // amount of pair coin `mint` (USDC) out to the wallet `to`, one exit per piece, relay fees in that coin. Into a
  // wallet w/o an acct of it the first piece opens one (its rent is in that piece's fee) and the rest go once it landed.
  exitPair(to: Address, mint: Address, amount: bigint, text: string, onPiece?: (u: PieceUpdate) => void) {
    return this.trade(async () => {
      await this.catchUp().catch(() => {});
      this.assertCanPay(mint, amount);
      const acct = await ring.tokenAccount(to, mint);
      const [pool, had] = await Promise.all([
        readPairPool(this.client, mint),
        this.client.solanaRpc.getAccountInfo(acct, { encoding: "base64", commitment: "confirmed" }).send().then((r) => !!r.value),
      ]);
      const pieces = await pairs.pairExitPieces(this.w, { to, amount, relayer: this.cfg.relayer, mint, pool, open: !had });
      const report = (u: PieceUpdate) => onPiece?.({ ...u, amount: pieces[u.n].amount });
      pieces.forEach((_, n) => report({ n, state: "proving" }));
      const booking = this.exitBooking(text, mint);
      const kept = amount - pieces.reduce((s, p) => s + p.amount, 0n);
      if (had || pieces.length < 2) return { ...(await this.send<ExitPiece>(pieces, booking, report)), kept };
      const res = await this.send<ExitPiece>(pieces.slice(0, 1), booking, report);
      const rest = pieces.slice(1);
      if (!res.landed.length) {
        const error = new CurveError("The first part didn't go out, so the rest stayed in your ring.", 400, {});
        rest.forEach((p, i) => {
          p.ready.catch(() => {});
          report({ n: i + 1, state: "refused", error });
          res.refused.push({ n: i + 1, error, amount: p.amount, notes: [] });
        });
        return { ...res, kept };
      }
      const more = await this.send<ExitPiece>(rest, booking, (u) => report({ ...u, n: u.n + 1 }));
      appendAt(res, more, (n) => n + 1);
      return { ...res, kept };
    });
  }

  // Makes a coin: the relayer creates it, paid from the ring in one payment (stray SOL moved in first if it needs
  // that). The metadata is saved first since its uri goes on chain. Trades start at opening's fee if there is one,
  // except firstBuy (lamports bought in the same payment, at the coin's own fee). rewards: "holders" = its stakers,
  // "floor" = the coin's own floor, "creator" = a creator key of this ring's named after the payment, which claimKeyFor
  // can swap for whoever else gets them (asked once the mint is known), null = none. extraBps on top goes the same way.
  // bought: the tokens the first buy got, null if its logs couldn't be read (the history shows them later).
  create(
    meta: CoinMeta,
    opening: Opening | null,
    { onStep, firstBuy = 0n, rewards = null, claimKeyFor, extraBps = 0, pair }: CreateOptions = {},
  ): Promise<{ mint: Address; sig: string; bought?: bigint | null }> {
    return this.trade(async () => {
      const creator = rewards === "creator";
      const seed = crypto.getRandomValues(new Uint8Array(32));
      const mint = (await createKeyPairSignerFromPrivateKeyBytes(seed)).address;
      onStep?.("saving");
      const { uri } = await api<{ uri: string }>("/api/curve/meta", { mint, ...meta });
      const key = creator && claimKeyFor ? await claimKeyFor(mint) : undefined;
      const c = await ring.curveAccounts(mint, pair);
      onStep?.("proving");
      await this.waitForMoves();
      await this.catchUp().catch(() => {});
      const cost = (await createCost(this.client, !!pair)).total;
      const total = cost + firstBuy;
      await this.join(total);
      this.assertCanPay(SOL_MINT, total);
      if (!this.onePaymentCovers(total)) throw new CurveError("Your ring doesn't hold enough SOL for this.", 400, {});
      // a pair coin's first buy swaps at the pool's price now, less 1%, and its payment signs that rate
      let route: Route | undefined;
      if (pair && firstBuy > 0n) {
        const pool = await readPairPool(this.client, pair);
        route = pairs.poolRoute(pool, c, true, pairs.minRateOf(pairs.quotePool(pool, ring.NATIVE_MINT, firstBuy), firstBuy, 100n));
      }
      const trade =
        firstBuy > 0n
          ? { side: pair ? ("create-buy-pair" as const) : ("create-buy" as const), mint, relayFee: firstBuy, creator, key, minRate: route?.minRate }
          : creator
            ? { side: pair ? ("create-pair" as const) : ("create" as const), mint, creator, key, pairMint: pair }
            : undefined;
      const pay = await this.w.withdrawal({ asset: SOL_MINT, amount: total, to: c.solVault, payer: this.cfg.relayer, trade });
      onStep?.("sending");
      const fields = { name: meta.name, symbol: meta.symbol, uri, opening, rewards, extraBps };
      const relayer = this.cfg.relayer;
      const ix =
        firstBuy > 0n
          ? route
            ? await ring.createAndBuyPairIx(c, relayer, this.cfg.tree, pay, { ...fields, route })
            : await ring.createAndBuyIx(c, relayer, this.cfg.tree, pay, fields)
          : pair
            ? await ring.createPairIx(c, relayer, pay, fields)
            : await ring.createIx(c, relayer, pay, fields);
      const l = await relay(ix, { mintSeed: seed });
      seed.fill(0);
      if (creator && !key && pay.terms?.key && !this.w.creators.has(mint)) {
        this.w.creators.set(mint, { mint, key: pay.terms.key, id: this.w.payKey("creator", pay.spends), claims: new Map() });
      }
      if (!this.w.made.has(mint)) {
        this.w.made.set(mint, { mint, name: meta.name, symbol: meta.symbol, sig: l.sig, slot: l.slot, time: Math.floor(Date.now() / 1000), kind: kindByte(rewards) });
      }
      let ev: ring.TradeEvent | undefined;
      let made: Note[];
      if (firstBuy > 0n) {
        const p: BuyPiece = { pay, relayFee: 0n, spend: firstBuy, to: this.w.payKey("out", pay.spends), refund: this.w.payKey("refund", pay.spends), minTokensOut: 0n, ix };
        const logs = l.logs ?? (await landedLogs(this.client, l.sig));
        ev = logs ? ring.tradeEvent(logs) : undefined;
        if (logs && ev) {
          if (pair) pairs.pairBought(this.w, p, logs, mint, pair);
          else this.w.bought(p, logs, mint);
        }
        made = p.made ?? this.w.settle(pay.spends, pay.rest);
      } else made = this.w.settle(pay.spends, pay.rest);
      await this.w.refreshAssets();
      this.note({ kind: "create", text: `${meta.name} (${meta.symbol})`, amount: cost.toString(), sig: l.sig });
      if (ev) this.note({ kind: "buy", text: `Bought $${meta.symbol}`, amount: firstBuy.toString(), sig: l.sig, mint, sol: firstBuy.toString(), ...atCurve(ev) });
      this.tell(l.sig, l.slot, pay.spends, made);
      return { mint, sig: l.sig, ...(firstBuy > 0n ? { bought: ev ? ev.tokens : null } : {}) };
    });
  }

  // open stakes on mint (oldest first) + our creator entry if the coin's rewards are ours
  rewardsOf(mint: Address): { stakes: RingStake[]; creator?: RingCreator } {
    const stakes = [...this.w.stakes.values()].filter((s) => s.mint === mint && !s.ended).sort((a, b) => a.slot - b.slot);
    return { stakes, creator: this.w.creators.get(mint) };
  }

  // everything: ended stakes too, the coins whose creator rewards we claim and the coins we made
  rewardsAll(): { stakes: RingStake[]; creators: RingCreator[]; made: RingMade[] } {
    return { stakes: [...this.w.stakes.values()], creators: [...this.w.creators.values()], made: [...this.w.made.values()] };
  }

  // stake accounts for keys on mint as the chain has them now, null for one that ended or isn't there yet
  async stakeAccounts(mint: Address, keys: Address[]): Promise<(StakeAccount | null)[]> {
    if (!keys.length) return [];
    const addrs = await Promise.all(keys.map((k) => ring.stakeAddress(mint, k)));
    const got = (await this.client.solanaRpc.getMultipleAccounts(addrs, { encoding: "base64", commitment: "confirmed" }).send()).value;
    return got.map((a) => (a ? ring.readStake(Buffer.from(a.data[0], "base64")) : null));
  }

  // how many stakes all we hold of mint gets split into
  stakesFor(mint: Address) {
    return this.w.stakesFor(mint);
  }

  // Stakes about `tokens` of mint (all of it if that's everything, see stakePlan). All of it goes into stakesFor()
  // stakes, one after another, n in the updates and the result says which, until one doesn't land.
  stake(mint: Address, tokens: bigint, text: string, onPiece?: (u: PieceUpdate) => void): Promise<PiecesResult> {
    return this.trade(async () => {
      this.assertCanPay(mint, tokens);
      const c = await ring.curveAccounts(mint);
      return this.parkAll(mint, tokens, this.w.stakesFor(mint), (amount, report) => this.stakeOnce(c, mint, amount, text, report), onPiece);
    });
  }

  // once() on tokens of mint, and if that was all of it on what's left after, until `sets` went or one didn't land
  private async parkAll(mint: Address, tokens: bigint, sets: number, once: (amount: bigint, onPiece: (u: PieceUpdate) => void) => Promise<PiecesResult>, onPiece?: (u: PieceUpdate) => void) {
    const count = tokens === this.w.balance(mint) ? sets : 1;
    const out: PiecesResult = { landed: [], refused: [], unknown: [] };
    for (let n = 0, amount = tokens; ; n++) {
      const report = (u: PieceUpdate) => onPiece?.({ ...u, n });
      const res = await once(amount, report).catch((e): PiecesResult => {
        if (!n) throw e;
        const error = unproved(e);
        report({ n, state: "refused", error });
        return { landed: [], refused: [{ n, error, amount, notes: [] }], unknown: [] };
      });
      appendAt(out, res, () => n);
      if (n + 1 >= count || !res.landed.length) return out;
      amount = this.w.balance(mint);
    }
  }

  // one stake, its payout records go to the relay with it (parkOnce)
  private stakeOnce(c: Curve, mint: Address, tokens: bigint, text: string, onPiece?: (u: PieceUpdate) => void): Promise<PiecesResult> {
    const piece = (plan: StakePlan) =>
      this.w.stakePiece({ c, plan, relayer: this.cfg.relayer }).then((q: StakePiece & Piece) => {
        q.extra = { records: q.pay.terms!.records!.map((r) => b64(r)) };
        return q;
      });
    const booking: Booking<StakePiece & Piece> = {
      landed: (q) => void this.w.staked(q, { sig: "", slot: 0 }, mint),
      noteOf: (q, sig) => ({ kind: "stake", text, amount: q.tokens.toString(), sig, mint }),
      logs: false,
    };
    return this.parkOnce("stake", tokens, () => this.w.stakePlan({ c, amount: tokens }), piece, booking, onPiece);
  }

  // One stake or loan. The ring's SOL opens its acct: an exit to its address goes out first while the payment is proved
  // (the rent and a stake's refill reserve, back when it ends, plus the sends' fees). That exit's updates come with
  // step "sol".
  private async parkOnce<P extends Piece & { tokens: bigint }>(
    what: "stake" | "loan",
    tokens: bigint,
    planned: () => Promise<StakePlan>,
    piece: (plan: StakePlan) => Promise<P>,
    booking: Booking<P>,
    onPiece?: (u: PieceUpdate) => void,
  ): Promise<PiecesResult> {
    onPiece?.({ n: 0, state: "proving" });
    const refuse = (error: CurveError): PiecesResult => {
      onPiece?.({ n: 0, state: "refused", error });
      return { landed: [], refused: [{ n: 0, error, amount: tokens, notes: [] }], unknown: [] };
    };
    let plan: StakePlan;
    try {
      plan = await planned();
    } catch (e) {
      return refuse(unproved(e));
    }
    const prove = () => piece(plan);
    const proving = prove();
    proving.catch(() => {});
    if (plan.short > 0n) {
      const sent = await this.parkSol(plan, what, onPiece);
      if (!sent.landed.length) {
        return { landed: [], refused: sent.refused.map((f) => ({ ...f, amount: tokens, notes: [] })), unknown: sent.unknown.map((u) => ({ ...u, amount: tokens })) };
      }
    }
    let p: P;
    try {
      p = await proving;
    } catch (e) {
      return refuse(unproved(e));
    }
    // proved while its SOL went out, so proved once more if that left it behind
    return this.send<P>([{ amount: p.tokens, notes: p.pay.spends, ready: Promise.resolve(p), again: prove }], booking, onPiece);
  }

  // sends what a stake's or loan's address still lacks (plan.short) there in one exit, relay fee on top
  private async parkSol(plan: StakePlan, what: "stake" | "loan", onPiece?: (u: PieceUpdate) => void): Promise<PiecesResult> {
    const amount = plan.short + (await ring.relayCost(this.client));
    await this.waitForMoves();
    await this.catchUp().catch(() => {});
    const stake = what === "stake";
    if (amount > this.held(SOL_MINT)) {
      const sol = (Number(amount) / 1e9).toFixed(6);
      throw new CurveError(`${stake ? "Staking" : "A loan"} needs ${sol} SOL in your ring, most of it back when you ${stake ? "unstake" : "pay it back"}: add SOL first.`, 400, {});
    }
    await this.join(amount);
    this.assertCanPay(SOL_MINT, amount);
    const pieces = this.onePaymentCovers(amount) ? await this.w.exitPieces({ to: plan.address, amount, relayer: this.cfg.relayer }) : [];
    if (pieces.length !== 1) throw new CurveError("Your ring doesn't hold enough SOL for this.", 400, {});
    const booking = this.exitBooking(stake ? "Into a stake, back when it ends" : "Into a loan, back when it's paid back");
    return this.send<ExitPiece>(pieces, booking, (u) => onPiece?.({ ...u, step: "sol" }));
  }

  // holds: parked at the stake's address until it ends. fees: its funding exit, the stake itself (w/ its key's sig)
  // and the unstake
  async stakeCost(): Promise<{ holds: bigint; fees: bigint }> {
    const [rent, send] = await Promise.all([ring.stakeRent(this.client), ring.relayCost(this.client)]);
    return { holds: rent + ring.REFILL_SOL, fees: 2n * send + SIGNATURE_FEE + KEY_SEND_FEE };
  }

  // ends stake `key`: its tokens, the SOL it holds and whatever it earned since the last payout come back into the
  // ring, minus the relayer's fee and what the stake still owes it. a pair coin's earnings come in the pair coin (pair)
  unstake(key: Address, text: string): Promise<{ sig: string; tokens: bigint | null; sol: bigint | null; pair?: bigint | null }> {
    return this.trade(async () => {
      const s = this.w.stakes.get(key);
      if (!s || s.ended) throw new CurveError("This stake has ended.", 400, {});
      const pairMint = await this.pairOf(s.mint);
      const held = async () => BigInt((await this.client.solanaRpc.getBalance(await ring.stakeAddress(s.mint, key), { commitment: "confirmed" }).send()).value);
      const [[st], c, parked] = await Promise.all([this.stakeAccounts(s.mint, [key]), ring.curveAccounts(s.mint, pairMint ?? undefined), pairMint ? held() : 0n]);
      if (!st) throw new CurveError("This stake has ended.", 400, {});
      const ix = await this.w.unstakeIx(c, s, { relayer: this.cfg.relayer, dueTo: this.cfg.relayer, relayFee: KEY_SEND_FEE });
      const l = await relaySigned(this.client, this.cfg, ix, this.w.seedOf(s));
      const logs = l.logs ?? (await landedLogs(this.client, l.sig));
      const ev = logs ? ring.unstakeEvent(logs) : undefined;
      const sol = !ev ? null : pairMint ? parked - ev.fee : ev.amount;
      if (ev) this.tell(l.sig, l.slot, [], this.w.unstaked(s, ev, l.sig, pairMint && sol !== null ? { mint: pairMint, sol } : undefined));
      this.note({ kind: "unstake", text, amount: (ev?.tokens ?? s.tokens).toString(), sig: l.sig, mint: s.mint, ...(sol === null ? {} : { sol: sol.toString() }) });
      this.notifyChange();
      return { sig: l.sig, tokens: ev?.tokens ?? null, sol, ...(pairMint ? { pair: ev?.amount ?? null } : {}) };
    });
  }

  // claims mint's creator rewards into the ring, minus the relayer's fee. only if the coin names this ring's key
  claim(mint: Address, text: string): Promise<{ sig: string; amount: bigint | null }> {
    return this.trade(async () => {
      const cr = this.w.creators.get(mint);
      if (!cr) throw new CurveError("This coin's rewards aren't yours.", 400, {});
      const pairMint = await this.pairOf(mint);
      const [{ c, r }, pool] = await Promise.all([readCoin(this.client, mint), pairMint ? readPairPool(this.client, pairMint) : undefined]);
      const held = r.rewards?.held ?? 0n;
      // a pair coin's are in the pair coin, and so is the relay fee. its pool was just read, so there's a floor
      const relayFee = pool && pairMint ? pairs.feeInPair(pool, pairMint, KEY_SEND_FEE) : KEY_SEND_FEE;
      if (!r.rewards || held <= claimFloor(pairMint, pool)!) throw new CurveError("Nothing to claim yet.", 400, {});
      const index = r.rewards.claims;
      const relayerPair = pairMint ? await ring.tokenAccount(this.cfg.relayer, pairMint) : undefined;
      const ix = this.w.claimIx(c, cr, { relayer: this.cfg.relayer, relayFee, index, relayerPair });
      const l = await relaySigned(this.client, this.cfg, ix, this.w.seedOf(cr));
      const logs = l.logs ?? (await landedLogs(this.client, l.sig));
      const ev = logs ? ring.claimEvent(logs) : undefined;
      if (ev) this.tell(l.sig, l.slot, [], this.w.claimed(cr, ev, l.sig, index, pairMint ?? undefined));
      this.note({ kind: "claim", text, amount: (ev?.amount ?? held - relayFee).toString(), sig: l.sig, mint });
      this.notifyChange();
      return { sig: l.sig, amount: ev?.amount ?? null };
    });
  }

  // open loans on mint, oldest first
  loansOf(mint: Address): RingLoan[] {
    return [...this.w.loans.values()].filter((l) => l.mint === mint && !l.ended).sort((a, b) => a.slot - b.slot);
  }

  // every loan, paid back ones too
  loansAll(): RingLoan[] {
    return [...this.w.loans.values()];
  }

  // what tokens of mint borrow now (in the pair coin on a pair coin), 0 while the pot is too small for them
  async loanQuote(mint: Address, tokens: bigint): Promise<bigint> {
    const pot = await readLoans(this.client, mint);
    return ring.quoteLoan(pot, pot.supply, tokens);
  }

  // holds: parked at a loan's address until it's paid back. fees: its funding exit, the borrow and the repay, which its
  // key signs too
  async loanCost(): Promise<{ holds: bigint; fees: bigint }> {
    const [rent, send] = await Promise.all([ring.loanRent(this.client), ring.relayCost(this.client)]);
    return { holds: rent, fees: 3n * send + 2n * SIGNATURE_FEE };
  }

  // Borrows on about `tokens` of mint, a loans coin: they stay locked until it's paid back (repay) and what it lends
  // comes into the ring, in the pair coin on a pair coin. A loan per payment, opened like a stake (parkAll, parkOnce).
  // Nothing goes out for tokens that wouldn't borrow anything yet.
  borrow(mint: Address, tokens: bigint, text: string, onPiece?: (u: PieceUpdate) => void): Promise<PiecesResult> {
    return this.trade(async () => {
      this.assertCanPay(mint, tokens);
      const pairMint = await this.pairOf(mint);
      const [c, pot] = await Promise.all([ring.curveAccounts(mint, pairMint ?? undefined), readLoans(this.client, mint)]);
      const quote = (t: bigint) => ring.quoteLoan(pot, pot.supply, t);
      const planned = async () => {
        const plan = await this.w.loanPlan({ c, amount: tokens });
        if (quote(plan.tokens) <= 0n) throw new CurveError("The pot is too small to lend on this few coins yet.", 400, {});
        return plan;
      };
      const piece = (plan: LoanPlan): Promise<BorrowPiece & Piece> => this.w.borrowPiece({ c, plan, relayer: this.cfg.relayer, minOut: quote(plan.tokens) });
      const booking: Booking<BorrowPiece & Piece> = {
        landed: (q, logs) => this.w.borrowed(q, logs, pairMint ?? undefined).amount,
        noteOf: (q, sig, got) => ({ kind: "borrow", text, amount: q.tokens.toString(), sig, mint, ...(got === undefined ? {} : { sol: got.toString() }) }),
      };
      const once = (amount: bigint, report: (u: PieceUpdate) => void) => this.parkOnce("loan", amount, planned, piece, booking, report);
      return this.parkAll(mint, tokens, this.w.holdings(mint, true).length, once, onPiece);
    });
  }

  // Pays loan `key` back: exactly what it lent goes into the coin's vault (the pair vault on a pair coin), its tokens
  // come back into the ring with the SOL its acct holds, less the relay fee that SOL pays. Its key signs.
  repay(key: Address, text: string): Promise<{ sig: string; tokens: bigint | null; sol: bigint | null }> {
    return this.trade(async () => {
      const loan = this.w.loans.get(key);
      if (!loan || loan.ended) throw new CurveError("This loan is paid back already.", 400, {});
      const pairMint = await this.pairOf(loan.mint);
      const asset = pairMint ?? SOL_MINT;
      await this.waitForMoves();
      await this.catchUp().catch(() => {});
      if (!pairMint) await this.join(loan.owed);
      this.assertCanPay(asset, loan.owed);
      if (!this.onePaymentCovers(loan.owed, asset)) throw new CurveError("Your ring can't pay this back in one payment yet.", 400, {});
      const [c, cost] = await Promise.all([ring.curveAccounts(loan.mint, pairMint ?? undefined), ring.relayCost(this.client)]);
      const pay = await this.w.repayment(c, loan, this.cfg.relayer);
      const ix = await this.w.repayIx(c, loan, pay, { relayer: this.cfg.relayer, relayFee: cost + SIGNATURE_FEE });
      const l = await relaySigned(this.client, this.cfg, ix, this.w.seedOf(loan));
      const logs = l.logs ?? (await landedLogs(this.client, l.sig));
      const ev = logs ? ring.repaidEvent(logs) : undefined;
      const made = ev ? this.w.repaid(loan, pay, ev, l.sig) : this.w.settle(pay.spends, pay.rest);
      this.tell(l.sig, l.slot, pay.spends, made);
      this.note({ kind: "repay", text, amount: loan.tokens.toString(), sig: l.sig, mint: loan.mint, sol: loan.owed.toString() });
      this.notifyChange();
      return { sig: l.sig, tokens: ev?.tokens ?? null, sol: ev?.back ?? null };
    });
  }

  private refilling = new Set<string>();

  // Two more weeks of payout records for stake `key`, from its next payout on. The relayer's fee for sending them comes
  // out of what the stake keeps. Its key signs, and the relay checks that no payout landed inbetween.
  async refill(key: Address): Promise<string | undefined> {
    const s = this.w.stakes.get(key);
    if (!s || s.ended || this.refilling.has(key)) return undefined;
    this.refilling.add(key);
    try {
      const [st] = await this.stakeAccounts(s.mint, [key]);
      if (!st) return undefined;
      const records = await this.w.payoutRecords(key, st.payouts, ring.PAYOUT_RECORDS);
      const head = ring.payoutChain(records)[0];
      const ix = await ring.refillIx(s.mint, key, { relayer: this.cfg.relayer, head, relayFee: KEY_SEND_FEE });
      const l = await relaySigned(this.client, this.cfg, ix, this.w.seedOf(s), { records: records.map((r) => b64(r)), from: st.payouts });
      return l.sig;
    } finally {
      this.refilling.delete(key);
    }
  }

  // refills our stakes with under 3 days of records left (REFILL_AT hourly ones), one at a time
  async refillLow() {
    const mine = [...this.w.stakes.values()].filter((s) => !s.ended);
    if (!mine.length) return;
    const left = await stakesLeft();
    for (const s of mine) {
      const n = left[await ring.stakeAddress(s.mint, s.key)];
      if (n !== undefined && n < REFILL_AT) await this.refill(s.key).catch(() => {});
    }
  }
}
