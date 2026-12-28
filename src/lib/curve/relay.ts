// What the member's pages and the server's relay (curveRelay, src/server/curve.ts) have to agree on: an ix as it
// travels in the body, the key's part of a key-signed one, the payout records a stake or refill brings, what a refusal
// carries next to `error`, and the fees and payout record counts. both sides import it, so nothing in here is browser
// or node only
import type { Address } from "@solana/kit";
import { b64 } from "@/core/codec";
import * as ring from "@/lib/curve/ring.mjs";
import type { Ix } from "@/lib/curve/ring.mjs";

export const SIGNATURE_FEE = ring.SIGNATURE_FEE; // per signature
// a key-signed tx (refill, unstake, a creator's claim): the relayer's sig + the key's
export const KEY_SEND_FEE = 2n * SIGNATURE_FEE;
// a stake's payout records: its page refills under REFILL_AT left, and the relay takes a refill only under
// REFILL_UNDER and with at least that many new ones, so the next one waits till theyre used
export const REFILL_AT = 72;
export const REFILL_UNDER = 96;

// next to `error` in a refusal or a late answer: ApiError's extra on the server, CurveError's data on the page
export type RelayExtras = { code?: string; landed?: boolean; sig?: string; until?: number; logs?: string[]; proofFee?: string };
// what a stake or a refill brings along with its ix: the payout records (base64), and for a refill the payout they
// start at. the server recieves them as unknown in RelayBody and checks them itself
export type RelayRecords = { records: string[]; from?: number };

export const wireIx = (ix: Ix) => ({ data: b64(ix.data), accounts: ix.accounts.map((a) => ({ address: a.address, role: a.role })) });

// the body's `signed`: the key's sig of the tx the relay compiles for ix on that blockhash, the relayer adds its own
export function keySignedField(ix: Ix, relayer: Address, lifetime: { blockhash: string; lastValidBlockHeight: bigint }, seed: Uint8Array) {
  const tx = ring.keySignedTx(ix, relayer, lifetime);
  return { signature: b64(ring.keySignature(tx, seed)), blockhash: lifetime.blockhash, lastValidBlockHeight: String(lifetime.lastValidBlockHeight) };
}
