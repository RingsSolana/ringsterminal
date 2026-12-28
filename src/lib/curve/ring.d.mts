// types for ring.mjs. it stays plain JS so the node scripts can run it as is
import type { Buffer } from "buffer";
import type { Address, GetSignaturesForAddressApi, GetTransactionApi, Rpc, Transaction } from "@solana/kit";
import type { ShieldedKeypair, WalletUtxo, createSprClient } from "@heliuslabs/spr";

export type Bytes = Uint8Array;
export type Meta = { address: Address; role: number };
export type Ix = { programAddress: Address; accounts: Meta[]; data: Bytes };
// a pair coin's: the pair's settings, the curve's and the route's accts of the pair coin, the pool's vault for it
export type PairAccounts = { mint: Address; config: Address; vault: Address; route: Address; pool: Address; poolBump: number };
export type Curve = { mint: Address; curve: Address; solVault: Address; tokenVault: Address; poolTokens: Address; poolBump: number; pair?: PairAccounts };
// lib.rs Route: the swap a pair trade hands the curve, the amount in goes in at amountAt
export type Route = { program: Address; data: Bytes; amountAt: number; minRate: bigint; accounts: Meta[] };
// lib.rs PairConfig
export type PairConfig = {
  mint: Address;
  swapProgram: Address;
  poolBump: number;
  base: bigint;
  tokensEnd: bigint;
  curveTokens: bigint;
  boost: bigint;
  maxRelayFee: bigint;
  maxPayoutFee: bigint;
  payoutMin: bigint;
};
// opening fee: trades pay feeBps at first, falling to the coin's own fee over `seconds`
export type Opening = { feeBps: number; seconds: number };
// stakers, the creator's key, the coin's own floor or its loans
export type RewardsTo = "holders" | "creator" | "floor" | "loans";
// the same as the byte lib.rs `Payee` writes, the program has no other kinds
export type RewardsKind = typeof HOLDERS | typeof CREATOR | typeof FLOOR | typeof LOANS;
/** lib.rs `Rewards`. For a floor coin `held` is the floor, `paid` what hand ins took out of it and `claims` how many
 * hand ins there were. A loans coin's `held` is its pot, `paid` what's lent out, `staked` the tokens locked under
 * loans, `stakes` the loans open and `claims` all it made. */
export type Rewards = {
  kind: RewardsKind;
  key: Address;
  held: bigint;
  paid: bigint;
  stakes: number;
  claims: number;
  pot: bigint;
  stream: bigint;
  streamed: bigint;
  window_end: number;
  staked: bigint;
  acc: bigint;
};
// lib.rs `Stake`
export type StakeAccount = {
  mint: Address;
  key: Address;
  tokens: bigint;
  acc: bigint;
  owed: bigint;
  fee_due: bigint;
  head: Bytes;
  payouts: number;
  paid: bigint;
  paid_window: number;
  created_at: number;
};
// lib.rs `Loan`
export type LoanAccount = { mint: Address; key: Address; tokens: bigint; owed: bigint; created_at: number };
export type Reserves = {
  base_sol: bigint;
  tokens_end: bigint;
  curve_tokens: bigint;
  sol_reserve: bigint;
  tokens_for_sale: bigint;
  pool_tokens: bigint;
  bonded: boolean;
  fee_bps: number;
  fees_owed?: bigint;
  created_at?: bigint;
  bonded_at?: bigint;
  trades?: bigint;
  opening?: Opening;
  rewards?: Rewards;
  // a pair coin's pair mint and boost. its reserves, fees and rewards are in that coin
  pair?: { mint: Address; boost: bigint };
};
// entry keys by number, payment keys by name (payKey), and OWNER, the one that owns the ring's notes
export type Key = number | string;
/** `key` owns it, `id` names the one-time key it shows. seen: the history has it (time = its block's). final: the
 * history shows it spent. indexed: the indexer has it. */
export type Note = {
  key: Key; id?: Key; asset: Address; amount: bigint; blinding: Bytes; spent?: boolean; time?: number; seen?: boolean; final?: boolean; indexed?: boolean; nullifier?: string;
};
// notes one payment can spend together
export type NoteSet = { list: Note[]; total: bigint };
// one payment's share of the amount, and the notes it spends
export type Part = { list: Note[]; amount: bigint };
// a trade piece: what it spends, and the piece itself once its payment is proved. exitPieces and pairExitPieces start
// every proof as they return the list, so a failed one rejects before anything awaits it
export type Ready<P> = { amount: bigint; ready: Promise<P> };
/** What a payment signs (`hash`): for a trade its relay fee and the records its proceeds and refund get deposited with,
 * for a create the creator key, for a stake its key and the head of the payout `records` that come with it, for a
 * loan its key and the record `to` it lends into, for a repay the loan's key. On a "create-buy" `relayFee` holds the
 * first buy's lamports, signed in the relay fee's slot. */
export type Terms = { relayFee: bigint; to?: Bytes; refund?: Bytes; key?: Address; head?: Bytes; records?: Bytes[]; minRate?: bigint; hash: Bytes };
export type Payment = { data: Bytes; accounts: Meta[]; spends: Note[]; rest: Note; terms?: Terms };
export type BuyPiece = { pay: Payment; relayFee: bigint; spend: bigint; to: Key; refund: Key; minTokensOut: bigint; ix: Ix; made?: Note[] };
export type SellPiece = { pay: Payment; tokens: bigint; relayFee: bigint; to: Key; minSolOut: bigint; ix: Ix; made?: Note[] };
// built just like a sell's
export type HandInPiece = SellPiece;
// floor value per token = held lamports / the mint's supply
export type Floor = { held: bigint; supply: bigint };
export type ExitPiece = { pay: Payment; relayFee: bigint; amount: bigint; ix: Ix; made?: Note[] };
export type StakePiece = { pay: Payment; tokens: bigint; relayFee: bigint; key: Address; ix: Ix; seed: Bytes; made?: Note[] };
// from RingWallet.stakePlan. short = the SOL its address still lacks befor the stake can open
export type StakePlan = { list: Note[]; tokens: bigint; key: Address; address: Address; relayFee: bigint; short: bigint };
// from RingWallet.loanPlan, short like a stake's
export type LoanPlan = StakePlan;
// to = the name of the record it lends into
export type BorrowPiece = { pay: Payment; tokens: bigint; relayFee: bigint; key: Address; to: Key; minOut: bigint; ix: Ix; seed: Bytes; made?: Note[] };
// a payout, an end or a claim as the history shows it
export type Paid = { sig: string; amount: bigint; fee: bigint; time: number };
// `id` names its key. payouts by number, refills by sig, `ended` once it's over
export type RingStake = {
  key: Address;
  id: string;
  mint: Address;
  tokens: bigint;
  sig: string;
  slot: number;
  time?: number;
  payouts: Map<number, Paid>;
  refills: Map<string, { slot: number; at: number }>;
  ended?: Paid;
};
// a coin whose creator rewards this ring claims, its claims by number
export type RingCreator = { mint: Address; key: Address; id: string; claims: Map<number, Paid> };
// `id` names its key. owed: what it lent (lamports, or the pair coin on pair coins), `ended` once it's paid back.
// sig is '' and slot 0 when borrowed() booked it from the logs, till read() comes to its tx
export type RingLoan = { key: Address; id: string; mint: Address; tokens: bigint; owed: bigint; sig: string; slot: number; time?: number; ended?: Paid };
// a coin this ring made. kind = who its rewards go to: HOLDERS, CREATOR, FLOOR, LOANS, or null for none
export type RingMade = { mint: Address; name: string; symbol: string; sig: string; slot: number; time?: number; kind: RewardsKind | null };
export type Move = Omit<ExitPiece, "amount">;
// a trade piece before its payment is proved. there's no price in prove(expiry), so it can run ahead of the click
export type BuyProof = Part & { relayFee: bigint; spend: bigint; prove: (expiry?: number, prover?: Client) => Promise<Payment> };
export type SellProof = Part & { tokens: bigint; relayFee: bigint; prove: (expiry?: number, prover?: Client) => Promise<Payment> };
type Finish = { reserves: Reserves; relayer: Address; slippageBps?: bigint };
export type TradeEvent = {
  mint: Address;
  buy: boolean;
  pool: boolean;
  sol: bigint;
  tokens: bigint;
  fee: bigint;
  relayFee: bigint;
  solReserve: bigint;
  tokensForSale: bigint;
  poolTokens: bigint;
  marketCap: bigint;
  time: bigint;
  baseSol?: bigint;
  reward?: bigint;
};
// `sol` of the boost spent on `burned` tokens, supply = what's left after. rest (last one only) is the platform's
export type BoostEvent = {
  mint: Address;
  sol: bigint;
  burned: bigint;
  rest: bigint;
  baseSol: bigint;
  solReserve: bigint;
  poolTokens: bigint;
  supply: bigint;
  marketCap: bigint;
  time: bigint;
};
export type CreatedEvent = { mint: Address; name: string; symbol: string; uri: string; feeBps: number; time: bigint; marketCap?: bigint };
export type OpeningEvent = { mint: Address } & Opening;
export type BondedEvent = { mint: Address; solReserve: bigint; poolTokens: bigint; time: bigint };
export type ClosedEvent = { mint: Address; sol: bigint; tokens: bigint };
export type RewardsEvent = { mint: Address; kind: RewardsKind; key: Address };
export type StakeEvent = { mint: Address; key: Address; tokens: bigint; staked: bigint; time: bigint };
export type PayoutEvent = { mint: Address; key: Address; index: number; amount: bigint; fee: bigint; time: bigint };
export type RefilledEvent = { mint: Address; key: Address; fee: bigint };
export type UnstakeEvent = { mint: Address; key: Address; tokens: bigint; amount: bigint; fee: bigint; staked: bigint; time: bigint };
export type ClaimEvent = { mint: Address; index: number; amount: bigint; fee: bigint; time: bigint };
// `tokens` burned for `sol` into the ring, fee is the relayer's. floor and supply are what's left
export type HandedInEvent = { mint: Address; tokens: bigint; sol: bigint; fee: bigint; floor: bigint; supply: bigint; time: bigint };
// `tokens` locked under `key`'s loan of `amount`, fee the relayer's in SOL. pot, lent and locked are the coin's after
export type BorrowedEvent = { mint: Address; key: Address; tokens: bigint; amount: bigint; fee: bigint; pot: bigint; lent: bigint; locked: bigint; time: bigint };
// `amount` back in the pot, `tokens` back into the ring with `back`, the loan acct's SOL less the fee
export type RepaidEvent = BorrowedEvent & { back: bigint };
export type PairedEvent = { mint: Address; pair: Address };
// a pair trade's swap: sol lamports for pair of the pair coin, either way
export type SwappedEvent = { mint: Address; buy: boolean; sol: bigint; pair: bigint };
type Str<V> = V extends bigint ? string : V;
type Text<T> = { [K in keyof T]: Str<T[K]> };
export type HistoryRecord = {
  sig: string;
  slot: number;
  time: number | null;
  reader?: number; // the READER that made it. the oldest ones have none, their calls are whole
  calls: { data: string; accounts: string[] }[];
  created?: Text<CreatedEvent>;
  opening?: Text<OpeningEvent>;
  trade?: Text<TradeEvent>;
  bonded?: Text<BondedEvent>;
  boosts?: Text<BoostEvent>[];
  closed?: Text<ClosedEvent>;
  rewards?: Text<RewardsEvent>;
  stake?: Text<StakeEvent>;
  payouts?: Text<PayoutEvent>[];
  refilled?: Text<RefilledEvent>;
  unstake?: Text<UnstakeEvent>;
  claim?: Text<ClaimEvent>;
  handIn?: Text<HandedInEvent>;
  paired?: Text<PairedEvent>;
  swapped?: Text<SwappedEvent>;
  borrowed?: Text<BorrowedEvent>;
  repaid?: Text<RepaidEvent>;
};
// a kept record as pageRecord serves it: only what parsed reads
export type PageRecord = Omit<HistoryRecord, "reader" | "opening" | "bonded" | "boosts" | "closed" | "created" | "trade" | "handIn" | "paired" | "swapped"> & {
  created?: Text<Pick<CreatedEvent, "mint" | "name" | "symbol">>;
  trade?: Text<Pick<TradeEvent, "mint" | "buy" | "sol" | "tokens" | "fee" | "relayFee">>;
  handIn?: Text<Pick<HandedInEvent, "mint" | "tokens" | "sol" | "fee">>;
  swapped?: Text<Pick<SwappedEvent, "sol" | "pair">>;
};
type RpcIx = { programIdIndex: number; accounts: readonly number[]; data: string };
// a getTransaction result (json encoding), just the parts poolCalls and historyRecord read
export type RpcCurveTx = {
  slot: bigint | number;
  blockTime: bigint | number | null;
  transaction: {
    signatures: readonly string[];
    message: { accountKeys: readonly string[]; instructions: readonly RpcIx[] };
  };
  meta: {
    err: unknown;
    logMessages?: readonly string[] | null;
    innerInstructions?: readonly { index: number; instructions: readonly RpcIx[] }[] | null;
    loadedAddresses?: { writable: readonly string[]; readonly: readonly string[] };
  } | null;
};
// one that landed, meta and all: what curveRan and historyRecord read
export type LandedCurveTx = RpcCurveTx & { meta: NonNullable<RpcCurveTx["meta"]> };
// what the history readers (scan, read, paymentIn, madeIn) take: kept records, served ones or txs from the rpc
export type CurveTx = HistoryRecord | PageRecord | RpcCurveTx;
// one of the ring's own trades as the served history has it, time = its block's. hand ins are sells w/ handIn set. a
// pair coin's: sol is what went into or came out of the swap, pair what the curve took or paid (fee in the pair coin)
export type OwnTrade = { sig: string; slot: number; at: number; time?: number; handIn?: boolean; pair?: string } & Text<Pick<TradeEvent, "mint" | "buy" | "sol" | "tokens" | "fee" | "relayFee">>;
export type Quote = { solIn: bigint; fee: bigint; net: bigint; tokensOut: bigint; bonds: boolean };
export type Boost = { sol: bigint; burned: bigint; rest: bigint };
export type SellQuote = { gross: bigint; fee: bigint; solOut: bigint; tokensIn: bigint };
export type RingTransfer = {
  txViewingPk: Bytes;
  salt: Bytes;
  transfers: { kind: number; amount: bigint }[];
  outputs: { index: number; utxoHash: Bytes; tag?: Bytes; data?: Bytes }[];
  nullifiers: Bytes[];
  unused: [number, number][];
};
type Client = Awaited<ReturnType<typeof createSprClient>>;
type Keypair = ShieldedKeypair;

export const CURVE: Address;
export const TOKEN: Address;
export const ATA_PROGRAM: Address;
export const SYSTEM: Address;
export const METADATA: Address;
export const RENT: Address;
export const LOADER: Address;
export const POOL_TOKENS: bigint;
export const TOTAL_SUPPLY: bigint;
export const MAX_RELAY_FEE: bigint;
export const SIGNATURE_FEE: bigint;
export const OPENING_MAX_BPS: number;
export const OPENING_MAX_SECONDS: number;
export const FEE_BPS: number;
export const REWARDS_BPS: number;
export const EXTRA_FEES: number[];
export const HOLDERS: 1;
export const CREATOR: 2;
export const FLOOR: 3;
export const LOANS: 4;
// rewards -> the Payee kind byte
export const KINDS: { readonly [K in RewardsTo]: RewardsKind };
export const HAND_IN_BPS: bigint;
export const MIN_STAKE: bigint;
export const PAYOUT_MIN: bigint;
export const MAX_PAYOUT_FEE: bigint;
export const REFILL_SOL: bigint;
export const WINDOW: number;
export const ROUND: "hour" | `${number} minutes`;
export const CURVE_LEN: number;
export const STAKE_LEN: number;
export const LOAN_LEN: number;
export const PAYOUT_RECORDS: number;
export const KEY_CU: number;
export const LOAN_CU: number;
// Note.key of the ring key's own notes
export const OWNER: "owner";
export const SPENDS: number;
export const RING_DEPOSIT: number;
export const RING_TRANSACT: number;
export const READER: number;
export const KEY_MESSAGE: string;
export const METADATA_LEN: number;
export const METADATA_FEE: bigint;
export const RING_CONFIG: Address;
export const CONFIG: Address;
export const START: Reserves;
export const DEVNET_START: Reserves;
export const BOOST_SOL: bigint;
export const DEVNET_BOOST_SOL: bigint;
export const BOOST_SECONDS: number;
export const NATIVE_MINT: Address;
export const PAIR_CURVE_LEN: number;
export const ROUTE: Address;
export const WSOL: Address;
export const RATE_ONE: bigint;

export function pda(seeds: Bytes[], program?: Address): Promise<Address>;
export function disc(name: string): Bytes;
export function ringMaster(signature: Bytes): Bytes;
export function u8(v: number): Bytes;
export function u16(v: number): Bytes;
export function u32(v: number): Bytes;
export function u64(v: bigint | number): Bytes;
export function vec(b: Bytes): Bytes;
export function curveAccounts(mint: Address, pairMint?: Address): Promise<Curve>;
export function tokenAccount(owner: Address, mint: Address): Promise<Address>;
export function pairAddress(mint: Address): Promise<Address>;
export function readPair(d: Buffer): PairConfig;
export function ringFetch(base?: typeof fetch): typeof fetch;
export function mainPoolNotes(client: Client, owner: Keypair, asset: Address, slot?: bigint | number): Promise<WalletUtxo[]>;
export function mainPoolSol(client: Client, owner: Keypair, slot?: bigint | number): Promise<WalletUtxo[]>;
export function setRelayerIx(a: { payer: Address; authority: Address; relayer: Address }): Promise<Ix>;
export function setRelayersIx(a: { payer: Address; authority: Address; relayers: readonly Address[] }): Promise<Ix>;
export function initRingIx(a: { payer: Address; authority: Address }): Promise<Ix>;
export function closeCurveIx(a: { authority: Address; mint: Address; to: Address }): Promise<Ix>;
// nb: the account readers use Buffer's readBigUInt64LE etc, a plain Uint8Array won't do
export function readConfig(d: Buffer): Address;
export function readRelayers(d: Buffer): Address[];
export type RelayerRole = "main" | "partner";
export function relayerRole(d: Buffer, key: Address): RelayerRole | null;
export function relayCost(client: Client): Promise<bigint>;
export function stakeRent(client: Client): Promise<bigint>;
export function loanRent(client: Client): Promise<bigint>;
export function createCost(client: Client, paired?: boolean): Promise<bigint>;
export function feeFor(rewards?: RewardsTo | null, extraBps?: number): number;
export function takesExtra(rewards?: RewardsTo | null): boolean;
export function createIx(
  c: Curve,
  relayer: Address,
  payment: Payment,
  meta: { name: string; symbol: string; uri: string; opening?: Opening | null; rewards?: RewardsTo | null; extraBps?: number },
): Promise<Ix>;
export function createAndBuyIx(
  c: Curve,
  relayer: Address,
  tree: Address,
  payment: Payment,
  o: { name: string; symbol: string; uri: string; opening?: Opening | null; rewards?: RewardsTo | null; extraBps?: number; buy?: bigint; to?: Bytes },
): Promise<Ix>;
export function readCurve(d: Buffer): Reserves;
export function stakeAddress(mint: Address, key: Address): Promise<Address>;
export function readStake(d: Buffer): StakeAccount;
export function payoutLink(record: Bytes, next: Bytes): Bytes;
export function payoutChain(records: Bytes[]): Bytes[];
export function stakeIx(c: Curve, relayer: Address, payment: Payment & { terms: Terms }): Promise<Ix>;
export function payoutIx(c: Curve, key: Address, o: { tree: Address; relayer: Address; record: Bytes; next: Bytes; fee: bigint }): Promise<Ix>;
export function refillIx(mint: Address, key: Address, o: { relayer: Address; head: Bytes; relayFee: bigint }): Promise<Ix>;
export function unstakeIx(c: Curve, o: { key: Address; tree: Address; relayer: Address; dueTo: Address; tokensTo: Bytes; solTo: Bytes; relayFee: bigint }): Promise<Ix>;
export function claimCreatorIx(c: Curve, o: { key: Address; tree: Address; relayer: Address; to: Bytes; relayFee: bigint }): Ix;
export function loanAddress(mint: Address, key: Address): Promise<Address>;
export function readLoan(d: Buffer): LoanAccount;
type Repay = { key: Address; tree: Address; relayer: Address; tokensTo: Bytes; solTo: Bytes; relayFee: bigint };
export function borrowIx(c: Curve, tree: Address, payment: Payment, o: { minOut?: bigint; relayer: Address } & Partial<Terms>): Promise<Ix>;
export function repayIx(c: Curve, payment: Payment, o: Repay): Promise<Ix>;
export function borrowPairIx(c: Curve, tree: Address, payment: Payment, o: { minOut?: bigint; relayer: Address } & Partial<Terms>): Promise<Ix>;
export function repayPairIx(c: Curve, payment: Payment, o: Repay): Promise<Ix>;
export function compileTx(o: { feePayer: Address; lifetime: { blockhash: string; lastValidBlockHeight: bigint }; instructions: readonly Ix[]; cu: number }): Transaction;
// the kit Transaction a relayer sends a key-signed ix in
export function keySignedTx(ix: Ix, relayer: Address, lifetime: { blockhash: string; lastValidBlockHeight: bigint | number | string }): Transaction;
export function keySignature(tx: Transaction, seed: Bytes): Bytes;
export function keySigned(tx: Transaction, key: Address, signature: Bytes): boolean;
export function buyIx(c: Curve, tree: Address, payment: Payment, o: { minTokensOut?: bigint; relayer: Address } & Partial<Terms>): Ix;
export function sellIx(c: Curve, tree: Address, payment: Payment, o: { minSolOut?: bigint; relayer: Address } & Partial<Terms>): Ix;
export function handInIx(c: Curve, tree: Address, payment: Payment, o: { minSolOut?: bigint; relayer: Address } & Partial<Terms>): Ix;
export function exitVault(to: Address): Promise<Address>;
export function exitIx(to: Address, payment: { data: Bytes; accounts: Meta[] }, o: { relayer: Address; relayFee?: bigint }): Promise<Ix>;
export function boostIx(c: Curve): Ix;
type PairCreate = { name: string; symbol: string; uri: string; opening?: Opening | null; rewards?: RewardsTo | null; extraBps?: number };
export function createPairIx(c: Curve, relayer: Address, payment: Payment, meta: PairCreate): Promise<Ix>;
export function createAndBuyPairIx(c: Curve, relayer: Address, tree: Address, payment: Payment, o: PairCreate & { route: Route; buy?: bigint; to?: Bytes }): Promise<Ix>;
export function buyPairIx(c: Curve, tree: Address, payment: Payment, o: { minTokensOut?: bigint; relayer: Address; route: Route } & Partial<Terms>): Ix;
export function sellPairIx(c: Curve, tree: Address, payment: Payment, o: { minSolOut?: bigint; relayer: Address; route: Route } & Partial<Terms>): Ix;
export function handInPairIx(c: Curve, tree: Address, payment: Payment, o: { minOut?: bigint; relayer: Address; relayerPair: Address } & Partial<Terms>): Ix;
export function payoutPairIx(c: Curve, key: Address, o: { tree: Address; relayer: Address; record: Bytes; next: Bytes; fee: bigint; relayerPair: Address }): Promise<Ix>;
export function unstakePairIx(
  c: Curve,
  o: { key: Address; tree: Address; relayer: Address; dueTo: Address; tokensTo: Bytes; pairTo: Bytes; solTo: Bytes; relayFee: bigint },
): Promise<Ix>;
export function claimCreatorPairIx(c: Curve, o: { key: Address; tree: Address; relayer: Address; to: Bytes; relayFee: bigint; relayerPair: Address }): Ix;
export function claimFeesPairIx(c: Curve, o: { authority: Address; to: Address; programData: Address }): Ix;
type PairExit = { relayer: Address; relayFee?: bigint; mint: Address; toTokens?: Address; relayerTokens?: Address };
export function exitPairIx(to: Address, payment: { data: Bytes; accounts: Meta[] }, o: PairExit): Promise<Ix>;
export function exitPairIxs(to: Address, payment: { data: Bytes; accounts: Meta[] }, o: PairExit & { openTo?: boolean }): Promise<Ix[]>;
export function openTokenAccountIx(payer: Address, owner: Address, mint: Address): Promise<Ix>;
export function setPairIx(a: {
  payer: Address; authority: Address; mint: Address; swapProgram: Address; poolBump: number; base: bigint; tokensEnd: bigint; curveTokens: bigint; boost: bigint;
  maxRelayFee: bigint; maxPayoutFee: bigint; payoutMin: bigint;
}): Promise<Ix>;
export function tradeEvent(logs: readonly string[]): TradeEvent | undefined;
export function boostEvents(logs: readonly string[]): BoostEvent[];
export function createdEvent(logs: readonly string[]): CreatedEvent | undefined;
export function openingEvent(logs: readonly string[]): OpeningEvent | undefined;
export function bondedEvent(logs: readonly string[]): BondedEvent | undefined;
export function closedEvent(logs: readonly string[]): ClosedEvent | undefined;
export function rewardsEvent(logs: readonly string[]): RewardsEvent | undefined;
export function stakeEvent(logs: readonly string[]): StakeEvent | undefined;
export function payoutEvents(logs: readonly string[]): PayoutEvent[];
export function refilledEvent(logs: readonly string[]): RefilledEvent | undefined;
export function unstakeEvent(logs: readonly string[]): UnstakeEvent | undefined;
export function claimEvent(logs: readonly string[]): ClaimEvent | undefined;
export function handedInEvent(logs: readonly string[]): HandedInEvent | undefined;
export function pairedEvent(logs: readonly string[]): PairedEvent | undefined;
export function swappedEvent(logs: readonly string[]): SwappedEvent | undefined;
export function borrowedEvent(logs: readonly string[]): BorrowedEvent | undefined;
export function repaidEvent(logs: readonly string[]): RepaidEvent | undefined;
export function rewardsPart(fee: bigint, feeBps: number): bigint;
// 0n where the program refuses the hand in (all of the supply, or dust that pays nothing), it doesnt throw for that
export function quoteHandIn(floor: bigint, supply: bigint, tokens: bigint): bigint;
// 0n where the program refuses the loan, like quoteHandIn
export function quoteLoan(rewards: Pick<Rewards, "held" | "paid">, supply: bigint, tokens: bigint): bigint;
export function windowEnd(now: number): number;
export function streamAt(rewards: Rewards, now: number): Rewards;
export function earned(from: bigint, to: bigint, tokens: bigint): bigint;
export function stakeOwed(stake: StakeAccount, rewards: Rewards, now: number): bigint;
export function marketCap(r: Reserves, supply?: bigint): bigint;
export function endCap(r: Reserves, start: bigint): bigint;
export function openingFee(opening: Opening, elapsed: number, base?: number): number;
export function tradingAt(r: Reserves, now: number): Reserves;
// quoteBuy and quoteSell throw where the program would refuse the trade. a buy: the curve is sold out, or solIn buys
// no token. a sell: nothing to sell, more than the curve sold, more than its reserve, or too few tokens for any SOL
export function quoteBuy(r: Reserves, solIn: bigint): Quote;
export function quoteSell(r: Reserves, tokensIn: bigint): SellQuote;
export function afterBuy(r: Reserves, b: Quote): Reserves;
// afterBuy of quoteBuy(r, spend), or r as it is where that throws
export function afterSpend(r: Reserves, spend: bigint): Reserves;
export function afterSell(r: Reserves, q: SellQuote): Reserves;
export function lessSlippage(v: bigint, bps: bigint | number): bigint;
// null when nothing is due: not bonded, boosted in full, or under a sixtieth of total due before the last one
export function quoteBoost(r: Reserves, supply: bigint, elapsed: number, total?: bigint): Boost | null;
export function afterBoost(r: Reserves, b: Boost): Reserves;
export function poolCalls(tx: RpcCurveTx | null | undefined): { data: Buffer; accounts: Address[] }[];
export function curveRan(tx: LandedCurveTx): boolean;
export function historyRecord(tx: LandedCurveTx): HistoryRecord;
export function pageRecord(r: HistoryRecord): PageRecord | undefined;
export function readRingDeposit(
  d: Buffer,
  accounts: readonly string[],
): { viewTag: Bytes; ownerUtxoHash: Bytes; amount: bigint; ringData: Bytes; asset: Address; end: number };
export function readRingTransfer(d: Buffer): RingTransfer;
export function curveHistory(
  rpc: Rpc<GetSignaturesForAddressApi & GetTransactionApi>,
  o?: { since?: bigint; until?: string; skip?: ReadonlySet<string>; concurrency?: number },
): Promise<RpcCurveTx[]>;

export class RingWallet {
  client: Client;
  utxos: Note[];
  trades: OwnTrade[]; // own trades, oldest first, as the history shows them
  // stakes and loans by key; creators (coins whose creator rewards it claims) and made (coins it made) by mint
  stakes: Map<string, RingStake>;
  loans: Map<string, RingLoan>;
  creators: Map<string, RingCreator>;
  made: Map<string, RingMade>;
  next: number;
  precheck: boolean;
  proofFee: bigint; // lamports per trade piece for the relayer, on top of the network cost
  static create(client: Client, master: Bytes): Promise<RingWallet>;
  static fromSignature(client: Client, signature: Bytes): Promise<RingWallet>;
  refreshAssets(): Promise<void>;
  key(i: Key): Keypair;
  blinding(i: Key): Bytes;
  take(): number;
  payKey(what: "change" | "out" | "refund" | "stake" | "creator" | "loan", spends: Note[]): string;
  signKey(id: string): { seed: Bytes; address: Address };
  payoutRecords(key: Address, from: number, count: number): Promise<Bytes[]>;
  recipientBytes(i: Key): Bytes;
  add(utxo: Note): void;
  known(note: Note): Note | undefined;
  balance(asset: Address): bigint;
  holdings(asset: Address, even?: boolean): NoteSet[];
  payers(asset: Address, amount: bigint): NoteSet[];
  current(spends: Note[]): Note[] | undefined;
  withdrawal(o: {
    asset: Address; amount: bigint; to: Address; payer: Address; mint?: Address; spends?: Note[];
    // relayFee is the relayer's, except on "create-buy": there it's the first buy's lamports (see Terms)
    trade?: {
      side: "buy" | "sell" | "hand-in" | "create" | "create-buy" | "stake" | "borrow" | "repay" | "buy-pair" | "sell-pair" | "create-pair" | "create-buy-pair";
      mint: Address; relayFee?: bigint; creator?: boolean; key?: Address; minRate?: bigint; pairMint?: Address; records?: number;
    };
    expiry?: number; prover?: Client;
  }): Promise<Payment>; // notes not current or indexed yet: throws an Error with settling: true
  topUp(o: { owner: Keypair; notes: readonly WalletUtxo[]; relayer: Address; relayFee: bigint; asset?: Address }): Promise<{ data: Bytes; accounts: Meta[]; spends: readonly WalletUtxo[]; utxo: Note }>;
  indexed(u: Note, ms?: number): Promise<boolean>;
  settle(spends: Note[], ...created: (Note | undefined)[]): Note[];
  unsettle(spends: Note[], made?: Note[]): void;
  plan(asset: Address, amount: bigint): Part[];
  tradeFee(): Promise<bigint>;
  buyPlan(amount: bigint): Promise<Part[]>;
  buyProofs(o: { c: Curve; amount: bigint; relayer: Address }): Promise<BuyProof[]>;
  buyPiece(c: Curve, proofs: BuyProof[], i: number, pay: Payment, o: Finish): BuyPiece;
  sellProofs(o: { c: Curve; plan: Part[]; relayer: Address }): Promise<SellProof[]>;
  sellPiece(c: Curve, proofs: SellProof[], i: number, pay: Payment, o: Finish): SellPiece;
  buyInPieces(o: { c: Curve; curve: Reserves | Promise<Reserves>; amount: bigint; relayer: Address; slippageBps?: bigint }): Promise<BuyPiece[]>;
  // bought, sold, handedIn and borrowed book nothing and throw a TypeError on logs without their event
  bought(p: BuyPiece, logs: readonly string[], mint: Address): TradeEvent;
  sellPlan<R = Reserves>(mint: Address, amount: bigint, curve: R | Promise<R>, worth?: (r: R, part: bigint) => bigint): Promise<Part[]>;
  sellInPieces(o: { c: Curve; curve: Reserves | Promise<Reserves>; amount: bigint; plan?: Part[]; relayer: Address; slippageBps?: bigint }): Promise<SellPiece[]>;
  sold(p: SellPiece, logs: readonly string[]): TradeEvent;
  handInPlan(mint: Address, amount: bigint, floor: Floor | Promise<Floor>): Promise<Part[]>;
  handInProofs(o: { c: Curve; plan: Part[]; relayer: Address }): Promise<SellProof[]>;
  handInPiece(c: Curve, proofs: SellProof[], i: number, pay: Payment, o: { floor: Floor; relayer: Address }): HandInPiece;
  handInInPieces(o: { c: Curve; floor: Floor | Promise<Floor>; amount: bigint; plan?: Part[]; relayer: Address }): Promise<HandInPiece[]>;
  handedIn(p: HandInPiece, logs: readonly string[], asset?: Address): HandedInEvent;
  tokenPayment(o: { side: "sell" | "hand-in"; c: Curve; p: Part; relayFee: bigint; relayer: Address; expiry?: number; prover?: Client }): Promise<Payment>;
  retryUnlisted<T>(pay: () => Promise<T>): Promise<T>;
  stakesFor(mint: Address): number;
  stakePlan(o: { c: Curve; amount: bigint }): Promise<StakePlan>;
  stakePiece(o: { c: Curve; plan: StakePlan; relayer: Address; records?: number }): Promise<StakePiece>;
  parked(c: Curve, amount: bigint, what: "stake" | "loan", addressOf: (mint: Address, key: Address) => Promise<Address>): Promise<{ list: Note[]; tokens: bigint; key: Address; address: Address; has: bigint }>;
  loanPlan(o: { c: Curve; amount: bigint }): Promise<LoanPlan>;
  borrowPiece(o: { c: Curve; plan: LoanPlan; relayer: Address; minOut: bigint }): Promise<BorrowPiece>;
  borrowed(p: BorrowPiece, logs: readonly string[], asset?: Address): BorrowedEvent;
  repayment(c: Curve, loan: RingLoan, relayer: Address): Promise<Payment>;
  repayIx(c: Curve, loan: RingLoan, pay: Payment, o: { relayer: Address; relayFee: bigint }): Promise<Ix>;
  repaid(loan: RingLoan, pay: Payment, ev: RepaidEvent, sig: string): Note[];
  staked(p: StakePiece, landed: { sig: string; slot: number }, mint: Address): void;
  unstakeIx(c: Curve, s: RingStake, o: { relayer: Address; dueTo: Address; relayFee: bigint }): Promise<Ix>;
  unstaked(s: RingStake, ev: UnstakeEvent, sig: string, pair?: { mint: Address; sol: bigint }): Note[];
  claimIx(c: Curve, creator: RingCreator, o: { relayer: Address; relayFee: bigint; index: number; relayerPair?: Address }): Ix;
  claimed(creator: RingCreator, ev: ClaimEvent, sig: string, index?: number, asset?: Address): Note[];
  seedOf(entry: RingStake | RingCreator | RingLoan): Bytes;
  exitPieces(o: { to: Address; amount: bigint; relayer: Address }): Promise<Ready<ExitPiece>[]>;
  exitInPieces(o: { to: Address; amount: bigint; relayer: Address }): Promise<ExitPiece[]>;
  exited(p: { pay: Payment; made?: Note[] }): void;
  strays(fee: bigint): NoteSet[];
  moves(fee: bigint): number;
  moveIn(set: NoteSet, o: { relayer: Address; prover?: Client }): Promise<Move>;
  nullifierOf(u: Note): string;
  scan(transactions: readonly CurveTx[], o?: { gap?: number; creators?: Omit<RingCreator, "claims">[] }): Promise<{ keys: number; notes: number; unspent: number; unread: number }>;
  // reads the txs after the last ones read. news = notes and spends the record didn't have, late = read it all again
  read(transactions: readonly CurveTx[], o?: { gap?: number }): Promise<{ news: number; late: boolean; unread: number }>;
  // the tx that carries payment, else the spends another tx took
  paymentIn<T extends CurveTx>(transactions: readonly T[], payment: Payment): { tx: T | undefined; taken: Note[] };
  madeIn<T extends CurveTx>(transactions: readonly T[], note: Note): T | undefined;
}
