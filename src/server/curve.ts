// rings_curve server side, devnet only and off unless RINGS_CURVE=1. relays members' creations, trades, exits, stakes
// and loans (plus what stake/creator/loan keys sign), pays staker rewards each round, keeps the history cache
// (curveHistory.ts) that the board, trade feeds and record scans read. coin metadata (saved, served, read for the
// board) is curveMeta.ts
// relayer key = RINGS_CURVE_RELAYER_KEY (keypair file), has to be the one the curve's config names. mainnet needs its
// own key there, never the upgrade authority
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AccountRole,
  address,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isAddress,
  isBlockhash,
  isSolanaError,
  signTransaction,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
  type Address,
  type Blockhash,
  type Instruction,
  type KeyPairSigner,
  type Signature,
  type SignatureBytes,
  type Transaction,
} from "@solana/kit";
import { createSprClient } from "@heliuslabs/spr";
import { SignedTeePolicy } from "@heliuslabs/spr/client";
import { getCreateSplInterfaceInstructionAsync } from "@heliuslabs/spr/instructions";
import { compileUnsignedTransaction } from "@heliuslabs/spr/internal";
import { TIMEFRAMES, candles, type Candle } from "@/lib/curve/candles";
import { rewardsTo } from "@/lib/curve/fees";
import * as pairs from "@/lib/curve/pairs.mjs";
import type { Pair, Pool as SwapPool } from "@/lib/curve/pairs.mjs";
import * as ring from "@/lib/curve/ring.mjs";
import type { Curve, Opening, PairConfig, StakeAccount } from "@/lib/curve/ring.mjs";
import { createHash } from "node:crypto";
import { blockOf, headOf, openLog, pageOf, sleep, syncLog, timeout, type BoardRecord, type CurveLog } from "@/server/curveHistory";
import { imageOf, metaOf } from "@/server/curveMeta";
import { purseEmpty, watchPurse } from "@/server/curvePurse";
import { curveDataDir, curveOn, env } from "@/server/env";
import { ApiError, base64Bytes, warnEvery } from "@/server/http";
import { solUsd } from "@/server/market";
import { KEY_SEND_FEE, REFILL_UNDER, SIGNATURE_FEE, type RelayExtras } from "../lib/curve/relay";

const CU = 600_000;
const PAIR_CU = 800_000; // the swap runs in it too
const BOOST_CU = 100_000;
const PAYOUT_CU = 150_000;
const SOL_DECIMALS = 9;
// a pair coin's ix has the fields of the SOL one it's named after (+ a trade's route), relayer and key in the same spot
const KINDS = [
  "create", "create_and_buy", "buy", "sell", "hand_in", "exit", "stake", "refill", "unstake", "claim_creator", "borrow", "repay",
  "create_pair", "create_and_buy_pair", "buy_pair", "sell_pair", "hand_in_pair", "exit_pair", "unstake_pair", "claim_creator_pair", "borrow_pair", "repay_pair",
] as const;
type Kind = (typeof KINDS)[number];
type SolKind = Exclude<Kind, `${string}_pair`>;
const solKind = (kind: Kind) => kind.replace(/_pair$/, "") as SolKind;
const paired = (kind: Kind) => kind !== solKind(kind);
const DISC = Object.fromEntries(KINDS.map((k) => [k, Buffer.from(ring.disc(k)).toString("hex")])) as Record<Kind, string>;
// account index of the relayer per ix: 13th in trades (hand in too), 2nd in creations, 1st in an exit, 10th in a stake
const RELAYER_INDEX: Record<SolKind, number> = {
  create: 1, create_and_buy: 1, buy: 12, sell: 12, hand_in: 12, exit: 0, stake: 9, refill: 3, unstake: 15, claim_creator: 8, borrow: 13, repay: 14,
};
// and of the stake/creator/loan key that signs the key-signed ones
const KEY_INDEX: Partial<Record<SolKind, number>> = { stake: 4, refill: 1, unstake: 5, claim_creator: 2, borrow: 5, repay: 5 };
// and of the pair mint in a pair coin's
const PAIR_MINT_INDEX: Partial<Record<Kind, number>> = {
  create_pair: 14, create_and_buy_pair: 20, buy_pair: 14, sell_pair: 14, hand_in_pair: 14, exit_pair: 4, unstake_pair: 17, claim_creator_pair: 10, borrow_pair: 15, repay_pair: 16,
};
const makes = (kind: Kind) => solKind(kind) === "create" || solKind(kind) === "create_and_buy";
// pays the relayer per piece like a trade, answered once processed
const tradeLike = (kind: Kind) => ["buy", "sell", "hand_in"].includes(solKind(kind));
const PAYOUT_FEE = SIGNATURE_FEE; // a payout sends one sig, paid from the stake's earnings
const MAX_RECORDS = 720; // payout records per stake or refill
const MESSAGES: Record<string, string> = {
  Slippage: "The price moved past your limit. Nothing was spent; try again.",
  BadPayment: "The payment doesn't match this trade.",
  BadRelayFee: "Too small to cover the relay fee.",
  NotRelayer: "Only the curve's relayer sends this.",
  TokensStayInRing: "Coins can't leave the ring.",
  NoteOutsideRing: "A payment can't leave a note outside the ring.",
  NoRefundRecipient: "The buy that fills the curve needs a refund note.",
  BadOpening: "An opening fee is over the coin's own fee and up to 99%, and falls to it within 24 hours.",
  FirstBuyFills: "A first buy can't fill the whole curve: buy less.",
  // an out of date page whose payment doesn't sign its terms
  TermsNotSigned: "This page is out of date. Nothing was spent: reload it and try again.",
  BadPayee: "Rewards go to the stakers, the creator or the coin's floor.",
  NotForHolders: "This coin's rewards don't go to its stakers.",
  NotCreator: "This coin's rewards go to another key.",
  BadRecord: "This stake's payout records don't match.",
  PaidThisHour: `This stake was already paid this ${ring.ROUND === "hour" ? "hour" : "round"}.`,
  TooLittle: "Not enough earned yet for a payout.",
  NothingOwed: "Nothing to claim yet.",
  TooSmall: "Too small: stake at least one token.",
  Unfunded: "The stake's SOL isn't there yet. Nothing was spent: try again in a minute.",
  EarnFirst: "This stake has nothing left to pay for more payout records: its next payout comes first.",
  NoFloor: "This coin has no floor to hand coins in to.",
  OpeningNeedsPayee: "An opening fee goes to the coin's fee mode: pick a vow or rewards for it first.",
  BadExtraFee: "An extra fee is +1%, +2% or +3%, and only on a coin whose fees go to its creator, someone else or its floor.",
  BadRate: "The swap's price moved past your limit. Nothing was spent; try again.",
  BadRoute: "This trade doesn't swap through the pool set for its pair.",
  NotPaired: "This coin isn't paired with that coin.",
  PairCoin: "This page is out of date for this coin. Nothing was spent: reload it and try again.",
  NoLoans: "This coin has no loans.",
};
// hand-in and loan wording for the same codes
const WORDING: Partial<Record<SolKind, Record<string, string>>> = {
  hand_in: {
    TooSmall: "Too small: what those coins' share of the floor comes to rounds down to nothing.",
    Slippage: "The floor moved. Nothing was spent; try again.",
  },
  borrow: {
    TooSmall: "Too small: what those coins' share of the pot comes to rounds down to nothing.",
    Slippage: "The pot moved. Nothing was spent; try again.",
    Unfunded: "The loan's SOL isn't there yet. Nothing was spent: try again in a minute.",
    BadPayment: "The payment doesn't match this loan.",
  },
  repay: { BadPayment: "The payment doesn't pay this loan back exactly." },
};

// extra lamports per buy/sell piece on top of the network fee. 0 unless RINGS_CURVE_PROOF_FEE says otherwise
// (0..500k), the platform fee already pays for the proofs. program caps the relay fee at 0.001 SOL anyway
export function proofFee() {
  const n = Number(process.env.RINGS_CURVE_PROOF_FEE?.trim() || 0);
  return BigInt(Number.isInteger(n) && n >= 0 && n <= 500_000 ? n : 0);
}

function off(): never {
  throw new ApiError(404, "Not found.");
}

type Service = {
  rpc: ReturnType<typeof createSolanaRpc>;
  client: Awaited<ReturnType<typeof createSprClient>>;
  relayer: KeyPairSigner;
  rent0: bigint;
};

// process-wide state sits on globalThis b/c a build loads this module twice (start-up code + routes)
const slots = globalThis as {
  __ringsCurve?: Promise<Service>;
  __ringsCurveFeed?: Feed;
  __ringsCurveLog?: Promise<CurveLog>;
  __ringsCurveBoosts?: { sending: Set<string>; pools: Map<string, Pool> };
  __ringsCurveLocks?: Map<string, Promise<unknown>>;
  __ringsCurveStakes?: StakeCache;
  __ringsCurvePayouts?: boolean;
  __ringsCurveUnpaid?: Set<string>;
  __ringsCurvePairs?: PairBook;
};

// a fresh SDK client. the build holds the SDK twice too and a ring refuses payments from a client of the other copy,
// so a ring gets one made here, never the service's
export function ringClient() {
  const e = env();
  const key = encodeURIComponent(e.heliusKey);
  return createSprClient({
    solanaRpcUrl: e.rpcUrl,
    indexerUrl: `${e.heliusHost}/v1/spr?api-key=${key}`,
    proverUrl: `${e.heliusHost}/v1/spr?api-key=${key}`,
    proofDataSource: "prover",
    proverTee: SignedTeePolicy.forNetwork(e.network),
    // the redirect's own ring payments need the prover w/ ring keys
    fetch: ring.ringFetch(fetch),
  });
}

// relayer + rpc + SDK client, set up once. refuses a key the curve's config doesn't name. the set-up that goes through
// also starts the trade feed, the stake and redirect payout bots and the purse watch, whichever call got here first
export function curveService(): Promise<Service> {
  if (!curveOn()) off();
  slots.__ringsCurve ??= (async () => {
    const e = env();
    const file = process.env.RINGS_CURVE_RELAYER_KEY;
    if (!file) throw new Error("RINGS_CURVE_RELAYER_KEY is not set");
    const relayer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(resolve(file), "utf8"))));
    const rpc = createSolanaRpc(e.rpcUrl);
    const client = await ringClient();
    const config = (await rpc.getAccountInfo(ring.CONFIG, { encoding: "base64", commitment: "confirmed" }).send()).value;
    if (!config || ring.readConfig(Buffer.from(config.data[0], "base64")) !== relayer.address) {
      throw new Error("the curve's config doesn't name RINGS_CURVE_RELAYER_KEY as its relayer");
    }
    const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
    await readPairs(rpc);
    // fees paid in a pair coin land in the relayer's acct of it
    for (const p of pairs.pairsOn(e.network)) {
      const own = await ring.tokenAccount(relayer.address, p.mint);
      if (!(await rpc.getAccountInfo(own, { encoding: "base64" }).send()).value) {
        console.error(`curve: the relayer has no ${p.symbol} account (${own}), pair coins' hand ins, claims, exits and payouts fail till it's opened`);
      }
    }
    // up before the first trade waits on it
    feed();
    payoutBot();
    void import("@/server/curveRedirect").then(
      (r) => r.redirectBot(),
      (e) => console.error("curve: redirect payouts:", (e as Error).message),
    );
    const left = async () => BigInt((await rpc.getBalance(relayer.address, { commitment: "confirmed" }).send(timeout(10_000))).value);
    watchPurse(left, relayer.address, e.network === "devnet" ? "devnet SOL" : "SOL");
    return { rpc, client, relayer, rent0 };
  })().catch((err) => {
    slots.__ringsCurve = undefined;
    throw err;
  });
  return slots.__ringsCurve;
}

// what the browser needs to build a payment
export async function curveConfig() {
  const s = await curveService();
  return { curve: ring.CURVE, relayer: s.relayer.address, tree: s.client.tree, network: env().network, proofFee: proofFee().toString() };
}

// ------------------------------------------------------------------ relay ----

type RelayBody = {
  ix?: { data?: unknown; accounts?: unknown };
  mintSeed?: unknown;
  // stake/refill payout records (base64) + the payout number a refill's start at
  records?: unknown;
  from?: unknown;
  // key-signed ixs: the key's sig of the tx on this blockhash
  signed?: { signature?: unknown; blockhash?: unknown; lastValidBlockHeight?: unknown };
};

// offset just past a RingRecipient (lib.rs) that starts at `offset`
const pastRecipient = (data: Buffer, offset: number) => {
  const end = offset + 32 + 32 + 32 + 33 + 16;
  return end + 4 + data.readUInt32LE(end);
};

// lib.rs Route
type Route = { data: Buffer; amountAt: number; accounts: number; minRate: bigint };

// the payment: a ring transfer behind its u32 length. last field of every paying ix but a creation's, wich its Launch
// (lib.rs) may follow: an opening (6 bytes), the payee (1 or 33 more), then an extra fee (2). fields before it are walked
// in the order the program reads them and nothing else may follow, the program wouldn't look at it. `buy` = a
// creation's first buy in lamports, `feeAt` where the relay fee sits, `route` a pair trade's swap
function paymentOf(kind: Kind, data: Buffer): { payment: Buffer; buy: bigint; feeAt: number; route?: Route } {
  const k = solKind(kind);
  try {
    let offset = 8;
    let buy = 0n;
    let feeAt = 0;
    let route: Route | undefined;
    const skipVec = () => {
      offset += 4 + data.readUInt32LE(offset);
    };
    const skipRecipient = () => {
      offset = pastRecipient(data, offset);
    };
    const readRoute = () => {
      if (!paired(kind)) return;
      const end = offset + 4 + data.readUInt32LE(offset);
      route = { data: data.subarray(offset + 4, end), amountAt: data.readUInt16LE(end), accounts: data.readUInt8(end + 2), minRate: data.readBigUInt64LE(end + 3) };
      offset = end + 11;
    };
    // name, symbol, uri
    if (makes(kind)) for (let i = 0; i < 3; i++) skipVec();
    // the head of its payout records
    if (k === "stake") offset += 32;
    // a loan's min out, then the record it lends into
    if (k === "borrow") {
      offset += 8;
      skipRecipient();
    }
    // the records its tokens and SOL go back into
    if (k === "repay") {
      skipRecipient();
      skipRecipient();
      offset += 1; // spl_bump
    }
    if (k === "create_and_buy") {
      buy = data.readBigUInt64LE(offset);
      offset += 8;
      skipRecipient();
      offset += 1; // spl_bump
      readRoute();
    }
    if (k === "buy" || k === "sell" || k === "hand_in") {
      offset += 8;
      skipRecipient();
    }
    if (k === "buy") {
      // refund: Option<RingRecipient>
      const refund = data.readUInt8(offset);
      offset += 1;
      if (refund === 1) skipRecipient();
      offset += 1; // spl_bump
    }
    if (!makes(kind)) {
      feeAt = offset;
      offset += 8; // relay_fee
    }
    if (k === "buy" || k === "sell") readRoute();
    const end = offset + 4 + data.readUInt32LE(offset);
    const payment = data.subarray(offset + 4, end);
    const after = data.length - end;
    // a creation's opening, then its payee: 1 holders, 3 its floor, 4 its loans, 2 + a key for its creator. a floor,
    // loans or creator coin can end on its extra fee
    const to = data[end + 6];
    const own = to === ring.FLOOR || to === ring.LOANS;
    const launch =
      after === 0 ||
      after === 6 ||
      (after === 7 && (to === ring.HOLDERS || own)) ||
      (after === 9 && own) ||
      ((after === 39 || after === 41) && to === ring.CREATOR);
    if ((after === 0 || (makes(kind) && launch)) && payment[0] === ring.RING_TRANSACT) return { payment, buy, feeAt, route };
  } catch {
    // past the end
  }
  throw new ApiError(400, "No payment in the instruction.");
}

// note (nullifier hex) -> held until. one send at a time per note
const held = new Map<string, number>();

type Accounts = { address: Address; role: AccountRole }[];

// sends once the node's preflight passes, a refusal there is thrown as the program's error. w/ `hashMiss` a blockhash
// the node hasn't seen yet returns false instead
async function sendOrRefuse(
  s: Service,
  signed: Transaction,
  preflightCommitment: "processed" | "confirmed",
  { hashMiss = false, kind }: { hashMiss?: boolean; kind?: Kind } = {},
) {
  try {
    await s.rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", preflightCommitment }).send();
    return true;
  } catch (e) {
    if (!isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)) throw e;
    if (hashMiss && isSolanaError(e.cause, SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND)) return false;
    throw refusal(e.context.logs ?? [], false, undefined, kind);
  }
}

// sends a member's creation, trade, exit or stake as the relayer. only rings_curve, only the relayer signing (+ a
// creation's new mint), only payments that cover what the relayer lays out, one send at a time per note, and only
// once the node's simulation passes so a refusal costs nothing. key-signed kinds go to keyRelay
export async function curveRelay(body: RelayBody) {
  const s = await curveService();
  curveKeepWarm();
  const data = base64Bytes(body.ix?.data, 1_600, "instruction");
  const kind = KINDS.find((k) => data.subarray(0, 8).toString("hex") === DISC[k]);
  if (!kind) throw new ApiError(400, "Not a curve creation, trade or exit.");
  if (makes(kind) && purseEmpty()) throw new ApiError(400, "New coins are paused for a little while. Nothing was spent, and trading works as usual.");
  const raw = body.ix?.accounts;
  // a pair trade names its pair's and its swap's accts too
  if (!Array.isArray(raw) || raw.length < 4 || raw.length > (paired(kind) ? 64 : 48)) throw new ApiError(400, "Bad accounts.");
  const accounts: Accounts = raw.map((a: { address?: unknown; role?: unknown }) => {
    if (typeof a?.address !== "string" || !isAddress(a.address) || ![0, 1, 2, 3].includes(a.role as number)) throw new ApiError(400, "Bad accounts.");
    return { address: address(a.address), role: a.role as AccountRole };
  });
  const relayerIndex = RELAYER_INDEX[solKind(kind)];
  if (accounts[relayerIndex]?.address !== s.relayer.address || accounts[relayerIndex].role !== AccountRole.WRITABLE_SIGNER) {
    throw new ApiError(400, "The relayer isn't where it signs.");
  }
  if (KEY_INDEX[solKind(kind)] !== undefined) return keyRelay(s, kind, accounts, data, body);
  let mint: KeyPairSigner | undefined;
  if (makes(kind)) {
    mint = await createKeyPairSignerFromPrivateKeyBytes(base64Bytes(body.mintSeed, 32, "mint key"));
    if (accounts[2]?.address !== mint.address || accounts[2].role !== AccountRole.WRITABLE_SIGNER) throw new ApiError(400, "Bad mint.");
  }
  // the payment names the relayer again as the pool's fee payer: it may sign there too, nobody else may
  for (const [i, a] of accounts.entries()) {
    const signs = a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER;
    if (signs && a.address !== s.relayer.address && !(mint && i === 2)) throw new ApiError(400, "Only the relayer signs.");
  }
  if (!accounts.some((a) => a.address === s.client.tree)) throw new ApiError(400, "Not a payment from the pool's tree.");

  const opens = kind === "exit_pair" ? await exitOpens(s, accounts) : undefined;
  const t = await checkPayment(s, kind, data, accounts, opens?.rent);
  const notes = holdNotes(t.nullifiers);
  // trades are answered once processed (the browser checks them again at "confirmed"), creations and exits once confirmed
  const f = tradeLike(kind) ? feed() : undefined;
  let sig: Signature | undefined;
  let early = false;
  try {
    const instructions: Instruction[] = [...(opens?.ixs ?? []), { programAddress: ring.CURVE, accounts, data }];
    // the pool's vault for a new mint, its first buy deposits into it (createCost counts the rent). create_and_buy
    // opens it itself
    if (mint && solKind(kind) === "create") instructions.push(await getCreateSplInterfaceInstructionAsync({ authority: s.relayer, mint: mint.address }));
    let lifetime: Lifetime | undefined;
    for (let tries = 0; !sig; tries++) {
      lifetime = await blockhash(s, tries > 0);
      const tx = compileUnsignedTransaction({
        feePayer: s.relayer.address,
        lifetime,
        instructions,
        setupInstructions: [],
        computeUnitLimit: paired(kind) ? PAIR_CU : CU,
      });
      const signed = await signTransaction([s.relayer.keyPair, ...(mint ? [mint.keyPair] : [])], tx);
      // the node simulates first (a trade on the state its minimum was read from), a refusal there sends nothing.
      // a node that hasn't seen the shared blockhash yet gets one more go w/ a fresh one
      if (!(await sendOrRefuse(s, signed, f ? "processed" : "confirmed", { hashMiss: tries === 0, kind }))) continue;
      sig = getSignatureFromTransaction(signed);
    }
    // last block height its blockhash allows. past it, one never seen never lands
    const until = Number(lifetime!.lastValidBlockHeight);
    const answer = await confirmRelayed(s, sig, until, f, kind);
    early = answer.at === "processed";
    return answer;
  } finally {
    // answered early its notes stay held till they expire: a node a block behind would still take a copy
    if (!early) for (const n of notes) held.delete(n);
    if (f && sig) f.waiters.delete(sig);
  }
}

// reads the payment of a creation, trade, exit or stake: one withdrawal from the pool that covers what the relayer
// lays out, or a 400 that says why not. a pair coin's hand in and exit pay their fee in the pair coin, `rent` = the
// token acct an exit opens for its wallet
async function checkPayment(s: Service, kind: Kind, data: Buffer, accounts: Accounts, rent = 0n) {
  const { payment, buy, feeAt, route } = paymentOf(kind, data);
  const pair = paired(kind) ? pairNamed(kind, accounts) : undefined;
  if (route && !pairs.viaPool(pair!, route, accounts)) throw new ApiError(400, MESSAGES.BadRoute);
  let t: ReturnType<typeof ring.readRingTransfer>;
  try {
    t = ring.readRingTransfer(payment);
  } catch {
    throw new ApiError(400, "The payment can't be read.");
  }
  // public transfers: 0 and 2 are deposits (from the signer, here the relayer), 1 and 3 withdrawals of SOL / tokens
  const [out] = t.transfers;
  if (t.transfers.length !== 1 || (out.kind !== 1 && out.kind !== 3)) throw new ApiError(400, "A relayed payment only makes one withdrawal from the pool.");
  if (kind === "stake" && out.kind !== 3) throw new ApiError(400, "A stake's payment brings its tokens.");
  if (solKind(kind) === "borrow" && out.kind !== 3) throw new ApiError(400, "A loan's payment brings the coins it locks.");
  const sol = out.kind === 1 ? out.amount : 0n;
  // a key-signed one sends the key's sig too
  const cost = (await ring.relayCost(s.client)) + (KEY_INDEX[solKind(kind)] === undefined ? 0n : SIGNATURE_FEE);
  if (makes(kind)) {
    if (sol < (await ring.createCost(s.client, paired(kind))) + s.rent0 + buy) throw new ApiError(400, "The payment doesn't cover the creation.");
  } else {
    // an exit to the relayer is a top-up from a Rings balance, the relayer gets all of it
    const fee = solKind(kind) === "exit" && accounts[1].address === s.relayer.address ? out.amount : data.readBigUInt64LE(feeAt);
    const proof = tradeLike(kind) ? proofFee() : 0n;
    const short = kind === "hand_in_pair" || kind === "exit_pair" ? fee < (await inPairNow(s, pair!, cost + proof + rent)) : fee < cost + proof;
    if (short) {
      // a trade that's short names the fee, so a page that read an older one pays it from then on
      if (proof) throw new ApiError(400, "The relay fee doesn't cover the network and proof fees.", { code: "ProofFee", proofFee: proof.toString() } satisfies RelayExtras);
      throw new ApiError(400, "The relay fee doesn't cover the network fees.");
    }
  }
  return t;
}

// ------------------------------------------------------------------ pairs ----

// the pair a pair coin's ix names, if this server trades it
function pairNamed(kind: Kind, accounts: Accounts): Pair {
  const pair = pairs.pairOn(env().network, accounts[PAIR_MINT_INDEX[kind]!]?.address ?? "");
  if (!pair) throw new ApiError(400, "This coin's pair isn't traded here.");
  return pair;
}

// each pair's pool as last read, again after 10 s
const swapPools = new Map<string, { at: number; read: Promise<SwapPool> }>();

// lamports in the pair coin at what its pool trades at now. what a fee paid in it has to cover
async function inPairNow(s: Service, pair: Pair, lamports: bigint) {
  let p = swapPools.get(pair.pool);
  if (!p || Date.now() - p.at > 10_000) {
    const read = pairs.readPool(s.rpc, pair);
    const got = { at: Date.now(), read };
    swapPools.set(pair.pool, got);
    read.catch(() => {
      if (swapPools.get(pair.pool) === got) swapPools.delete(pair.pool);
    });
    p = got;
  }
  try {
    return pairs.inPair(await p.read, pair.mint, lamports);
  } catch {
    throw new ApiError(503, "The pair's pool can't be read right now. Nothing was spent: try again in a moment.");
  }
}

let tokenRentRead: Promise<bigint> | undefined;
const tokenRent = (s: Service) =>
  (tokenRentRead ??= s.rpc
    .getMinimumBalanceForRentExemption(165n)
    .send()
    .then(BigInt, (e) => {
      tokenRentRead = undefined;
      throw e;
    }));

// what exit_pair needs open before it, the relayer opens them: the exit vault's token acct (it closes in the exit, its
// rent comes back) and the wallet's if there's none yet, whose rent the relay fee pays
async function exitOpens(s: Service, accounts: Accounts) {
  if (accounts.length < 10) throw new ApiError(400, "Bad accounts.");
  const [to, mint, toTokens] = [accounts[1].address, accounts[4].address, accounts[6].address];
  const vault = await ring.exitVault(to);
  if (accounts[5].address !== (await ring.tokenAccount(vault, mint))) throw new ApiError(400, "Bad accounts.");
  const ixs = [await ring.openTokenAccountIx(s.relayer.address, vault, mint)];
  const there = (await s.rpc.getAccountInfo(toTokens, { encoding: "base64", commitment: "confirmed" }).send(timeout(5_000))).value;
  if (there) return { ixs, rent: 0n };
  if (toTokens !== (await ring.tokenAccount(to, mint))) throw new ApiError(400, "The wallet's token account isn't there.");
  ixs.push(await ring.openTokenAccountIx(s.relayer.address, to, mint));
  return { ixs, rent: await tokenRent(s) };
}

// pair mint -> its settings on chain (lib.rs PairConfig), for the pairs this server trades
type PairBook = { at: number; configs: Map<string, PairConfig>; reading?: Promise<void> };
const pairBook = (): PairBook => (slots.__ringsCurvePairs ??= { at: 0, configs: new Map() });

// reads them at start and again once 10 min are past. never throws, a pair it couldn't read waits for the next go
function readPairs(rpc: Service["rpc"]): Promise<void> {
  const book = pairBook();
  if (book.reading) return book.reading;
  if (Date.now() - book.at < 600_000) return Promise.resolve();
  book.at = Date.now();
  book.reading = (async () => {
    const list = pairs.pairsOn(env().network);
    if (!list.length) return;
    const where = await Promise.all(list.map((p) => ring.pairAddress(p.mint)));
    const got = (await rpc.getMultipleAccounts(where, { encoding: "base64", commitment: "confirmed" }).send(timeout(10_000))).value;
    for (const [i, v] of got.entries()) if (v?.owner === ring.CURVE) book.configs.set(list[i].mint, ring.readPair(Buffer.from(v.data[0], "base64")));
    built = undefined;
  })()
    .catch((e) => {
      book.at = 0;
      warnEvery("curve:pairs", 600_000, `curve: the pairs' settings can't be read: ${(e as Error).message}`);
    })
    .finally(() => {
      book.reading = undefined;
    });
  return book.reading;
}

// holds a payment's notes for 2 min, or a 409 if a send holds one of them already. returns them as hex
function holdNotes(nullifiers: ring.RingTransfer["nullifiers"]) {
  const notes = nullifiers.map((n) => Buffer.from(n).toString("hex"));
  const now = Date.now();
  for (const [k, until] of held) if (until < now) held.delete(k);
  if (notes.some((n) => held.has(n))) throw new ApiError(409, "This payment is already being sent.");
  for (const n of notes) held.set(n, now + 120_000);
  return notes;
}

// waits a minute at most for a relayed tx, what the feed hears racing a status poll. a trade is answered as soon as
// the feed hears it went through (at "processed"), the rest once confirmed. feed up: the poll is just its fallback,
// from 1 s after sending, every 500 ms. own loop, not untilConfirmed: poll times follow this race's ticks
async function confirmRelayed(s: Service, sig: Signature, until: number, f: Feed | undefined, kind: Kind) {
  let heard = f && heardOf(f, sig);
  const sentAt = Date.now();
  let polledAt = f?.live ? sentAt + 500 : sentAt;
  let poll: Promise<{ st: Status | null }> | undefined;
  for (;;) {
    const waited = Date.now() - sentAt;
    if (waited > 60_000) throw notConfirmed(sig, until);
    const every = heard && f?.live ? 500 : waited < 4_000 ? 100 : 500;
    if (!poll && Date.now() - polledAt >= every) {
      polledAt = Date.now();
      poll = statusOf(s, sig).then((st) => ({ st }));
    }
    const tick = sleep(waited < 4_000 ? 100 : 500);
    // a poll in flight never holds back what the feed hears
    const got = await Promise.race([tick, ...(heard ? [heard.then((seen) => ({ seen }))] : []), ...(poll ? [poll] : [])]);
    if (got && "seen" in got) {
      if (!got.seen.err) {
        // history is read at "confirmed", synced once this one should be
        setTimeout(() => void curveSync(true).catch(() => {}), 1_500);
        return { sig, slot: got.seen.slot, logs: got.seen.logs, at: "processed" as const, until };
      }
      // a failure waits for "confirmed", it may still succeed in another fork
      heard = undefined;
      continue;
    }
    if (!got) continue;
    poll = undefined;
    const st = got.st;
    if (settled(st)) return await landedAnswer(s, sig, st, until, kind);
  }
}

// stake/refill payout records, each a whole RingRecipient (lib.rs), chained so that `head` heads them
function recordsOf(v: unknown, head: Uint8Array): Buffer[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_RECORDS) throw new ApiError(400, MESSAGES.BadRecord);
  const records = v.map((r) => {
    const b = base64Bytes(r, 1_024, "payout record");
    let end = -1;
    try {
      end = pastRecipient(b, 0);
    } catch {
      // cut short
    }
    if (end !== b.length) throw new ApiError(400, MESSAGES.BadRecord);
    return b;
  });
  if (!Buffer.from(ring.payoutChain(records)[0]).equals(Buffer.from(head))) throw new ApiError(400, MESSAGES.BadRecord);
  return records;
}

// a new stake's address (account 3) + its payout records. its key is account 4, their head sits in `data`
async function stakeRecords(accounts: Accounts, data: Buffer, body: RelayBody) {
  const stake = await ring.stakeAddress(accounts[1].address, accounts[4].address);
  if (accounts[3]?.address !== stake) throw new ApiError(400, "Bad stake account.");
  return { stake, records: recordsOf(body.records, data.subarray(8, 40)) };
}

// keeps a new stake's records once a node took it (a refusal, eg for a stake that's already open, changes none).
// never throws: the stake is on its way and its page makes new records when they're missing
function keepRecords({ stake, records }: Awaited<ReturnType<typeof stakeRecords>>) {
  try {
    addChain(stake, 0, records);
  } catch (e) {
    console.error(`curve: the payout records of stake ${stake} couldn't be kept:`, (e as Error).message);
  }
}

type Status = NonNullable<Awaited<ReturnType<typeof statusOf>>>;
const settled = (st: Status | null | undefined): st is Status => st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized";
const notConfirmed = (sig: Signature, until: number) =>
  new ApiError(504, "Sent, but not confirmed in a minute. Check again before resending.", { sig, until } satisfies RelayExtras);

// reads `status` till it's confirmed. `wait(asked)` runs before each read, sleeps however the caller wants and returns
// false to give up (-> undefined)
export async function untilConfirmed(status: () => Promise<Status | null | undefined>, wait: (asked: number) => Promise<boolean>) {
  for (let asked = 0; await wait(asked); asked++) {
    const st = await status();
    if (settled(st)) return st;
  }
  return undefined;
}

// the answer for a confirmed sig (+ a history sync), or the program's refusal if it failed. logs null = landed but not
// served yet, the browser asks its own node then
async function landedAnswer(s: Service, sig: Signature, st: Status, until: number, kind?: Kind) {
  const logs = await logsOf(s, sig);
  if (st.err) throw refusal(logs ?? [], true, sig, kind);
  void curveSync(true).catch(() => {});
  return { sig, slot: Number(st.slot), logs, at: "confirmed" as const, until };
}

// a minute at most: 250 ms between reads for the first 4 s, 500 after
async function waitConfirmed(s: Service, sig: Signature, until: number, kind?: Kind) {
  const sentAt = Date.now();
  const st = await untilConfirmed(
    () => statusOf(s, sig),
    async (asked) => {
      if (asked && Date.now() - sentAt > 60_000) return false;
      await sleep(Date.now() - sentAt < 4_000 ? 250 : 500);
      return true;
    },
  );
  if (!st) throw notConfirmed(sig, until);
  return landedAnswer(s, sig, st, until, kind);
}

// the relay fee at the end of an ix, past its `records` ring records (unstake has 2, a pair coin's 3, + its pool vault
// bump)
function feeAfterRecords(data: Buffer, records: number) {
  try {
    let offset = 8;
    for (let i = 0; i < records; i++) offset = pastRecipient(data, offset);
    if (records > 1) offset += 1; // spl_bump
    if (offset + 8 === data.length) return data.readBigUInt64LE(offset);
  } catch {
    // past the end
  }
  throw new ApiError(400, "Bad instruction.");
}

// sends a stake, refill, unstake, creator claim, borrow or repay that a stake's, creator's or loan's key signed.
// ring.keySignedTx compiles it in the browser, here it's compiled again and the relayer's sig added. sent once, on the
// blockhash it signed: one the node doesn't know yet comes back w/ code "Blockhash" so the browser signs again. a
// stake's sends go one at a time with its payouts, which is why a refill names the payout its records start at. an
// unstake pays its fee out of the SOL the stake was opened with, a borrow and a repay out of the loan's. a pair coin's
// creator claim pays it in the pair coin
async function keyRelay(s: Service, kind: Kind, accounts: Accounts, data: Buffer, body: RelayBody) {
  const keyIndex = KEY_INDEX[solKind(kind)]!;
  const key = accounts[keyIndex]?.address;
  if (!key || accounts[keyIndex].role !== AccountRole.READONLY_SIGNER || key === s.relayer.address) throw new ApiError(400, "The key isn't where it signs.");
  for (const [i, a] of accounts.entries()) {
    const signs = a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER;
    if (signs && i !== keyIndex && a.address !== s.relayer.address) throw new ApiError(400, "Only the relayer and the key sign.");
  }
  const keySigned = body.signed;
  const hash = keySigned?.blockhash;
  const height = keySigned?.lastValidBlockHeight;
  const signature = base64Bytes(keySigned?.signature, 64, "signature");
  if (signature.length !== 64 || typeof hash !== "string" || !isBlockhash(hash) || typeof height !== "string" || !/^\d{1,19}$/.test(height)) {
    throw new ApiError(400, "Bad signature.");
  }
  const tx = ring.keySignedTx({ programAddress: ring.CURVE, accounts, data }, s.relayer.address, { blockhash: hash, lastValidBlockHeight: BigInt(height) });
  if (!ring.keySigned(tx, key, signature)) throw new ApiError(400, "The key's signature doesn't match.");

  // took: runs once a node took it
  const send = async (sent: { sig?: Signature }, took?: () => void) => {
    const signed = await signTransaction([s.relayer.keyPair], { ...tx, signatures: { ...tx.signatures, [key]: signature as unknown as SignatureBytes } });
    if (!(await sendOrRefuse(s, signed, "confirmed", { hashMiss: true, kind }))) throw new ApiError(400, "Sign it again.", { code: "Blockhash" } satisfies RelayExtras);
    sent.sig = getSignatureFromTransaction(signed);
    took?.();
    return waitConfirmed(s, sent.sig, Number(height), kind);
  };
  const short = () => new ApiError(400, "The relay fee doesn't cover the network fees.");

  // a stake, borrow or repay brings the holder's payment too, checked like any other. its notes stay held until it's
  // answered. a new stake's payout records are kept once a node took it
  if (kind === "stake" || solKind(kind) === "borrow" || solKind(kind) === "repay") {
    if (!accounts.some((a) => a.address === s.client.tree)) throw new ApiError(400, "Not a payment from the pool's tree.");
    const t = await checkPayment(s, kind, data, accounts);
    const opened = kind === "stake" ? await stakeRecords(accounts, data, body) : undefined;
    const notes = holdNotes(t.nullifiers);
    try {
      return await withLock(accounts[kind === "stake" ? 3 : 4].address, () => send({}, opened && (() => keepRecords(opened))));
    } finally {
      for (const n of notes) held.delete(n);
    }
  }
  if (kind === "claim_creator" || kind === "claim_creator_pair") {
    const least = kind === "claim_creator" ? KEY_SEND_FEE : await inPairNow(s, pairNamed(kind, accounts), KEY_SEND_FEE);
    if (feeAfterRecords(data, 1) < least) throw short();
    return withLock(accounts[0].address, () => send({}));
  }
  const stake = accounts[kind === "refill" ? 0 : 4].address;
  if (kind === "refill") {
    if (data.length !== 48) throw new ApiError(400, "Bad instruction.");
    if (data.readBigUInt64LE(40) < KEY_SEND_FEE) throw short();
    const from = body.from;
    if (typeof from !== "number" || !Number.isInteger(from) || from < 0 || from > 0xffff_ffff) throw new ApiError(400, MESSAGES.BadRecord);
    const records = recordsOf(body.records, data.subarray(8, 40));
    if (records.length < REFILL_UNDER) throw new ApiError(400, "Too few payout records.");
    const rent = await ring.stakeRent(s.client);
    return withLock(stake, async () => {
      const st = await fetchStake(s, stake);
      if (!st || st.key !== key) throw new ApiError(400, "This stake has ended.");
      if (st.payouts !== from) throw new ApiError(409, "A payout landed meanwhile: try again.", { code: "Moved" } satisfies RelayExtras);
      // past what the stake keeps for it the fee is owed, up to the program's limit (lib.rs refill)
      const owes = data.readBigUInt64LE(40) - (st.lamports - rent);
      if (owes > 0n && st.fee_due + owes > ring.MAX_PAYOUT_FEE) throw new ApiError(400, MESSAGES.EarnFirst, { code: "EarnFirst" } satisfies RelayExtras);
      if ((recordFor(stake, st)?.left ?? 0) >= REFILL_UNDER) throw new ApiError(400, "This stake's payout records aren't running low yet.");
      const drop = addChain(stake, from, records);
      const sent: { sig?: Signature } = {};
      try {
        return await send(sent);
      } catch (e) {
        if (!sent.sig) drop();
        throw e;
      }
    });
  }
  // a pair coin's unstake still pays its fee in SOL
  if (feeAfterRecords(data, kind === "unstake_pair" ? 3 : 2) < KEY_SEND_FEE) throw short();
  return withLock(stake, async () => {
    const st = await fetchStake(s, stake);
    if (!st || st.key !== key) throw new ApiError(400, "This stake has ended.");
    return send({});
  });
}

// ---------------------------------------------------------------- feed ----

// `idle`: its whole logs don't have the curve in them, so they aren't kept (a failed one's neither)
type Heard = { slot: number; err: unknown; logs: readonly string[]; idle: boolean; at: number };
// `since`: when it last came up
type Feed = { live: boolean; since: number; heard: Map<string, Heard>; waiters: Map<string, (h: Heard) => void> };
const HEARD = 5_000; // max remembered, each for 2 min
const RUNS = `Program ${ring.CURVE} invoke`;

// the curve's txs as the node processes them (logsSubscribe at "processed" on one websocket kept open): a trade's
// logs before "confirmed", which getTransaction can't serve. reconnects by itself, sooner after a connection that held,
// and while it's down relays poll. the first block a tx is heard in counts
function feed(): Feed {
  if (slots.__ringsCurveFeed) return slots.__ringsCurveFeed;
  const f: Feed = { live: false, since: 0, heard: new Map(), waiters: new Map() };
  slots.__ringsCurveFeed = f;
  const url = env().rpcUrl.replace(/^http/, "ws");
  void (async () => {
    for (let pause = 1_000; ; ) {
      const stop = new AbortController();
      let up = false;
      try {
        const notes = await createSolanaRpcSubscriptions(url)
          .logsNotifications({ mentions: [ring.CURVE] }, { commitment: "processed" })
          .subscribe({ abortSignal: stop.signal });
        up = true;
        f.live = true;
        f.since = Date.now();
        for await (const n of notes) {
          const sig = n.value.signature;
          if (f.heard.has(sig)) continue;
          const err = n.value.err;
          const logs = n.value.logs ?? [];
          const idle = !err && logs.length > 0 && !logs.includes("Log truncated") && !logs.some((l) => l.startsWith(RUNS));
          const entry = { slot: Number(n.context.slot), err, logs: idle || err ? [] : logs, idle, at: Date.now() };
          f.heard.set(sig, entry);
          f.waiters.get(sig)?.(entry);
          f.waiters.delete(sig);
          for (const [k, v] of f.heard) {
            if (entry.at - v.at < 120_000 && f.heard.size <= HEARD) break;
            f.heard.delete(k);
          }
        }
      } catch {
        // dropped, reconnects below
      } finally {
        f.live = false;
        stop.abort();
      }
      pause = up ? 1_000 : Math.min(pause * 2, 30_000);
      await sleep(pause);
    }
  })();
  return f;
}

// first time the feed hears `sig`, maybe already
function heardOf(f: Feed, sig: string): Promise<Heard> {
  return new Promise((resolve) => {
    const h = f.heard.get(sig);
    if (h) return resolve(h);
    f.waiters.set(sig, resolve);
  });
}

type Lifetime = { blockhash: Blockhash; lastValidBlockHeight: bigint };
const recent: { value?: Lifetime; at: number; next?: Promise<Lifetime> } = { at: 0 };

function fetchBlockhash(s: Service): Promise<Lifetime> {
  recent.next ??= s.rpc
    .getLatestBlockhash({ commitment: "confirmed" })
    .send(timeout(5_000))
    .then(
      (r) => {
        Object.assign(recent, { value: r.value, at: Date.now(), next: undefined });
        return r.value;
      },
      (e) => {
        recent.next = undefined;
        throw e;
      },
    );
  return recent.next;
}

// one blockhash for every send within 20 s (a tx has about a minute on it), past 5 s the next one is fetched
async function blockhash(s: Service, fresh: boolean): Promise<Lifetime> {
  const age = Date.now() - recent.at;
  if (fresh || !recent.value || age > 20_000) return fetchBlockhash(s);
  if (age > 5_000) void fetchBlockhash(s).catch(() => {});
  return recent.value;
}

// null when the node has none or doesnt answer in 5 s, the tx is out either way
function statusOf(s: Service, sig: Signature) {
  return s.rpc
    .getSignatureStatuses([sig])
    .send(timeout(5_000))
    .then((r) => r.value[0], () => null);
}

const warm = { until: 0, running: false };

// for the next minute (someone may trade): feed up and a blockhash never older than 5 s, so a send waits on neither.
// every relay and every coin page poll calls it
export function curveKeepWarm() {
  warm.until = Date.now() + 60_000;
  if (warm.running) return;
  warm.running = true;
  void (async () => {
    try {
      const s = await curveService();
      feed();
      while (Date.now() < warm.until) {
        if (Date.now() - recent.at > 5_000) await fetchBlockhash(s).catch(() => {});
        await sleep(5_000);
      }
    } finally {
      warm.running = false;
    }
  })().catch(() => {});
}

// a confirmed tx's logs, null after 10 s (the node asked may not have stored it yet)
async function logsOf(s: Service, sig: Signature): Promise<readonly string[] | null> {
  for (const end = Date.now() + 10_000; ; ) {
    const got = await s.rpc
      .getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" })
      .send(timeout(5_000))
      .catch(() => null);
    if (got?.meta?.logMessages?.length) return got.meta.logMessages;
    if (Date.now() > end) return null;
    await sleep(150);
  }
}

// the program's error code from the logs, as a refusal the member can read. `onChain`: it failed in a block, not in
// the node's simulation
function refusal(logs: readonly string[], onChain: boolean, sig?: string, kind?: Kind) {
  const code = logs.map((l) => /Error Code: (\w+)/.exec(l)?.[1]).find(Boolean) ?? "";
  // refused before any program ran, w/ the fee wallet nearly empty
  const dry = !onChain && !logs.length && purseEmpty();
  const why = onChain ? "The transaction failed on chain. Nothing was spent." : "The network refused this. Nothing was spent.";
  const message = (kind && WORDING[solKind(kind)]?.[code]) ?? MESSAGES[code] ?? (dry ? "Rings' wallet for network fees is empty. Nothing was spent: try again later." : why);
  return new ApiError(onChain ? 409 : 400, message, { code, landed: onChain, ...(sig ? { sig } : {}), logs: logs.slice(-12) } satisfies RelayExtras);
}

// ---------------------------------------------------------------- history ----

// read from its file once
const history = () =>
  (slots.__ringsCurveLog ??= openLog(curveDataDir(), env().network).catch((e) => {
    slots.__ringsCurveLog = undefined;
    throw e;
  }));

// one sync at a time, none within 3 s of the last one's start unless `force`, or 30 s while the feed is up and heard
// nothing the history lacks (a listing costs 10 credits). each one ends w/ restartBoosts, gone through or not
export async function curveSync(force = false): Promise<void> {
  const s = await curveService();
  void readPairs(s.rpc);
  const log = await history();
  if (log.syncing) return log.syncing;
  if (!force && Date.now() - log.triedAt < (nothingNew(log) ? 30_000 : 3_000)) return;
  log.triedAt = Date.now();
  log.syncing = syncLog(log, s.rpc, heardIdle).finally(() => {
    log.syncing = undefined;
    restartBoosts(log);
  });
  return log.syncing;
}

// the feed heard `sig` in that same block w/o the curve in its logs
function heardIdle(sig: string, slot: number) {
  const heard = slots.__ringsCurveFeed?.heard.get(sig);
  return !!heard?.idle && heard.slot === slot;
}

// last sync went through, nothing listed is due, and the feed (up since before it) heard of nothing else
function nothingNew(log: CurveLog) {
  const f = slots.__ringsCurveFeed;
  if (!f?.live || log.syncedAt < log.triedAt || log.syncedAt < f.since + 2_000) return false;
  const now = Date.now();
  for (const w of log.waiting.values()) if (w.at <= now) return false;
  for (const [sig, x] of f.heard) if (!x.err && !x.idle && now - x.at < 60_000 && !log.known.has(sig) && !log.waiting.has(sig)) return false;
  return true;
}

// the history for a page: in step w/ the chain if that's done within 2 s, else as it stands, so a slow or down node
// holds nobody up. while it's read for the first time a page waits 20 s and is told to ask again
async function syncedHistory(): Promise<CurveLog> {
  if (!curveOn()) off();
  const log = await history();
  const began = log.syncing ? log.triedAt : Date.now();
  const synced = curveSync().catch((e) => warnEvery("curve:sync", 600_000, `curve: the history isn't in step with the chain: ${(e as Error).message}`));
  await Promise.race([synced, sleep(Math.max(0, began + (log.filling ? 20_000 : 2_000) - Date.now()))]);
  if (log.filling) throw new ApiError(503, "The curve's history is still being read. Try again in a moment.", {}, { "retry-after": "5" });
  return log;
}

// same JSON for everyone so serving it says nothing of whose notes are whose: where a page starts (headOf) or the
// records from number `from` on
export async function curveHistory(from?: number) {
  const log = await syncedHistory();
  return from === undefined ? headOf(log) : pageOf(log, from);
}

// a full block, gzipped
export async function curveHistoryBlock(name: string) {
  if (!curveOn()) off();
  return blockOf(await history(), name);
}

// -------------------------------------------------------------- redirects ----
// read by curveRedirect.ts for coins whose rewards go to someone else

// a landed tx's logs, null if the node doesn't serve them within 10 s
export const curveLogs = async (sig: string) => logsOf(await curveService(), sig as Signature);

// creator key by mint for coins whose rewards go to one, closed coins left out
export async function curveCreatorKeys(): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  for (const r of (await syncedHistory()).board) {
    if (r.rewards && Number(r.rewards.kind) === ring.CREATOR) keys.set(r.rewards.mint, r.rewards.key);
    if (r.closed) keys.delete(r.closed.mint);
  }
  return keys;
}

// every record, oldest first: what a ring is rebuilt from
export async function curveRecords(): Promise<ring.HistoryRecord[]> {
  const log = await syncedHistory();
  const out: ring.HistoryRecord[] = [];
  for (let from = 0; ; ) {
    const page = JSON.parse(await pageOf(log, from)) as { next: number; total: number; records: ring.HistoryRecord[] };
    out.push(...page.records);
    if (page.next >= page.total || page.next === from) return out;
    from = page.next;
  }
}

// each coin's curve account as the node holds it now, 100 per call
async function* curveAccountsOf(s: Service, coins: Curve[]) {
  for (let i = 0; i < coins.length; i += 100) {
    const part = coins.slice(i, i + 100);
    const got = (await s.rpc.getMultipleAccounts(part.map((c) => c.curve), { encoding: "base64", commitment: "confirmed" }).send(timeout(10_000))).value;
    for (const [j, v] of got.entries()) yield { c: part[j], v };
  }
}

// these coins' rewards as their curve accounts hold them now, by mint, w/ a pair coin's pair mint (its rewards are in
// that coin). no rewards or no account = left out
export async function curveRewardsOf(mints: string[]): Promise<Map<string, NonNullable<ring.Reserves["rewards"]> & { pair?: Address }>> {
  const s = await curveService();
  const out = new Map<string, NonNullable<ring.Reserves["rewards"]> & { pair?: Address }>();
  const accounts = await Promise.all(mints.map((m) => ring.curveAccounts(address(m))));
  for await (const { c, v } of curveAccountsOf(s, accounts)) {
    const r = v && v.owner === ring.CURVE ? ring.readCurve(Buffer.from(v.data[0], "base64")) : undefined;
    if (r?.rewards) out.set(c.mint, { ...r.rewards, ...(r.pair ? { pair: r.pair.mint } : {}) });
  }
  return out;
}

// lamports' worth of a pair's coin at what its pool trades at now
export const curveInPair = async (pair: Pair, lamports: bigint) => inPairNow(await curveService(), pair, lamports);

// ------------------------------------------------------------------ boost ----

const boostSol = () => (env().network === "devnet" ? ring.DEVNET_BOOST_SOL : ring.BOOST_SOL);
// what a pool last read: `spent` of its boost of `total` (the platform's part counted once it's over) and the tokens
// left. a pair coin's in its pair coin
type Pool = { spent: bigint; supply: bigint; total: bigint };
const boosts = () => (slots.__ringsCurveBoosts ??= { sending: new Set(), pools: new Map() });

// sends a migrated coin's boosts untill its pool has had them all, the first at once and the rest ~6 s apart: small
// enough to move the price ~1% each, so few trades meet more than their slippage. the program sets what each one
// spends by the clock, so a failed one only makes the next bigger (anyone else's count too). after ten failures in a
// row it tries once a minute
function boostCoin(mint: string) {
  const { sending, pools } = boosts();
  if (sending.has(mint)) return;
  sending.add(mint);
  void (async () => {
    const s = await curveService();
    const c = await ring.curveAccounts(address(mint));
    for (let n = 0, failed = 0; ; n++) {
      try {
        const [curve, token] = (await s.rpc.getMultipleAccounts([c.curve, c.mint], { encoding: "base64", commitment: "confirmed" }).send(timeout(5_000))).value;
        if (!curve || !token) return;
        const r = ring.readCurve(Buffer.from(curve.data[0], "base64"));
        // the node can be behind the the block the curve filled in
        if (!r.bonded) throw new Error("its curve isn't full yet");
        const total = r.pair?.boost ?? boostSol();
        pools.set(mint, { spent: r.base_sol, supply: Buffer.from(token.data[0], "base64").readBigUInt64LE(36), total });
        if (r.base_sol >= total) return;
        // each w/ a limit of its own: two alike on one blockhash are one tx and the second gets refused
        const tx = compileUnsignedTransaction({
          feePayer: s.relayer.address, lifetime: await blockhash(s, false), instructions: [ring.boostIx(c)], setupInstructions: [], computeUnitLimit: BOOST_CU + (n % 1_000),
        });
        const signed = await signTransaction([s.relayer.keyPair], tx);
        await s.rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", preflightCommitment: "confirmed" }).send(timeout(5_000));
        failed = 0;
      } catch (e) {
        failed++;
        if (failed === 10) console.error(`curve: the boost of ${mint} keeps failing, tried once a minute from now on:`, (e as Error).message);
      }
      await sleep(failed < 10 ? 5_500 + Math.random() * 1_000 : 60_000);
    }
  })()
    .catch(() => {})
    .finally(() => sending.delete(mint));
}

// (re)starts every boost the history shows isn't over, boostCoin skips a coin that's sending already. runs after
// each sync, so any read of the history, a landed relay or resumeBoosts can start the sends
function restartBoosts(log: CurveLog) {
  for (const coin of coinsNow(log).values()) if (coin.boost && !coin.boost.over) boostCoin(coin.mint);
}

// at start-up: a boost left halfway goes on w/o waiting for a visitor. the first sync's restartBoosts does it
export async function resumeBoosts() {
  for (let tries = 0; curveOn() && tries < 10; tries++) {
    try {
      return await curveSync(true);
    } catch {
      await sleep(30_000);
    }
  }
}

// ----------------------------------------------------------------- stakes ----

// a run of a stake's payout records (base64), the first one for payout number `from`
type Chain = { from: number; records: string[] };
const stakesDir = () => join(curveDataDir(), `stakes-${env().network}`);
const chainsFile = (stake: string) => join(stakesDir(), `${stake}.json`);
const STAKE_DISC = createHash("sha256").update("account:Stake").digest().subarray(0, 8);

function chainsOf(stake: string): Chain[] {
  try {
    return JSON.parse(readFileSync(chainsFile(stake), "utf8"));
  } catch {
    return [];
  }
}

function saveChains(stake: string, chains: Chain[]) {
  mkdirSync(stakesDir(), { recursive: true });
  const f = chainsFile(stake);
  if (!chains.length) {
    if (existsSync(f)) unlinkSync(f);
    return;
  }
  writeFileSync(`${f}.tmp`, JSON.stringify(chains));
  renameSync(`${f}.tmp`, f);
}

// keeps a stake's records from payout `from` on, next to the 7 newest runs it has. returns an undo
function addChain(stake: string, from: number, records: Buffer[]) {
  const before = chainsOf(stake);
  saveChains(stake, [{ from, records: records.map((r) => r.toString("base64")) }, ...before].slice(0, 8));
  stakes().at = 0;
  return () => saveChains(stake, before);
}

// the record `st`'s next payout goes to + the hash of the ones after it, from the kept run its head heads. `left`
// counts it and those after it
function recordFor(stake: string, st: StakeAccount) {
  for (const c of chainsOf(stake)) {
    const i = st.payouts - c.from;
    if (i < 0 || i >= c.records.length) continue;
    const records = c.records.slice(i).map((r) => Buffer.from(r, "base64"));
    const hashes = ring.payoutChain(records);
    if (Buffer.from(hashes[0]).equals(Buffer.from(st.head))) return { record: records[0], next: hashes[1], left: records.length };
  }
  return undefined;
}

// runs `f` once whatever else holds `key` is done: a stake's payouts, refills and end go one at a time
function withLock<T>(key: string, f: () => Promise<T>): Promise<T> {
  const locks = (slots.__ringsCurveLocks ??= new Map());
  const run = (locks.get(key) ?? Promise.resolve()).then(f);
  const done = run.then(() => {}, () => {});
  locks.set(key, done);
  void done.then(() => {
    if (locks.get(key) === done) locks.delete(key);
  });
  return run;
}

async function fetchStake(s: Service, stake: Address): Promise<(StakeAccount & { lamports: bigint }) | null> {
  const v = (await s.rpc.getAccountInfo(stake, { encoding: "base64", commitment: "confirmed" }).send(timeout(10_000))).value;
  const d = v && Buffer.from(v.data[0], "base64");
  if (!d || v.owner !== ring.CURVE || d.length !== ring.STAKE_LEN || !d.subarray(0, 8).equals(STAKE_DISC)) return null;
  return { ...ring.readStake(d), lamports: BigInt(v.lamports) };
}

type StakeRow = { stake: Address; st: StakeAccount };
// `at`: when the rows were read. `left`: payout records each stake has left here
type StakeCache = { at: number; rows: StakeRow[]; left: Record<string, number>; reading?: Promise<StakeRow[]> };
const stakes = () => (slots.__ringsCurveStakes ??= { at: 0, rows: [], left: {} });

// every stake on the curve + how many payout records each has left here. read again once a minute is past or `fresh`
async function stakeRows(s: Service, fresh = false): Promise<StakeRow[]> {
  const c = stakes();
  if (!fresh && Date.now() - c.at < 60_000) return c.rows;
  c.reading ??= s.rpc
    .getProgramAccounts(ring.CURVE, { encoding: "base64", commitment: "confirmed", filters: [{ dataSize: BigInt(ring.STAKE_LEN) }] })
    .send(timeout(20_000))
    .then((got) => {
      const rows = got
        .map((a) => ({ stake: a.pubkey, d: Buffer.from(a.account.data[0], "base64") }))
        .filter(({ d }) => d.subarray(0, 8).equals(STAKE_DISC))
        .map(({ stake, d }) => ({ stake, st: ring.readStake(d) }));
      Object.assign(c, { rows, at: Date.now(), left: Object.fromEntries(rows.map(({ stake, st }) => [stake, recordFor(stake, st)?.left ?? 0])) });
      return rows;
    })
    .finally(() => {
      c.reading = undefined;
    });
  return c.reading;
}

// payout records left per stake account, the same list for everyone
export async function curveStakesLeft() {
  await stakeRows(await curveService());
  return { left: stakes().left };
}

// ---------------------------------------------------------------- payouts ----

// pays every stake what it earned once per round (ring.WINDOW): a 20th of a round past its start (the chain's clock
// can lag this one's) and a third past it for any the first pass missed. the program checks it all again, and a payout
// it'd refuse is refused in simulation, which costs nothing
function payoutBot() {
  if (slots.__ringsCurvePayouts) return;
  slots.__ringsCurvePayouts = true;
  void (async () => {
    for (;;) {
      const now = Date.now();
      const w = ring.WINDOW * 1000;
      const start = now - (now % w);
      const next = [start + w / 20, start + w / 3, start + w + w / 20].find((t) => t > now)!;
      await sleep(next - now);
      await payoutRound().catch((e) => console.error("curve: payouts:", (e as Error).message));
    }
  })();
}

// a coin whose stakes get paid: its least payout and the fee each one pays, a pair coin's in its pair coin
type Payee = { c: Curve; rewards: NonNullable<ring.Reserves["rewards"]>; min: bigint; fee: bigint; pair?: Pair };

// one pass. a stake is skipped once paid this round, or while what it's owed is under the payout minimum or doesn't
// cover the payout's fee + what the stake owes the relayer (a pair coin's stake pays that in SOL)
async function payoutRound() {
  const s = await curveService();
  void readPairs(s.rpc);
  const rows = await stakeRows(s, true);
  const now = nowSeconds();
  const end = ring.windowEnd(now);
  const coins = new Map<string, Payee>();
  const mints = [...new Set(rows.map((r) => r.st.mint))];
  const accounts = await Promise.all(mints.map((m) => ring.curveAccounts(m)));
  // nb: unlike curveRewardsOf this doesn't check the account's owner
  for await (const { c, v } of curveAccountsOf(s, accounts)) {
    const r = v && ring.readCurve(Buffer.from(v.data[0], "base64"));
    if (!r || !r.rewards) continue;
    if (!r.pair) {
      coins.set(c.mint, { c, rewards: r.rewards, min: ring.PAYOUT_MIN, fee: PAYOUT_FEE });
      continue;
    }
    // left for later: a pair this server doesn't trade, or whose settings or pool it can't read now
    const pair = pairs.pairOn(env().network, r.pair.mint);
    const config = pair && pairBook().configs.get(pair.mint);
    const fee = config && (await inPairNow(s, pair, PAYOUT_FEE).catch(() => undefined));
    if (!pair || !config || fee === undefined) continue;
    // over the pair's cap the relayer takes the cap
    const capped = fee < config.maxPayoutFee ? fee : config.maxPayoutFee;
    coins.set(c.mint, { c: await ring.curveAccounts(c.mint, pair.mint), rewards: r.rewards, min: config.payoutMin, fee: capped, pair });
  }
  for (const { stake, st } of rows) {
    const coin = coins.get(st.mint);
    if (!coin || st.paid_window >= end) continue;
    const owed = ring.stakeOwed(st, coin.rewards, now);
    if (owed < coin.min || owed <= coin.fee + (coin.pair ? 0n : st.fee_due)) continue;
    await payOut(s, coin, stake).catch((e) => {
      const code = e instanceof ApiError ? e.extra.code : undefined;
      if (code === "TooLittle" || code === "PaidThisHour") return;
      // said once per stake: one made through another server keeps its records there
      const said = (slots.__ringsCurveUnpaid ??= new Set());
      if (said.has(stake)) return;
      said.add(stake);
      console.error(`curve: the payout of stake ${stake} failed:`, (e as Error).message, code ?? "");
    });
  }
}

// account read again once nothing else is sending for the stake
function payOut(s: Service, coin: Payee, stake: Address) {
  return withLock(stake, async () => {
    const st = await fetchStake(s, stake);
    if (!st || st.paid_window >= ring.windowEnd(nowSeconds())) return;
    const rec = recordFor(stake, st);
    if (!rec) throw new Error("no payout record kept for it");
    const o = { tree: s.client.tree, relayer: s.relayer.address, record: rec.record, next: rec.next, fee: coin.fee };
    const ix = coin.pair
      ? await ring.payoutPairIx(coin.c, st.key, { ...o, relayerPair: await ring.tokenAccount(s.relayer.address, coin.pair.mint) })
      : await ring.payoutIx(coin.c, st.key, o);
    const lifetime = await blockhash(s, false);
    const tx = compileUnsignedTransaction({ feePayer: s.relayer.address, lifetime, instructions: [ix], setupInstructions: [], computeUnitLimit: coin.pair ? 2 * PAYOUT_CU : PAYOUT_CU });
    const signed = await signTransaction([s.relayer.keyPair], tx);
    await sendOrRefuse(s, signed, "confirmed");
    await waitConfirmed(s, getSignatureFromTransaction(signed), Number(lifetime.lastValidBlockHeight));
    stakes().at = 0;
  });
}

// ------------------------------------------------------------------ coins ----

// `boost`: the pool's own buy, its tokens burned. swapSol: a pair coin trade's SOL, what its swap took or gave
export type Trade = { sig: string; time: number; buy: boolean; boost?: true; sol: string; tokens: string; marketCap: string; swapSol?: string };
// lamports spent of `total` until `ends` (seconds)
type Boost = { total: string; spent: string; ends: number; over: boolean };
export type CoinRow = {
  mint: string;
  name: string;
  symbol: string;
  uri: string;
  image: string | null;
  created: number;
  startCap: string;
  endCap: string; // where its curve ends and it goes to its pool
  marketCap: string;
  dayAgoCap: string; // where it started if it's younger than a day
  supply: string; // all tokens but those its boost burned
  boost: Boost | null;
  progressBps: number;
  bonded: boolean;
  bondedAt: number | null;
  trades: number;
  volume24h: string;
  lastTrade: number | null;
  opening: Opening | null; // null = its own fee from the start
  feeBps: number; // once open, incl the rewards' part
  rewards: "holders" | "creator" | "floor" | "loans" | null; // a floor or loans coin's stay in it
  floor: { held: string; paid: string; handIns: number } | null; // lamports held, paid out to hand ins, how many
  // a loans coin's pot, what's lent out of it, the tokens locked under loans, loans open and made
  loans: { pot: string; lent: string; locked: string; open: number; made: number } | null;
  // a pair coin's caps, volume, trades, floor, boost and rewards are in its pair coin, not lamports. payoutMin: the
  // least its stakes get paid
  pair: { mint: string; symbol: string; decimals: number; payoutMin: string } | null;
};

// start cap for a creation that doesn't log one: those ran the full-size curve
const fullStart = String(ring.marketCap(ring.START));

// tokens a coin's curve sells and its boost: the program's, or a pair coin's by its pair's settings. undefined while
// those aren't read yet
function shapeOf(pairMint?: string) {
  if (!pairMint) return { curveTokens: ring.START.curve_tokens, boost: boostSol() };
  const c = pairBook().configs.get(pairMint);
  return c && { curveTokens: c.curveTokens, boost: c.boost };
}

function coinsFrom(records: BoardRecord[]) {
  const coins = new Map<string, CoinRow & { feed: Trade[]; charts: Map<number, Candle[]> }>();
  const shapes = new Map<string, NonNullable<ReturnType<typeof shapeOf>>>();
  const day = Date.now() / 1000 - 86_400;
  const bond = (coin: CoinRow, time: number) => {
    coin.bonded = true;
    coin.bondedAt ??= time;
    coin.progressBps = 10_000;
    coin.boost ??= { total: String(shapes.get(coin.mint)!.boost), spent: "0", ends: coin.bondedAt + ring.BOOST_SECONDS, over: false };
  };
  // one fetched late sits after newer ones
  for (const r of [...records].sort((a, b) => a.slot - b.slot)) {
    if (r.created) {
      const e = r.created;
      const start = e.marketCap ?? fullStart;
      const kind = r.rewards ? Number(r.rewards.kind) : 0;
      // a pair coin waits for its pair's settings, one this server doesn't trade stays off
      const pair = r.paired ? pairs.pairOn(env().network, r.paired.pair) : undefined;
      const shape = shapeOf(r.paired?.pair);
      if (!shape || (r.paired && !pair)) continue;
      const config = pair && pairBook().configs.get(pair.mint)!;
      shapes.set(e.mint, shape);
      coins.set(e.mint, {
        mint: e.mint, name: e.name, symbol: e.symbol, uri: e.uri, image: imageOf(e.mint), created: Number(e.time), startCap: start,
        endCap: String(ring.endCap(config ? { ...ring.START, tokens_end: config.tokensEnd, curve_tokens: config.curveTokens } : ring.START, BigInt(start))),
        marketCap: start, dayAgoCap: start, supply: String(ring.TOTAL_SUPPLY), boost: null, progressBps: 0, bonded: false, bondedAt: null, trades: 0, volume24h: "0", lastTrade: null,
        opening: r.opening ? { feeBps: r.opening.feeBps, seconds: r.opening.seconds } : null, feeBps: Number(e.feeBps),
        // a kind byte rewardsTo doesn't know shows as creator rewards on the board
        rewards: r.rewards ? (rewardsTo(kind) ?? "creator") : null,
        floor: kind === ring.FLOOR ? { held: "0", paid: "0", handIns: 0 } : null,
        loans: kind === ring.LOANS ? { pot: "0", lent: "0", locked: "0", open: 0, made: 0 } : null,
        pair: pair && config ? { mint: pair.mint, symbol: pair.symbol, decimals: pair.decimals, payoutMin: String(config.payoutMin) } : null,
        feed: [], charts: new Map(),
      });
    }
    const t = r.trade;
    const coin = t && coins.get(t.mint);
    if (t && coin) {
      const time = Number(t.time);
      coin.trades++;
      coin.lastTrade = time;
      coin.marketCap = t.marketCap;
      if (time < day) coin.dayAgoCap = t.marketCap;
      if (t.pool || BigInt(t.tokensForSale) === 0n) bond(coin, time);
      const { curveTokens } = shapes.get(t.mint)!;
      if (!coin.bonded) coin.progressBps = Number(((curveTokens - BigInt(t.tokensForSale)) * 10_000n) / curveTokens);
      if (time >= day) coin.volume24h = String(BigInt(coin.volume24h) + BigInt(t.sol));
      coin.feed.push({ sig: r.sig, time, buy: t.buy, sol: t.sol, tokens: t.tokens, marketCap: t.marketCap, ...(r.swapped ? { swapSol: r.swapped.sol } : {}) });
      if (coin.floor && t.reward) coin.floor.held = String(BigInt(coin.floor.held) + BigInt(t.reward));
      if (coin.loans && t.reward) coin.loans.pot = String(BigInt(coin.loans.pot) + BigInt(t.reward));
    }
    // a loan or its repay: the pot's own numbers after it, no price move
    for (const [e, step] of [[r.borrowed, 1], [r.repaid, -1]] as const) {
      const lending = e && coins.get(e.mint)?.loans;
      if (!e || !lending) continue;
      Object.assign(lending, { pot: e.pot, lent: e.lent, locked: e.locked, open: lending.open + step, made: lending.made + (step > 0 ? 1 : 0) });
    }
    // not a trade: the price stays, the burn takes its tokens out of the cap
    const handIn = r.handIn;
    const handed = handIn && coins.get(handIn.mint);
    if (handIn && handed) {
      const supply = BigInt(handed.supply);
      if (supply > 0n) handed.marketCap = String((BigInt(handed.marketCap) * BigInt(handIn.supply)) / supply);
      if (Number(handIn.time) < day) handed.dayAgoCap = handed.marketCap;
      handed.supply = handIn.supply;
      if (handed.floor) handed.floor = { held: handIn.floor, paid: String(BigInt(handed.floor.paid) + BigInt(handIn.sol)), handIns: handed.floor.handIns + 1 };
    }
    const pool = r.bonded && coins.get(r.bonded.mint);
    if (r.bonded && pool) bond(pool, Number(r.bonded.time));
    for (const b of r.boosts ?? []) {
      const boosted = coins.get(b.mint);
      if (!boosted?.boost) continue;
      const over = BigInt(b.baseSol) >= BigInt(boosted.boost.total);
      boosted.marketCap = b.marketCap;
      if (Number(b.time) < day) boosted.dayAgoCap = b.marketCap;
      boosted.supply = b.supply;
      boosted.boost = { ...boosted.boost, spent: over ? boosted.boost.total : b.baseSol, over };
      boosted.feed.push({ sig: r.sig, time: Number(b.time), buy: true, boost: true, sol: b.sol, tokens: b.burned, marketCap: b.marketCap });
    }
    if (r.closed) coins.delete(r.closed.mint);
  }
  return coins;
}

let built: { n: number; at: number; coins: ReturnType<typeof coinsFrom> } | undefined;
// the board from the whole history, rebuilt once it grew or a minute passed (24 h volume), plus what the pools say of
// their boosts: anyone can send one, and in a tx w/ enough logs its event gets cut from them
function coinsNow({ board }: CurveLog) {
  if (!built || built.n !== board.length || Date.now() - built.at > 60_000) built = { n: board.length, at: Date.now(), coins: coinsFrom(board) };
  for (const [mint, pool] of boosts().pools) {
    const coin = built.coins.get(mint);
    if (!coin?.boost) continue;
    if (pool.supply < BigInt(coin.supply)) coin.supply = String(pool.supply);
    if (pool.spent > BigInt(coin.boost.spent) && !coin.boost.over) {
      const over = pool.spent >= pool.total;
      coin.boost = { ...coin.boost, total: String(pool.total), spent: String(over ? pool.total : pool.spent), over };
    }
  }
  return built.coins;
}

// `ok`: when a read last worked, `at`: when one was last started
const rate = { usd: 0, ok: 0, at: 0, read: Promise.resolve() as Promise<void> };
// USD per SOL for the pages, refreshed every 30 s in the background. only the very first read is waited on (1.5 s
// max). null until known or once its 10 min stale, the pages show SOL then
async function solRate(): Promise<number | null> {
  if (Date.now() - rate.at > 30_000) {
    rate.at = Date.now();
    rate.read = solUsd().then(
      (usd) => {
        rate.usd = usd;
        rate.ok = Date.now();
      },
      () => {},
    );
  }
  if (!rate.ok) await Promise.race([rate.read, sleep(1_500)]);
  return Date.now() - rate.ok < 600_000 ? rate.usd : null;
}

// unix seconds by this server's clock for the opening fees, a visitor's can be minutes off
const nowSeconds = () => Math.floor(Date.now() / 1000);

// every coin but closed ones, newest first
export async function curveCoins() {
  const coins = [...coinsNow(await syncedHistory()).values()].map(({ feed: _feed, charts: _charts, ...c }) => c);
  return { decimals: 6, solDecimals: SOL_DECIMALS, solUsd: await solRate(), now: nowSeconds(), coins: coins.sort((a, b) => b.created - a.created) };
}

// trades a coin page gets. past that many it gets candles made here too
const PAGE_TRADES = 500;
const PAGE_CANDLES = 1_500;

// one coin + its newest public trades (sizes and prices, never who). w/ more trades than PAGE_TRADES, also its candles
// of `tf` seconds from the one at `since` on
export async function curveCoin(mint: string, tf: number, since: number) {
  if (!isAddress(mint)) throw new ApiError(404, "No such coin.");
  const coin = coinsNow(await syncedHistory()).get(mint);
  if (!coin) throw new ApiError(404, "No such coin.");
  const { feed, charts, ...row } = coin;
  let chart: Candle[] | undefined;
  if (feed.length > PAGE_TRADES && Object.values(TIMEFRAMES).includes(tf)) {
    chart = charts.get(tf) ?? candles(feed, tf, row.startCap, PAGE_CANDLES, row.pair?.decimals);
    charts.set(tf, chart);
    chart = chart.slice(Math.max(0, chart.findIndex((k) => k.time === since)));
  }
  return { coin: { ...row, meta: metaOf(mint) }, trades: feed.slice(-PAGE_TRADES).reverse(), candles: chart, solUsd: await solRate(), now: nowSeconds() };
}
// what /api/curve/coins/<mint> answers, w/o the redirect's part
export type CoinPage = Awaited<ReturnType<typeof curveCoin>>;
