// types for pairs.mjs
import type { Address, GetAccountInfoApi, GetMultipleAccountsApi, Rpc } from "@solana/kit";
import type { createSprClient } from "@heliuslabs/spr";
import type {
  BuyPiece, Curve, ExitPiece, Floor, HandInPiece, Part, Payment, Ready, Reserves, RingWallet, Route, SellPiece, SellProof, SwappedEvent, TradeEvent,
} from "./ring.mjs";

type Client = Awaited<ReturnType<typeof createSprClient>>;
type Prove = (expiry?: number, prover?: Client) => Promise<Payment>;

// a pair mint on a network and the pool its coins' trades swap through
export type Pair = { mint: Address; symbol: string; decimals: number; pool: Address; swap: Address };
// readPool's: reserves less the fees kept in the vaults, feeRate per million
export type Pool = {
  address: Address;
  program: Address;
  ammConfig: Address;
  vaults: [Address, Address];
  mints: [Address, Address];
  programs: [Address, Address];
  observation: Address;
  feeRate: bigint;
  reserves: [bigint, bigint];
  authority: Address;
};
export type PairBuyProof = Part & { relayFee: bigint; spend: bigint; out: bigint; route: Route; prove: Prove };
export type PairSellProof = Part & { tokens: bigint; relayFee: bigint; out: bigint; route: Route; prove: Prove };
export type PairExitPiece = Ready<ExitPiece> & { relayFee: bigint; first: boolean };
export type PairTraded = TradeEvent & { swapped?: SwappedEvent };
// lib.rs Route as an ix carries it, what the relay reads back out: accounts is how many of the ix's last accts are the
// swap's. ring's Route is the one a trade gets built from
export type IxRoute = { data: Uint8Array; amountAt: number; accounts: number; minRate: bigint };

export const CPMM: { devnet: Address; mainnet: Address };
export const PAIR_Y0: bigint;
export const PAIR_BASE: bigint;
export const PAIR_BOOST: bigint;
export function pairsOn(network: string): Pair[];
export function pairOn(network: string, mint: string): Pair | undefined;
export function pairShape(scale?: bigint): { base: bigint; tokensEnd: bigint; curveTokens: bigint; boost: bigint };
export function readPool(rpc: Rpc<GetAccountInfoApi & GetMultipleAccountsApi>, pair: { pool: Address; swap: Address }): Promise<Pool>;
export function quotePool(p: Pool, mintIn: Address, amountIn: bigint): bigint;
export function afterPool(p: Pool, mintIn: Address, amountIn: bigint, out: bigint): Pool;
export function rateOf(out: bigint, amountIn: bigint): bigint;
export function minRateOf(out: bigint, amountIn: bigint, slippageBps: bigint | number): bigint;
export function solPerUnit(p: Pool, pairMint: Address): number;
export function inSol(p: Pool, pairMint: Address, amount: bigint): bigint;
export function inPair(p: Pool, pairMint: Address, lamports: bigint): bigint;
export function feeInPair(p: Pool, pairMint: Address, lamports: bigint): bigint;
export function poolRoute(p: Pool, c: Curve, buy: boolean, minRate: bigint): Route;
export function viaPool(pair: Pair, route: IxRoute, accounts: readonly { address: string }[]): boolean;

export function pairBuyProofs(w: RingWallet, o: { c: Curve; amount: bigint; relayer: Address; pool: Pool; slippageBps?: bigint }): Promise<PairBuyProof[]>;
export function pairBuyPiece(w: RingWallet, c: Curve, proofs: PairBuyProof[], i: number, pay: Payment, o: { reserves: Reserves; relayer: Address; slippageBps?: bigint }): BuyPiece;
// pairBought and pairSold book nothing and throw a TypeError on logs without the trade's event. without the swap's
// pairSold throws the same, pairBought books no refund
export function pairBought(w: RingWallet, p: BuyPiece, logs: readonly string[], mint: Address, pairMint: Address): PairTraded;
export function pairSellPlan(w: RingWallet, mint: Address, amount: bigint, curve: Reserves | Promise<Reserves>, pool: Pool, pairMint: Address): Promise<Part[]>;
export function pairSellProofs(
  w: RingWallet,
  o: { c: Curve; plan: Part[]; relayer: Address; curve: Reserves | Promise<Reserves>; pool: Pool; slippageBps?: bigint },
): Promise<PairSellProof[]>;
export function pairSellPiece(w: RingWallet, c: Curve, proofs: PairSellProof[], i: number, pay: Payment, o: { relayer: Address; slippageBps?: bigint }): SellPiece;
export function pairSold(w: RingWallet, p: SellPiece, logs: readonly string[]): PairTraded;
export function pairHandInPlan(w: RingWallet, mint: Address, amount: bigint, floor: Floor | Promise<Floor>, pool: Pool, pairMint: Address): Promise<Part[]>;
export function pairHandInProofs(w: RingWallet, o: { c: Curve; plan: Part[]; relayer: Address; pool: Pool }): Promise<SellProof[]>;
// its minSolOut is in the pair coin, what the floor pays
export function pairHandInPiece(w: RingWallet, c: Curve, proofs: SellProof[], i: number, pay: Payment, o: { floor: Floor; relayer: Address; relayerPair: Address }): HandInPiece;
export function pairExitPieces(w: RingWallet, o: { to: Address; amount: bigint; relayer: Address; mint: Address; pool: Pool; open?: boolean }): Promise<PairExitPiece[]>;
