// Client for rings_curve, shared by the pages, the server and every script. In file order:
//   constants, pdas and byte helpers
//   RingWallet: a member's ring, its notes and the payments that spend them, scan() and read()
//   the proof queue (inTurn), mainPoolNotes, the admin ixs, relayCost / stakeRent / loanRent / createCost
//   ix builders, createIx down to repayIx (readCurve, readStake and readLoan sit among them), compileTx, keySignedTx
//   event decoders, tradeEvent down to repaidEvent
//   curve and rewards math after math.rs: the quotes, after*(), streamAt, earned
//   history: poolCalls, historyRecord + pageRecord (what the server keeps and serves), readRingTransfer, curveHistory
import { Buffer } from "buffer";
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { AccountRole, address, getAddressDecoder, getAddressEncoder, getBase58Encoder, getProgramDerivedAddress } from "@solana/kit";
import { LocalKeys, LocalShieldedKeys, SHIELDED_POOL_PROGRAM_ID, SOL_MINT, ShieldedAddress, ShieldedKeypair, SigningKey, Wallet, syncWallet } from "@heliuslabs/spr";
import {
  ConfidentialTransfer,
  ProofInputUtxo,
  SppProofInputs,
  Utxo,
  WithdrawalTarget,
  createExternalData,
  decodeConfidential,
  encodeConfidentialSlots,
  ownerUtxoHash,
} from "@heliuslabs/spr/transaction";
import { InstructionTag, encodeTransactInstructionData, ringTransactAccounts } from "@heliuslabs/spr/interface";
import { ViewingKey, X25519PublicKey, randomSalt } from "@heliuslabs/spr/keypair";
import { compileUnsignedTransaction, solInterfaceAddress, splInterfaceWithBump } from "@heliuslabs/spr/internal";
import { getProtocolConfigAddress, getSplAssetCounterAddress, getSplAssetRegistryAddress } from "@heliuslabs/spr/addresses";
import { backfillAssetRegistry } from "@heliuslabs/spr/wallet";

// read once, at load: a script sets CURVE_ID before it imports this (curve-devnet-id.mjs), the app builds in
// NEXT_PUBLIC_RINGS_CURVE_ID
export const CURVE = address(globalThis.process?.env?.CURVE_ID || process.env.NEXT_PUBLIC_RINGS_CURVE_ID || "BGKujTTHo42nrHgaU6hJ9X8Wuzy2rMNwaiQssfvqring");
export const TOKEN = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM = address("11111111111111111111111111111111");
export const METADATA = address("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export const RENT = address("SysvarRent111111111111111111111111111111111");
export const LOADER = address("BPFLoaderUpgradeab1e11111111111111111111111");
// wSOL, pair coin swaps go in and out through it
export const NATIVE_MINT = address("So11111111111111111111111111111111111111112");
export const POOL_TOKENS = 210_896_722_076_444n;
export const TOTAL_SUPPLY = 1_000_000_000_000_000n;
export const MAX_RELAY_FEE = 1_000_000n;
// lamports per signature on a tx
export const SIGNATURE_FEE = 5_000n;
// opening caps: the most a new coin's trades can pay, and the longest it can take to fall to the coin's fee (math.rs)
export const OPENING_MAX_BPS = 9_900;
export const OPENING_MAX_SECONDS = 86_400;
// platform fee per trade, and what a coin with rewards adds on top for them (math.rs)
export const FEE_BPS = 80;
export const REWARDS_BPS = 70;
// what a creator or floor coin can add on top (lib.rs extra_bps), it goes where the 0.7% goes
export const EXTRA_FEES = [100, 200, 300];
// lib.rs Payee kinds: stakers, the creator's key, the coin's own floor, its loans
export const HOLDERS = 1;
export const CREATOR = 2;
export const FLOOR = 3;
export const LOANS = 4;
// bps of its tokens' share of the pot that a hand in or a loan gets (math.rs)
export const HAND_IN_BPS = 9_800n;
// min tokens in a stake, min payout, max relayer fee per payout (lib.rs)
export const MIN_STAKE = 1_000_000n;
export const PAYOUT_MIN = 100_000n;
export const MAX_PAYOUT_FEE = 20_000n;
// lamports a stake keeps beside its rent to pay for refills, topped up by its payouts (lib.rs)
export const REFILL_SOL = 100_000n;
// rewards round in seconds (math.rs), a clock hour. ROUND is how the pages say it; the minutes form is for a test
// build with short payout windows
export const WINDOW = 3_600;
export const ROUND = WINDOW === 3_600 ? "hour" : `${WINDOW / 60} minutes`;
// bytes: a new curve acct (older ones are shorter, see readCurve), a pair coin's (its pair after the rewards), a stake
// and a loan
export const CURVE_LEN = 244;
export const PAIR_CURVE_LEN = 284;
export const STAKE_LEN = 173;
export const LOAN_LEN = 97;
// payout records a stake gets when made or refilled: two weeks of hourly payouts
export const PAYOUT_RECORDS = 336;
// the pool's tags for a ring deposit and a ring transfer, the first byte of their data
export const RING_DEPOSIT = InstructionTag.ringDeposit;
export const RING_TRANSACT = InstructionTag.ringTransact;
// bump it when historyRecord learns to read more of a tx: kept records with nothing in them get read again
export const READER = 4;
// the member's wallet signs this once and the sig is the root of their ring keys, hence the phishing warning
export const KEY_MESSAGE =
  "Rings curve keys v1. Sign this only on rings.run: anyone with this signature can spend your ring balance.";
// metaplex metadata acct size, and metaplex's fee for opening one
export const METADATA_LEN = 607;
export const METADATA_FEE = 10_000_000n;

const enc = getAddressEncoder();
const dec = getAddressDecoder();
export const pda = async (seeds, program = CURVE) => (await getProgramDerivedAddress({ programAddress: program, seeds }))[0];
export const RING_CONFIG = await pda([Buffer.from("ring_auth")]);
// holds our relayer and the others set_relayers lists, the only ones who may send creations and trades. payouts
// and refills are ours alone
export const CONFIG = await pda([Buffer.from("config")]);

const sha = (...parts) => Buffer.from(sha256(Buffer.concat(parts.map((p) => Buffer.from(p)))));
export const disc = (name) => sha(`global:${name}`).subarray(0, 8);
// root of a member's keys: their wallet's sig of KEY_MESSAGE, hashed
export const ringMaster = (signature) => sha("rings-curve/master/", signature);
export const u8 = (v) => Buffer.from([v]);
export const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
export const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
export const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
export const vec = (b) => Buffer.concat([u32(b.length), Buffer.from(b)]);
const ZERO32 = new Uint8Array(32);

// a coin's accts. pairMint for a pair coin, its pair accts come in .pair
export async function curveAccounts(mint, pairMint) {
  const curve = await pda([Buffer.from("curve"), enc.encode(mint)]);
  const [poolTokens, poolBump] = await splInterfaceWithBump(mint);
  return {
    mint,
    curve,
    solVault: await pda([Buffer.from("sol"), enc.encode(mint)]),
    tokenVault: await pda([enc.encode(curve), enc.encode(TOKEN), enc.encode(mint)], ATA_PROGRAM),
    poolTokens,
    poolBump,
    ...(pairMint ? { pair: await pairAccounts(curve, pairMint) } : {}),
  };
}

// the key that owns a ring's notes. older notes are owned by the one-time key they show
export const OWNER = "owner";
// notes every payment shows (fillers stand in for the ones it doesn't spend), so also the most it can spend
export const SPENDS = 12;
// a key's id as it gets hashed: an entry number (u32), a payKey name, or OWNER
const keyId = (i) => (typeof i === "number" ? u32(i) : Buffer.from(i));
const sumOf = (notes) => notes.reduce((s, u) => s + u.amount, 0n);
const addTo = (lists, key, v) => {
  const list = lists.get(key);
  if (list) list.push(v);
  else lists.set(key, [v]);
};
const largest = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
const PAY_KEYS = ["change", "out", "refund"];
// newest txs that read() goes over again each time
const TAIL = 50;
const sameNote = (a, b) => a.key === b.key && a.asset === b.asset && a.amount === b.amount && Buffer.from(a.blinding).equals(Buffer.from(b.blinding));

function recipientBytes(r) {
  return Buffer.concat([r.viewTag, r.ownerUtxoHash, r.ringDataHash, r.txViewingPk, r.salt, vec(r.ciphertext)]);
}
const option = (b) => (b ? Buffer.concat([u8(1), b]) : u8(0));

// hash of a trade's terms: its payment signs it and the program checks it (lib.rs check_terms).
// nb: a "create-buy" signs the first buy's lamports in the relayFee slot, then the creator's key. pair trades sign the
// swap's minRate after the refund, a pair coin's first buy has no refund slot at all
const termsHash = (side, mint, tree, { relayFee, to, refund, key, minRate }) =>
  sha(
    `rings-curve/${side}`, enc.encode(mint), enc.encode(tree), u64(relayFee), to,
    side === "create-buy-pair" ? [] : option(refund), minRate === undefined ? [] : u64(minRate), key ? enc.encode(key) : [],
  );

// transfer withdraws amount of asset to `to`, an spl asset's to the token acct `to`. returns the withdrawal as prove()
// names it
async function withdrawTo(transfer, asset, amount, to, mint = asset) {
  if (asset === SOL_MINT) {
    transfer.withdraw(asset, amount, WithdrawalTarget.sol({ recipient: to }));
    return { kind: "sol", recipient: to };
  }
  const [splTokenInterface, splInterfaceBump] = await splInterfaceWithBump(mint);
  transfer.withdraw(asset, amount, WithdrawalTarget.spl({ recipientTokenAccount: to, splInterfaceBump }));
  return { kind: "spl", mint, splTokenInterface, recipientTokenAccount: to, tokenProgram: TOKEN };
}

// lib.rs link(): a payout record's bytes hashed with the hash of the ones after it
export const payoutLink = (record, next) => sha("rings-curve/payout", record, next);

// link hash of each record onward, then 32 zero bytes at the end. [0] is the stake's head
export function payoutChain(records) {
  const out = new Array(records.length + 1);
  out[records.length] = Buffer.alloc(32);
  for (let j = records.length - 1; j >= 0; j--) out[j] = payoutLink(records[j], out[j + 1]);
  return out;
}

// a member's ring: keys derived from master, and the notes (utxos) they hold. one key owns all of them, so a payment
// spends them together and leaves one. the chain sees neither: each note shows a one-time key named after the note
// its payment spends (the pool takes a tag only once, so no two notes share one, whatever tab or device made them),
// and every payment shows SPENDS notes spent. scan() rebuilds the record from the curve's history, read() keeps it
// up to date. loans, stakes and creator claims of a pair coin branch on c.pair in here; its trades and exits are in
// pairs.mjs since they price off the pool
export class RingWallet {
  constructor(client, master, registry) {
    this.client = client;
    this.master = Buffer.from(master);
    this.registry = registry;
    this.next = 0; // next entry key number
    this.utxos = [];
    // own trades, oldest first, as the history shows them
    this.trades = [];
    // stakes and loans by key; creators (coins whose creator rewards it claims) and made (coins it made) by mint
    this.stakes = new Map();
    this.loans = new Map();
    this.creators = new Map();
    this.made = new Map();
    // read() state: txs gone through, the newest of them, last entry key seen, tags made so far
    this.count = 0;
    this.tail = [];
    this.last = -1;
    this.tags = [];
    // tags of records named after keys (payout:<key>:<n> etc), cached as they're made
    this.tagsByName = {};
    // per name, the owner hashes its deposits may carry: the ring key's and the name's own
    this.ownersByName = {};
    // utxo hash -> its indexer check
    this.checks = new Map();
    // hashes unsettle() took out. they never reach the tree, so nothing waits on them
    this.gone = new Set();
    // ask the indexer about each utxo as it's added, so spending it later doesn't have to
    this.precheck = false;
    // lamports per trade piece for the relayer on top of the network cost (for proofs made ahead of clicks)
    this.proofFee = 0n;
  }

  static async create(client, master) {
    const holder = new Wallet({ identity: ShieldedKeypair.generate().shieldedAddress() });
    await backfillAssetRegistry(holder, client);
    return new RingWallet(client, master, holder.registry);
  }

  // same wallet, same keys, on any device
  static async fromSignature(client, signature) {
    return RingWallet.create(client, ringMaster(signature));
  }

  refreshAssets() {
    this.refreshing ??= (async () => {
      const holder = new Wallet({ identity: ShieldedKeypair.generate().shieldedAddress() });
      await backfillAssetRegistry(holder, this.client);
      this.registry = holder.registry;
    })().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  // OWNER's key gets cached in this.own, wich scripts/curve-older-notes.mjs swaps inside recipient(). that subclass
  // overrides add, sealedTo and ours too
  key(i) {
    if (i === OWNER && this.own) return this.own;
    const kp = ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(new Uint8Array(sha("rings-curve/key/", this.master, keyId(i)))));
    if (i === OWNER) this.own = kp;
    return kp;
  }

  // wipes key i, except OWNER's: key() caches that one and hands it out again
  drop(i, kp) {
    if (i !== OWNER) kp.destroy();
  }

  // a ring note's address: owned by the ring key, sealed to the one-time key kp
  sealedTo(kp) {
    const own = this.key(OWNER);
    return ShieldedAddress.fromPublicKeys(own.signingPublicKey(), own.nullifierPublicKey(), kp.viewingPublicKey());
  }

  blinding(i) {
    const b = new Uint8Array(sha("rings-curve/blinding/", this.master, keyId(i)));
    b[0] = 0; // below 2^248, so a canonical field element
    return b;
  }

  take() {
    return this.next++;
  }

  // name of a payment's change, out (a trade's proceeds) or refund record, by the first note it spends. also names
  // the stake or creator key a payment signs
  payKey(what, spends) {
    return `${what}:${this.nullifierOf(spends[0])}`;
  }

  // seed + address of the stake or creator key named id; txs carry its sig
  signKey(id) {
    const seed = sha("rings-curve/sign/", this.master, keyId(id));
    return { seed, address: dec.decode(ed25519.getPublicKey(seed)) };
  }

  // recipient bytes for stake key's payouts from..from+count (payout:<key>:<n>). a few ms each, so it yields every 16
  // to let the page do its other work
  async payoutRecords(key, from, count) {
    const out = [];
    for (let j = 0; j < count; j++) {
      out.push(this.recipientBytes(`payout:${key}:${from + j}`));
      if (j % 16 === 15) await new Promise((r) => setTimeout(r, 0));
    }
    return out;
  }

  // what a ring deposit for name i carries: the owner hidden in a hash, the tag, and the blinding sealed to key i
  recipient(i) {
    const kp = this.key(i);
    const blinding = this.blinding(i);
    const tx = ViewingKey.generate();
    const salt = randomSalt();
    try {
      return {
        viewTag: Buffer.from(kp.shieldedAddress().confidentialViewTag()),
        ownerUtxoHash: Buffer.from(ownerUtxoHash(this.key(OWNER).ownerHash(), blinding)),
        ringDataHash: Buffer.from(ZERO32),
        txViewingPk: Buffer.from(tx.publicKey().toBytes()),
        salt: Buffer.from(salt),
        ciphertext: Buffer.from(tx.encryptRingDeposit(kp.viewingPublicKey(), blinding, salt)),
      };
    } finally {
      tx.destroy();
      this.drop(i, kp);
    }
  }

  recipientBytes(i) {
    return recipientBytes(this.recipient(i));
  }

  add(utxo) {
    const u = { ...utxo, id: utxo.id ?? utxo.key, spent: false };
    if (typeof u.id === "number") this.next = Math.max(this.next, u.id + 1);
    // the history may have it already, read while its tx was on the way
    if (this.known(u)) return;
    if (this.gone.size) this.gone.delete(hex(this.utxoHash(u)));
    this.utxos.push(u);
    if (this.precheck) void this.indexed(u).catch(() => {});
  }

  known(note) {
    return this.utxos.find((u) => sameNote(u, note));
  }

  balance(asset) {
    return this.utxos.filter((u) => !u.spent && u.asset === asset).reduce((s, u) => s + u.amount, 0n);
  }

  // unspent notes of asset in sets one payment can spend: the ring key's, SPENDS at a time and largest first, then
  // one set per older key. even: deal the ring key's out round robin instead, so no set is all small ones
  holdings(asset, even = false) {
    const own = [];
    const older = new Map();
    for (const u of this.utxos) {
      if (u.spent || u.asset !== asset) continue;
      if (u.key === OWNER) own.push(u);
      else addTo(older, u.key, u);
    }
    own.sort((a, b) => largest(a.amount, b.amount));
    const n = Math.ceil(own.length / SPENDS);
    const sets = Array.from({ length: n }, (_, k) => setOf(even ? own.filter((_, i) => i % n === k) : own.slice(k * SPENDS, (k + 1) * SPENDS)));
    return [...sets, ...[...older.values()].map(setOf).sort((a, b) => largest(a.total, b.total))];
  }

  // the sets that pay amount: one if one set can, else all of them, for pieces. the ring key's notes go together so
  // one note is left; notes the indexer may not have yet only go in when they're needed
  payers(asset, amount) {
    const sets = this.holdings(asset);
    const own = isOwn(sets[0]) ? sets[0] : undefined;
    const ready = own && setOf(own.list.filter((u) => u.indexed || oldEnough(u)));
    const older = sets.filter((h) => !isOwn(h) && h.total >= amount).at(-1);
    const one = ready && leavesSome(ready.total, amount) ? ready : own?.total >= amount ? own : older;
    return one ? [one] : sets;
  }

  // spends as the record has them now (a rescan makes new objects), undefined once any is spent or gone
  current(spends) {
    const out = [];
    for (const s of spends) {
      const u = this.known(s);
      if (!u || u.spent) return undefined;
      out.push(u);
    }
    return out;
  }

  /**
   * Proves a ring transfer that withdraws `amount` of `asset` to `to` (a wallet for SOL, a token acct for tokens) and
   * leaves the rest as one note. It spends all of `spends`, one payers() set, since a proof carries one owner's sig.
   * trade = { side, mint, relayFee }: also signs that trade's terms, returned as .terms. expiry is unix s, prover
   * another sdk client to prove with. It gets one more go at most, marked by retried: with the notes as they are now
   * if they got put right while it waited on them (a trade landed differently than first heard), or with the same
   * notes once the indexer has them. Notes that aren't current or indexed throw an error with settling: true, a proof
   * the indexer still can't back after that throws the prover's own error.
   */
  async withdrawal({ asset, amount, to, payer, mint, spends, trade, expiry, prover }, retried = false) {
    const settling = () => Object.assign(new Error("Your last trade is still settling: try again in a moment."), { settling: true });
    const again = (notes) => this.withdrawal({ asset, amount, to, payer, mint, spends: notes, trade, expiry, prover }, true);
    spends ??= this.payers(asset, amount).find((h) => h.total >= amount)?.list;
    if (!spends) throw new Error(`no one payment can make ${amount} of ${asset}; pay in pieces`);
    const list = this.current(spends);
    if (!list || sumOf(list) < amount) throw settling();
    if ((await Promise.all(list.map((u) => this.indexed(u)))).includes(false)) {
      const fresh = list.map((s) => this.utxos.find((u) => !u.spent && u.asset === asset && u.id === s.id));
      if (retried || fresh.includes(undefined) || fresh.every((u, i) => u === list[i])) throw settling();
      return again(fresh);
    }
    const { key } = list[0];
    const kp = this.key(key);
    const inputs = list.map((u) => this.input(u, kp));
    const transfer = ConfidentialTransfer.compact(kp.shieldedAddress(), inputs, payer).withRingProgramId(CURVE);
    // always one real output, a zero one if nothing's left: padding alone would publish the spender's tag
    const rest = sumOf(list) - amount;
    const restId = this.payKey("change", list);
    const restKp = this.key(restId);
    transfer.send(this.sealedTo(restKp), asset, rest);
    const withdrawal = await withdrawTo(transfer, asset, amount, to, mint ?? asset);
    const terms = trade && (await this.terms(trade, list));
    let proven;
    try {
      proven = await this.prove(transfer, kp, payer, withdrawal, { label: restKp, expiry, prover, terms: terms?.hash });
    } catch (e) {
      // an input old enough to skip the indexer check, but the indexer still lacks it: wait for it, then prove again
      if (retried || e?.code !== "CLIENT_INDEXER_PROOF_DATA_NOT_READY") throw e;
      for (const u of list) if (!(await untilIndexed(this.client, this.utxoHash(u), 60_000))) throw e;
      return again(list);
    } finally {
      restKp.destroy();
      this.drop(key, kp);
    }
    const { data, accounts, outputs } = proven;
    return { data, accounts, spends: list, rest: { key: OWNER, id: restId, asset, amount: rest, blinding: this.ours(outputs, rest).blinding }, terms };
  }

  // the terms a payment spending list signs for trade (lib.rs check_terms), hash = what actually gets signed.
  // a trade: relay fee + the records its proceeds and refund go to. a create: the creator key, named after the payment
  // unless trade.key gives another. a stake: its key, relay fee and the head of the payout records that come with it.
  // a loan: its key, relay fee and the record it lends into. a repay: just the loan (trade.key), which signs the rest
  async terms(trade, list) {
    const { side, mint, relayFee = 0n } = trade;
    const signs = side === "stake" ? "stake" : side === "borrow" ? "loan" : trade.creator ? "creator" : undefined;
    const key = signs && (signs === "creator" && trade.key ? trade.key : this.signKey(this.payKey(signs, list)).address);
    if (side === "create") return { relayFee, key, hash: sha("rings-curve/create", enc.encode(mint), enc.encode(key)) };
    if (side === "create-pair") return { relayFee, key, hash: sha("rings-curve/create-pair", enc.encode(mint), enc.encode(trade.pairMint), enc.encode(key)) };
    if (side === "stake") {
      const records = await this.payoutRecords(key, 0, trade.records ?? PAYOUT_RECORDS);
      const head = payoutChain(records)[0];
      return { relayFee, key, head, records, hash: sha("rings-curve/stake", enc.encode(mint), u64(relayFee), enc.encode(key), head) };
    }
    if (side === "borrow") {
      const to = this.recipientBytes(this.payKey("out", list));
      return { relayFee, key, to, hash: sha("rings-curve/borrow", enc.encode(mint), enc.encode(this.client.tree), u64(relayFee), to, enc.encode(key)) };
    }
    if (side === "repay") return { relayFee, key: trade.key, hash: sha("rings-curve/repay", enc.encode(mint), enc.encode(trade.key)) };
    const t = {
      relayFee,
      to: this.recipientBytes(this.payKey("out", list)),
      // every buy gets one, there's no knowing which buy bonds
      refund: side === "buy" || side === "buy-pair" ? this.recipientBytes(this.payKey("refund", list)) : undefined,
      key,
      minRate: trade.minRate,
    };
    return { ...t, hash: termsHash(side, mint, this.client.tree, t) };
  }

  ours(outputs, amount) {
    const mine = Buffer.from(this.key(OWNER).ownerHash());
    const out = outputs.find((o) => o.amount === amount && o.ownerAddress && mine.equals(Buffer.from(o.ownerAddress.ownerHash())));
    if (!out) throw new Error("the ring's output not found");
    return out;
  }

  // main pool -> ring: owner's notes there (a synced Wallet's unspent SOL) become one ring note, minus relayFee, which
  // reaches the relayer through exit with the relayer as to. the main pool shows that owner spent, not how much.
  // notes move whole, so split them in the main pool first
  async topUp({ owner, notes, relayer, relayFee, asset = SOL_MINT }) {
    const total = notes.reduce((s, n) => s + n.utxo.amount, 0n);
    if (total <= relayFee) throw new Error("the notes don't cover the relay fee");
    const inputs = notes.map((n) => ProofInputUtxo.fromKeypair(n.utxo, owner, {}, this.client.treeId));
    const transfer = ConfidentialTransfer.compact(owner.shieldedAddress(), inputs, relayer).withRingProgramId(CURVE);
    const id = this.take();
    const kp = this.key(id);
    const amount = total - relayFee;
    transfer.send(this.sealedTo(kp), asset, amount);
    // the fee goes through the relayer's exit vault, a token's through the vault's token acct
    const vault = await exitVault(relayer);
    const withdrawal = await withdrawTo(transfer, asset, relayFee, asset === SOL_MINT ? vault : await tokenAccount(vault, asset));
    try {
      const { data, accounts, outputs } = await this.prove(transfer, owner, relayer, withdrawal, { label: kp });
      return { data, accounts, spends: notes, utxo: { key: OWNER, id, asset, amount, blinding: this.ours(outputs, amount).blinding } };
    } finally {
      kp.destroy();
    }
  }

  // proves transfer as a ring transfer owner signs inside the proof, for payer (the relayer) to send. its note goes
  // under label's tag; fillers pad it to SPENDS notes and expiry (unix s) + the terms hash go into what owner signs
  async prove(transfer, owner, payer, withdrawal, { label, expiry, terms, prover = this.client }) {
    const prepared = transfer.prepare();
    // the sdk would use the owner's tag, the same on every note
    const viewTag = label.shieldedAddress().confidentialViewTag();
    const first = hex(prepared.firstNullifier);
    const txKey = owner.viewingKey().transactionViewingKey(prepared.firstNullifier);
    const salt = randomSalt();
    let proofInputs;
    try {
      proofInputs = prepared.finalize({
        txViewingPublicKey: txKey.publicKey(),
        salt,
        payload: encodeConfidentialSlots(prepared.outputs, this.registry, txKey, salt).map((slot) => slot && { ...slot, viewTag }),
        instructionDiscriminator: RING_TRANSACT,
      });
    } finally {
      txKey.destroy();
    }
    const proven = await inTurn(() =>
      prover.proveAnonymousRingTransact({
        proofInputs: filled(proofInputs, { expiry, terms, blinding: (i) => this.blinding(`filler${i}:${first}`) }),
        ringProgramId: CURVE,
        owner,
        keys: LocalKeys.fromKeypair(owner, prover.proofService),
      }),
    );
    if (proven.ownerSigners.length > 0) throw new Error("the proof wants a signer: it would name an owner");
    // the pool refuses a ring payment that carries the prover's attestation
    const { attestation: _, ...payment } = proven.data;
    const data = Buffer.concat([u8(RING_TRANSACT), Buffer.from(encodeTransactInstructionData(payment))]);
    const accounts = (
      await ringTransactAccounts({
        payer,
        inputTrees: [this.client.tree],
        outputTree: this.client.tree,
        ringAuth: RING_CONFIG,
        inputs: proven.data.inputs,
        treeContexts: proven.data.treeContexts,
        withdrawal,
      })
    ).map((a) => ({ address: a.address, role: a.role }));
    return { data, accounts, outputs: prepared.outputs };
  }

  // u as a proof input, kp = its owner's key
  input(u, kp) {
    const utxo = new Utxo({ owner: kp.signingPublicKey(), asset: u.asset, amount: u.amount, blinding: u.blinding, ringProgramId: CURVE });
    return ProofInputUtxo.fromKeypair(utxo, kp, {}, this.client.treeId);
  }

  utxoHash(u) {
    const kp = this.key(u.key);
    try {
      return this.input(u, kp).hash();
    } finally {
      this.drop(u.key, kp);
    }
  }

  // can the indexer prove u yet; proofs of new notes wait on this. once found it's never asked again, and a note from
  // a block over a minute old isn't asked about at all: asking would only tell the proxy which note is about to be
  // spent (withdrawal checks again if the prover disagrees)
  async indexed(u, ms = 60_000) {
    if (u.indexed || oldEnough(u)) return true;
    const hash = this.utxoHash(u);
    const id = hex(hash);
    let check = this.checks.get(id);
    if (!check) {
      check = untilIndexed(this.client, hash, ms, () => this.gone.has(id));
      this.checks.set(id, check);
      void check.then((ok) => {
        if (!ok) this.checks.delete(id);
      });
    }
    u.indexed = await check;
    return u.indexed;
  }

  // the tx landed: spends get marked spent, the new notes (zero ones skipped) go in. returns those, for unsettle
  settle(spends, ...created) {
    for (const s of spends) this.mark(s, true);
    const made = created.filter((c) => c && c.amount > 0n);
    for (const c of made) this.add(c);
    return made;
  }

  // undoes settle for a tx that didn't land as first heard, except what the history shows (eg another tab's payment
  // from the same note)
  unsettle(spends, made = []) {
    for (const s of spends) if (!this.known(s)?.final) this.mark(s, false);
    for (const n of made) {
      const u = this.known(n);
      if (!u || u.seen) continue;
      this.gone.add(hex(this.utxoHash(u)));
      this.utxos.splice(this.utxos.indexOf(u), 1);
    }
  }

  // sets spent on u and on the record's own entry for it (a rescan makes new objects)
  mark(u, spent) {
    u.spent = spent;
    const mine = this.known(u);
    if (mine) mine.spent = spent;
  }

  // the payments that make amount: one, or pieces (payers) with the last one partial
  plan(asset, amount) {
    if (amount <= 0n) throw new Error("nothing to pay");
    const pieces = [];
    let left = amount;
    for (const { list, total } of this.payers(asset, amount)) {
      if (left === 0n) break;
      const part = total < left ? total : left;
      pieces.push({ list, amount: part });
      left -= part;
    }
    if (left > 0n) throw new Error(`the ring holds ${this.balance(asset)} of ${asset}, not ${amount}`);
    return pieces;
  }

  // relay fee of a trade payment: network cost + proofFee
  async tradeFee() {
    return (await relayCost(this.client)) + this.proofFee;
  }

  // pieces for a buy of amount lamports: plan()'s, minus those under twice their relay fee (unless that's all of
  // them). one that would leave under 1% of its notes gets cut like a sell (cutPart), since what the notes held is
  // what they were sold or added for
  async buyPlan(amount) {
    const plan = this.plan(SOL_MINT, amount).map((p) => {
      const total = sumOf(p.list);
      return leavesSome(total, p.amount) ? p : { ...p, amount: cutPart(p.amount, total) };
    });
    const fee = await this.tradeFee();
    const worth = plan.filter((p) => p.amount >= 2n * fee);
    return worth.length ? worth : plan;
  }

  // buyPlan's pieces, each w/ its relay fee, spend (what reaches the curve) and prove(expiry, prover) for its payment.
  // there's no price in a payment, so it can be proved ahead of the click
  async buyProofs({ c, amount, relayer }) {
    const plan = await this.buyPlan(amount);
    const relayFee = await this.tradeFee();
    return plan.map((p) => {
      const spend = p.amount - relayFee;
      return {
        ...p,
        relayFee,
        spend,
        prove: async (expiry, prover) => {
          if (spend <= 0n) throw new Error("Too small to cover its relay fee.");
          const trade = { side: "buy", mint: c.mint, relayFee };
          return this.withdrawal({ asset: SOL_MINT, amount: p.amount, to: c.solVault, payer: relayer, spends: p.list, trade, expiry, prover });
        },
      };
    });
  }

  // piece i of buyProofs once pay is proved, ready to send at reserves. its min out is what it gets if every other
  // piece lands first, less slippageBps
  buyPiece(c, proofs, i, pay, { reserves, relayer, slippageBps = 100n }) {
    const p = proofs[i];
    const piece = { pay, relayFee: p.relayFee, spend: p.spend, to: this.payKey("out", pay.spends), refund: this.payKey("refund", pay.spends) };
    const others = proofs.filter((o, j) => j !== i && o.spend > 0n).map((o) => o.spend).reduce(afterSpend, reserves);
    piece.minTokensOut = lessSlippage(quoteBuy(others, piece.spend).tokensOut, slippageBps);
    piece.ix = buyIx(c, this.client.tree, pay, { minTokensOut: piece.minTokensOut, relayer });
    return piece;
  }

  // a buy of amount lamports, one buy per piece, each its own payment w/ its own relay fee, refund key and min out.
  // the mins only need the plan and the reserves, so each piece gets built as soon as its own proof is done.
  // curve (the reserves) can be a promise. bought() books a piece once it lands
  async buyInPieces({ c, curve, amount, relayer, slippageBps = 100n }) {
    const proofs = await this.buyProofs({ c, amount, relayer });
    return Promise.all(proofs.map(async (p, i) => this.buyPiece(c, proofs, i, await p.prove(), { reserves: await curve, relayer, slippageBps })));
  }

  // books a landed buy piece from its logs: the tokens, plus the SOL it didn't need on the buy that bonds
  bought(p, logs, mint) {
    const ev = tradeEvent(logs);
    const back = p.spend - ev.sol;
    p.made = this.settle(
      p.pay.spends,
      p.pay.rest,
      { key: OWNER, id: p.to, asset: mint, amount: ev.tokens, blinding: this.blinding(p.to) },
      back > 0n ? { key: OWNER, id: p.refund, asset: SOL_MINT, amount: back, blinding: this.blinding(p.refund) } : undefined,
    );
    return ev;
  }

  // pieces for a sell of amount, one per note set. selling everything goes whole. otherwise (payers) no piece empties
  // its set or sells an exact share of it, either would show which buys made it: each is cut to 3 significant figures
  // and the rest stays in the ring. with more than one set, pieces that wouldn't bring 10x their relay fee at curve are
  // dropped; 2x if that would leave over a twentieth unsold, or when selling it all
  async sellPlan(mint, amount, curve, worth = (r, part) => quoteSell(r, part).solOut) {
    if (amount <= 0n) throw new Error("nothing to sell");
    const held = this.balance(mint);
    if (amount > held) throw new Error(`the ring holds ${held} of ${mint}, not ${amount}`);
    const all = amount === held;
    const sets = all ? this.holdings(mint, true) : this.payers(mint, amount);
    const partOf = (want, total) => (all ? total : cutPart(want < total ? want : total, total));
    const tooSmall = new Error("Too small to cover the relay fee.");
    const r = await curve;
    // dust has no quote, the curve pays nothing for it
    const brings = (part) => {
      try {
        return worth(r, part);
      } catch {
        return 0n;
      }
    };
    const fee = await this.tradeFee();
    if (sets.length === 1) {
      const part = partOf(amount, sets[0].total);
      if (brings(part) <= fee) throw tooSmall;
      return [{ list: sets[0].list, amount: part }];
    }
    let pieces;
    for (const times of all ? [2n] : [10n, 2n]) {
      pieces = [];
      let left = amount;
      for (const { list, total } of sets) {
        if (left <= 0n) break;
        const part = partOf(left, total);
        if (brings(part) < times * fee) continue;
        pieces.push({ list, amount: part });
        left -= part;
      }
      if (left * 20n <= amount) break;
    }
    if (!pieces.length) throw tooSmall;
    return pieces;
  }

  // like buyProofs, for a sellPlan
  async sellProofs({ c, plan, relayer }) {
    const relayFee = await this.tradeFee();
    return plan.map((p) => ({
      ...p,
      tokens: p.amount,
      relayFee,
      prove: (expiry, prover) => this.tokenPayment({ side: "sell", c, p, relayFee, relayer, expiry, prover }),
    }));
  }

  // like buyPiece: the min assumes every other piece sells first
  sellPiece(c, proofs, i, pay, { reserves, relayer, slippageBps = 100n }) {
    const p = proofs[i];
    const others = proofs.filter((_, j) => j !== i).reduce((r, o) => afterSell(r, quoteSell(r, o.amount)), reserves);
    const worst = quoteSell(others, p.amount).solOut - p.relayFee;
    if (worst <= 0n) throw new Error("Too small to cover the relay fee.");
    const piece = { pay, tokens: p.amount, relayFee: p.relayFee, to: this.payKey("out", pay.spends), minSolOut: lessSlippage(worst, slippageBps) };
    piece.ix = sellIx(c, this.client.tree, pay, { minSolOut: piece.minSolOut, relayer });
    return piece;
  }

  // a sell of amount tokens of c, in sellPlan's pieces unless plan is given, built like buyInPieces. sold() books one
  async sellInPieces({ c, curve, amount, plan, relayer, slippageBps = 100n }) {
    plan ??= await this.sellPlan(c.mint, amount, curve);
    const proofs = await this.sellProofs({ c, plan, relayer });
    return Promise.all(proofs.map(async (p, i) => this.sellPiece(c, proofs, i, await p.prove(), { reserves: await curve, relayer, slippageBps })));
  }

  // sellPlan priced by what the floor ({ held, supply }) pays
  handInPlan(mint, amount, floor) {
    return this.sellPlan(mint, amount, floor, (f, part) => quoteHandIn(f.held, f.supply, part));
  }

  async handInProofs({ c, plan, relayer }) {
    const relayFee = await this.tradeFee();
    return plan.map((p) => ({
      ...p,
      tokens: p.amount,
      relayFee,
      prove: (expiry, prover) => this.tokenPayment({ side: "hand-in", c, p, relayFee, relayer, expiry, prover }),
    }));
  }

  // the floor per token never drops, so what it's quoted now is a safe min
  handInPiece(c, proofs, i, pay, { floor, relayer }) {
    const p = proofs[i];
    const least = quoteHandIn(floor.held, floor.supply, p.amount) - p.relayFee;
    if (least <= 0n) throw new Error("Too small to cover the relay fee.");
    const piece = { pay, tokens: p.amount, relayFee: p.relayFee, to: this.payKey("out", pay.spends), minSolOut: least };
    piece.ix = handInIx(c, this.client.tree, pay, { minSolOut: least, relayer });
    return piece;
  }

  // hands in amount tokens of c at floor, in handInPlan's pieces (or plan's). handedIn() books one
  async handInInPieces({ c, floor, amount, plan, relayer }) {
    plan ??= await this.handInPlan(c.mint, amount, floor);
    const proofs = await this.handInProofs({ c, plan, relayer });
    return Promise.all(proofs.map(async (p, i) => this.handInPiece(c, proofs, i, await p.prove(), { floor: await floor, relayer })));
  }

  // a sell or hand-in payment, the two only differ in the side they sign: p's notes pay p.amount of c's tokens into
  // the curve's token acct
  tokenPayment({ side, c, p, relayFee, relayer, expiry, prover }) {
    const trade = { side, mint: c.mint, relayFee };
    return this.retryUnlisted(() => this.withdrawal({ asset: c.mint, amount: p.amount, to: c.tokenVault, payer: relayer, mint: c.mint, spends: p.list, trade, expiry, prover }));
  }

  // books a landed hand in from its HandedIn event. what it paid (asset: a pair coin's floor pays in that) is in the
  // ring already, net of the relay fee
  handedIn(p, logs, asset = SOL_MINT) {
    const ev = handedInEvent(logs);
    p.made = this.settle(p.pay.spends, p.pay.rest, { key: OWNER, id: p.to, asset, amount: ev.sol, blinding: this.blinding(p.to) });
    return ev;
  }

  // runs pay, a payment of a coin's tokens. a coin made after the asset list was read isn't in it (UNKNOWN_MINT), so
  // refresh the list once and pay again
  async retryUnlisted(pay) {
    try {
      return await pay();
    } catch (e) {
      if (!/UNKNOWN_MINT/.test(`${e?.code ?? ""} ${e?.message ?? ""}`)) throw e;
      await this.refreshAssets();
      return pay();
    }
  }

  // how many stakes it takes to stake all of mint, one stake being what one payment can spend
  stakesFor(mint) {
    return this.holdings(mint, true).filter((h) => h.total >= MIN_STAKE).length;
  }

  /**
   * Plans a stake of about `amount` tokens of c (a coin whose rewards go to its holders): one note set, cut like a sell
   * (cutPart) so no buy shows in it, or whole when amount is all the ring holds (then it's stakesFor stakes, one after
   * another), plus the stake key named after the set and its address.
   * The holder's SOL opens the stake and goes to that address first: rent + REFILL_SOL (back when it ends) and
   * relayFee, its network cost w/ the stake key's sig. short = what the address still lacks. A set whose address
   * already holds more (a stake that didn't land after its SOL did) goes first.
   */
  async stakePlan({ c, amount }) {
    const [p, rent, cost] = await Promise.all([this.parked(c, amount, "stake", stakeAddress), stakeRent(this.client), relayCost(this.client)]);
    if (p.tokens < MIN_STAKE) throw new Error("Stake at least one token.");
    const relayFee = cost + SIGNATURE_FEE;
    const need = rent + REFILL_SOL + relayFee;
    return { list: p.list, tokens: p.tokens, key: p.key, address: p.address, relayFee, short: p.has < need ? need - p.has : 0n };
  }

  // a stake's or loan's note set: about amount of c's tokens, the key named `what` after them and its address
  // (addressOf), has = the SOL already there. a set whose address holds the most goes first
  async parked(c, amount, what, addressOf) {
    const all = amount === this.balance(c.mint);
    const sets = this.holdings(c.mint, all);
    if (!sets.length) throw new Error("None of this coin in your ring.");
    const fit = sets.filter((h) => h.total >= amount);
    const from = fit.length ? fit : sets.slice(0, 1);
    const keys = from.map((h) => this.signKey(this.payKey(what, h.list)).address);
    const at = await Promise.all(keys.map((k) => addressOf(c.mint, k)));
    const got = await this.client.solanaRpc.getMultipleAccounts(at, { encoding: "base64", commitment: "confirmed" }).send();
    const has = got.value.map((a) => (a?.owner === SYSTEM ? BigInt(a.lamports) : 0n));
    let i = from.length - 1;
    for (let j = i - 1; j >= 0; j--) if (has[j] > has[i]) i = j;
    const set = from[i];
    return { list: set.list, tokens: all ? set.total : cutPart(amount < set.total ? amount : set.total, set.total), key: keys[i], address: at[i], has: has[i] };
  }

  // A loan on about `amount` tokens of c (a loans coin), its notes picked like a stake's. The holder's SOL opens the
  // loan acct first: its rent, back on repay, and relayFee, the borrow's network cost w/ the loan key's sig. short =
  // what its address still lacks.
  async loanPlan({ c, amount }) {
    const [p, rent, cost] = await Promise.all([this.parked(c, amount, "loan", loanAddress), loanRent(this.client), relayCost(this.client)]);
    const relayFee = cost + SIGNATURE_FEE;
    const need = rent + relayFee;
    return { list: p.list, tokens: p.tokens, key: p.key, address: p.address, relayFee, short: p.has < need ? need - p.has : 0n };
  }

  // the payment for a loanPlan: its tokens into the curve's token acct, signing the loan key, the record the loan goes
  // into and relayFee. minOut = what it's quoted now (quoteLoan), what a token borrows never drops. the loan key
  // signs the tx too, seed is its
  async borrowPiece({ c, plan, relayer, minOut }) {
    const trade = { side: "borrow", mint: c.mint, relayFee: plan.relayFee };
    const pay = await this.retryUnlisted(() => this.withdrawal({ asset: c.mint, amount: plan.tokens, to: c.tokenVault, payer: relayer, mint: c.mint, spends: plan.list, trade }));
    const ix = await (c.pair ? borrowPairIx : borrowIx)(c, this.client.tree, pay, { minOut, relayer });
    const seed = this.signKey(this.payKey("loan", pay.spends)).seed;
    return { pay, tokens: plan.tokens, relayFee: plan.relayFee, key: pay.terms.key, to: this.payKey("out", pay.spends), minOut, ix, seed };
  }

  // books a landed loan from its Borrowed event, what it lent (asset: a pair coin's lends in that) goes in the ring.
  // kept like this until the history has it
  borrowed(p, logs, asset = SOL_MINT) {
    const ev = borrowedEvent(logs);
    p.made = this.settle(p.pay.spends, p.pay.rest, { key: OWNER, id: p.to, asset, amount: ev.amount, blinding: this.blinding(p.to) });
    if (!this.loans.has(p.key)) this.loans.set(p.key, newLoan({ key: p.key, id: this.payKey("loan", p.pay.spends), mint: ev.mint, tokens: ev.tokens, owed: ev.amount, sig: "", slot: 0 }));
    return ev;
  }

  // the payment that pays loan back on c: exactly what it owes into the SOL vault (a pair coin's pair vault), signed
  // for that loan only
  repayment(c, loan, relayer) {
    const trade = { side: "repay", mint: c.mint, key: loan.key };
    const [asset, to] = c.pair ? [c.pair.mint, c.pair.vault] : [SOL_MINT, c.solVault];
    return this.retryUnlisted(() => this.withdrawal({ asset, amount: loan.owed, to, payer: relayer, mint: c.pair?.mint, trade }));
  }

  // loan's repay on c for relayer to send, pay = its repayment. the tokens and the loan acct's SOL come back into
  // records named after its key, which signs it (keySignedTx)
  repayIx(c, loan, pay, { relayer, relayFee }) {
    const o = { key: loan.key, tree: this.client.tree, relayer, tokensTo: this.recipientBytes(`repay-tokens:${loan.key}`), solTo: this.recipientBytes(`repay-sol:${loan.key}`), relayFee };
    return (c.pair ? repayPairIx : repayIx)(c, pay, o);
  }

  // books a landed repay: its payment, then from its Repaid event the tokens and the loan acct's SOL back in the ring
  repaid(loan, pay, ev, sig) {
    const back = (id, asset, amount) => (amount > 0n ? { key: OWNER, id, asset, amount, blinding: this.blinding(id) } : undefined);
    loan.ended ??= { sig, amount: ev.amount, fee: ev.fee, time: Number(ev.time) };
    return this.settle(pay.spends, pay.rest, back(`repay-tokens:${loan.key}`, loan.mint, ev.tokens), back(`repay-sol:${loan.key}`, SOL_MINT, ev.back));
  }

  // the payment for a stakePlan: its tokens into the curve's token acct, signing the stake key, the head of its
  // payout records (PAYOUT_RECORDS of them unless records says) and relayFee, which the stake pays the relayer out of
  // the SOL at its address. the stake key signs the tx too, seed is its
  async stakePiece({ c, plan, relayer, records = PAYOUT_RECORDS }) {
    const trade = { side: "stake", mint: c.mint, relayFee: plan.relayFee, records };
    const pay = await this.retryUnlisted(() => this.withdrawal({ asset: c.mint, amount: plan.tokens, to: c.tokenVault, payer: relayer, mint: c.mint, spends: plan.list, trade }));
    const seed = this.signKey(this.payKey("stake", pay.spends)).seed;
    return { pay, tokens: plan.tokens, relayFee: plan.relayFee, key: pay.terms.key, ix: await stakeIx(c, relayer, pay), seed };
  }

  // books a landed stake. it's kept like this until the history has it
  staked(p, { sig, slot }, mint) {
    p.made = this.settle(p.pay.spends, p.pay.rest);
    if (!this.stakes.has(p.key)) this.stakes.set(p.key, newStake({ key: p.key, id: this.payKey("stake", p.pay.spends), mint, tokens: p.tokens, sig, slot }));
  }

  // unstake of s (one of stakes) for relayer to send: its tokens, and the SOL it opened on plus what it earned, back
  // into records named after its key. a pair coin's earnings go into their own. dueTo = the config's relayer. the
  // stake key signs it (keySignedTx)
  unstakeIx(c, s, { relayer, dueTo, relayFee }) {
    const tokensTo = this.recipientBytes(`unstake-tokens:${s.key}`);
    const solTo = this.recipientBytes(`unstake-sol:${s.key}`);
    const o = { key: s.key, tree: this.client.tree, relayer, dueTo, tokensTo, solTo, relayFee };
    return c.pair ? unstakePairIx(c, { ...o, pairTo: this.recipientBytes(`unstake-pair:${s.key}`) }) : unstakeIx(c, o);
  }

  // books a landed unstake from its UnstakeEvent. pair: a pair coin's mint and the SOL its stake held less the fees
  // (its event's amount is the earnings, in that coin)
  unstaked(s, ev, sig, pair) {
    const back = (id, asset, amount) => (amount > 0n ? { key: OWNER, id, asset, amount, blinding: this.blinding(id) } : undefined);
    const tokens = back(`unstake-tokens:${s.key}`, s.mint, ev.tokens);
    const made = pair
      ? this.settle([], tokens, back(`unstake-pair:${s.key}`, pair.mint, ev.amount), back(`unstake-sol:${s.key}`, SOL_MINT, pair.sol))
      : this.settle([], tokens, back(`unstake-sol:${s.key}`, SOL_MINT, ev.amount));
    s.ended ??= { sig, amount: ev.amount, fee: ev.fee, time: Number(ev.time) };
    return made;
  }

  // the creator's claim number index on c (the curve's rewards.claims) for relayer to send, into a record named after
  // the key and the number. the creator key signs it. a pair coin's relay fee goes to relayerPair, the relayer's acct
  // of the pair coin
  claimIx(c, creator, { relayer, relayFee, index, relayerPair }) {
    const o = { key: creator.key, tree: this.client.tree, relayer, to: this.recipientBytes(`claim:${creator.key}:${index}`), relayFee };
    return c.pair ? claimCreatorPairIx(c, { ...o, relayerPair }) : claimCreatorIx(c, o);
  }

  // books a landed claim from its CreatorClaimed event. index = the number its record was made for, asset = a pair
  // coin's pair mint
  claimed(creator, ev, sig, index = ev.index, asset = SOL_MINT) {
    const id = `claim:${creator.key}:${index}`;
    creator.claims.set(ev.index, { sig, amount: BigInt(ev.amount), fee: BigInt(ev.fee), time: Number(ev.time) });
    return this.settle([], { key: OWNER, id, asset, amount: BigInt(ev.amount), blinding: this.blinding(id) });
  }

  // signing seed of a stake or creator entry
  seedOf(entry) {
    return this.signKey(entry.id).seed;
  }

  sold(p, logs) {
    const ev = tradeEvent(logs);
    p.made = this.settle(p.pay.spends, p.pay.rest, { key: OWNER, id: p.to, asset: SOL_MINT, amount: ev.sol - ev.relayFee, blinding: this.blinding(p.to) });
    return ev;
  }

  // amount lamports out to the wallet to, one exit per piece, each ready once proved. pieces under twice their relay
  // fee stay in the ring unless all of them are. nb: into an empty wallet the first one to land has to cover rent
  async exitPieces({ to, amount, relayer }) {
    const vault = await exitVault(to);
    const plan = this.plan(SOL_MINT, amount);
    const relayFee = await relayCost(this.client);
    const worth = plan.filter((p) => p.amount >= 2n * relayFee);
    return (worth.length ? worth : plan).map(({ list, amount }) => ({
      amount,
      ready: (async () => {
        const pay = await this.withdrawal({ asset: SOL_MINT, amount, to: vault, payer: relayer, spends: list });
        return { pay, relayFee, amount, ix: await exitIx(to, pay, { relayer, relayFee }) };
      })(),
    }));
  }

  async exitInPieces(o) {
    return Promise.all((await this.exitPieces(o)).map((p) => p.ready));
  }

  exited(p) {
    p.made = this.settle(p.pay.spends, p.pay.rest);
  }

  // the sets that keep one payment from spending all the SOL: each older key's notes, and the ring key's smallest
  // once it has more than SPENDS. only those worth 10x fee, each to be moved in as one note (moveIn)
  strays(fee) {
    const sets = this.holdings(SOL_MINT);
    if (sets.length < 2) return [];
    const own = sets.filter(isOwn).flatMap((h) => h.list);
    const apart = [...sets.filter((h) => !isOwn(h)), ...(own.length > SPENDS ? [setOf(own.slice(-SPENDS))] : [])];
    return apart.filter((h) => h.total >= 10n * fee);
  }

  // payments it takes until no strays are left (older notes moved in can push the ring key past SPENDS again)
  moves(fee) {
    const sets = this.holdings(SOL_MINT);
    if (sets.length < 2) return 0;
    const older = sets.filter((h) => !isOwn(h) && h.total >= 10n * fee).map((h) => h.total - fee);
    const own = [...sets.filter(isOwn).flatMap((h) => h.list.map((u) => u.amount)), ...older];
    let n = older.length;
    while (own.length > SPENDS) {
      const total = own.sort(largest).splice(-SPENDS).reduce((s, x) => s + x, 0n);
      if (total < 10n * fee) break;
      own.push(total - fee);
      n++;
    }
    return n;
  }

  // makes one strays() set a single ring-key note: the payment is just its relay fee, which reaches the relayer through
  // exit with the relayer as to, and the rest is change. exited() books it
  async moveIn({ list }, { relayer, prover }) {
    const relayFee = await relayCost(this.client);
    const pay = await this.withdrawal({ asset: SOL_MINT, amount: relayFee, to: await exitVault(relayer), payer: relayer, spends: list, prover });
    return { pay, relayFee, ix: await exitIx(relayer, pay, { relayer }) };
  }

  // what spending u publishes, cached on u
  nullifierOf(u) {
    if (u.nullifier) return u.nullifier;
    const kp = this.key(u.key);
    try {
      u.nullifier = hex(this.input(u, kp).nullifier());
      return u.nullifier;
    } finally {
      this.drop(u.key, kp);
    }
  }

  tagOf(i) {
    const kp = this.key(i);
    try {
      return hex(kp.shieldedAddress().confidentialViewTag());
    } finally {
      this.drop(i, kp);
    }
  }

  // the note named i in a tx's deposit or transfer output (opened w/ kp, key i's viewing key), owned by the ring key
  // or, for older notes, by key i, as its hash says. undefined if it isn't ours, null if its asset isn't listed yet
  opened(kp, i, { deposit, output }) {
    try {
      const owners = [[OWNER, this.key(OWNER)], [i, kp]];
      if (deposit) {
        // anyone can copy a tag onto deposits of their own, so the owner hash has to match (hashed once per name)
        const hashes = (this.ownersByName[i] ??= owners.map(([, o]) => hex(ownerUtxoHash(o.ownerHash(), this.blinding(i)))));
        const at = hashes.indexOf(hex(deposit.ownerUtxoHash));
        // with ring data it's some other note, one the ring couldn't spend
        if (at < 0 || deposit.ringData.some((b) => b !== 0)) return undefined;
        const [key, owner] = owners[at];
        const u = { id: i, asset: deposit.asset, amount: deposit.amount, blinding: this.blinding(i) };
        return { key, ...u, nullifier: hex(this.input(u, owner).nullifier()) };
      }
      const d = output.data;
      if (!d || d.length < 6 + 33 || d[0] !== 1 || d.readUInt32LE(1) !== d.length - 5 || d[5] !== RING_SCHEME) return undefined;
      const v = decodeConfidential(
        kp.viewingKey().decryptUtxo(
          new Uint8Array(d.subarray(6 + 33)),
          X25519PublicKey.fromBytes(new Uint8Array(output.txViewingPk)),
          new Uint8Array(output.salt),
          output.index,
        ),
      );
      const u = { id: i, asset: this.registry.resolve(v.assetId), amount: v.amount, blinding: new Uint8Array(v.blinding) };
      for (const [key, owner] of owners) {
        const input = this.input(u, owner);
        if (Buffer.from(input.hash()).equals(output.utxoHash)) return { key, ...u, nullifier: hex(input.nullifier()) };
      }
      return undefined;
    } catch (e) {
      return e?.code === "TRANSACTION_UNKNOWN_ASSET" ? null : undefined;
    }
  }

  /**
   * Rebuilds the record from all of the curve's txs (curveHistory), from the master alone. Entry keys get remade in
   * order and looked up by tag until `gap` keys past the last one seen; a payment is found by the nullifier of a note
   * it spends, and what it made by the keys that nullifier names (payKey). creators: coins whose claims use keys under
   * other names, their notes get looked for too.
   */
  async scan(transactions, { gap = 100, creators = [] } = {}) {
    Object.assign(this, { utxos: [], trades: [], stakes: new Map(), loans: new Map(), creators: new Map(), made: new Map(), count: 0, tail: [], last: -1 });
    for (const c of creators) this.creators.set(c.mint, { ...c, claims: new Map() });
    const { unread } = await this.read(transactions, { gap });
    return { keys: this.last + 1, notes: this.utxos.length, unspent: this.utxos.filter((u) => !u.spent).length, unread };
  }

  // adds what the history gained since the last read (transactions = the ones after it). whatever our own trades
  // already booked gets matched, not added twice. news = notes and spends the record didn't have. late: one came so far
  // out of order that what follows from it may have been read before it, so scan again
  async read(transactions, { gap = 100 } = {}) {
    const txs = transactions.map((tx) => parsed(tx, this.count++));
    const from = this.tail.length < TAIL ? 0 : this.tail[0].slot;
    let got = this.merge(txs, gap, from);
    // a note of a coin made after the asset list was read
    if (got.unlisted) {
      await this.refreshAssets();
      const more = this.merge(txs, gap, from);
      got = { news: got.news + more.news, late: got.late || more.late };
    }
    return { news: got.news, late: got.late, unread: txs.reduce((n, t) => n + t.unread, 0) };
  }

  // read()'s work. no awaits in here, so a page never sees the record half done
  merge(fresh, gap, from) {
    // the newest ones get gone over again: a tx confirmed late can come after the one that spent its note
    const txs = [...this.tail.filter((t) => !fresh.includes(t)), ...fresh];
    this.tail = txs.slice(-TAIL);
    const spentIn = new Map();
    const byTag = new Map();
    for (const t of txs) {
      for (const n of t.nullifiers) spentIn.set(n, t);
      for (const tag of t.notes.keys()) addTo(byTag, tag, t);
    }
    const got = { news: 0, unlisted: false, late: false };
    const queue = this.utxos.filter((u) => !u.final);
    const matched = new Set();
    // takes t's notes named i into the record; false if one is of a coin not in the asset list
    const takeNotes = (t, i, tag, kp) => {
      matched.add(tag);
      let all = true;
      for (const n of t.notes.get(tag)) {
        const u = this.opened(kp, i, n);
        if (u === null) {
          got.unlisted = true;
          all = false;
        }
        if (!u || u.amount === 0n) continue;
        let mine = this.known(u);
        if (!mine) {
          mine = { ...u, spent: false };
          this.utxos.push(mine);
          if (this.gone.size) this.gone.delete(hex(this.utxoHash(mine)));
          got.news++;
          if (t.slot < from) got.late = true;
        }
        mine.seen = true;
        // block time: an old note gets spent w/o asking the indexer (see indexed)
        mine.time ??= t.time;
        queue.push(mine);
      }
      return all;
    };
    for (let i = 0; i - this.last <= gap; i++) {
      const tag = (this.tags[i] ??= this.tagOf(i));
      if (!byTag.has(tag)) continue;
      this.last = Math.max(this.last, i);
      const kp = this.key(i);
      for (const t of byTag.get(tag)) takeNotes(t, i, tag, kp);
      kp.destroy();
    }
    const traded = new Set(this.trades.map((x) => x.sig));
    const taken = new Set();
    // takes the notes t deposited for records named i, once per tx and tag. true if there were any
    const takeNamedNotes = (t, i) => {
      const tag = (this.tagsByName[i] ??= this.tagOf(i));
      if (!t.notes.has(tag) || taken.has(`${t.sig}:${tag}`)) return false;
      taken.add(`${t.sig}:${tag}`);
      const kp = this.key(i);
      takeNotes(t, i, tag, kp);
      kp.destroy();
      return true;
    };
    // what one of our spends booked beside its notes: the trade, a stake, loan or creator key it signed, a coin it made
    const bookSpend = (t, u) => {
      if (t.trade && !traded.has(t.sig)) {
        traded.add(t.sig);
        this.trades.push({ sig: t.sig, slot: t.slot, at: t.at, time: t.time, ...t.trade });
      }
      // a stake or creator key signed by one of our payments is named after the first note it spends
      const st = t.stake;
      const had = st && this.stakes.get(st.key);
      if (had && !had.sig) Object.assign(had, { sig: t.sig, slot: t.slot, time: t.time });
      if (st && !had && this.signKey(this.payKey("stake", [u])).address === st.key) {
        this.stakes.set(st.key, newStake({ key: st.key, id: this.payKey("stake", [u]), mint: st.mint, tokens: st.tokens, sig: t.sig, slot: t.slot, time: t.time }));
        got.news++;
      }
      // same for a loan's key
      const ln = t.borrowed;
      const lent = ln && this.loans.get(ln.key);
      if (lent && !lent.sig) Object.assign(lent, { sig: t.sig, slot: t.slot, time: t.time });
      if (ln && !lent && this.signKey(this.payKey("loan", [u])).address === ln.key) {
        this.loans.set(ln.key, newLoan({ key: ln.key, id: this.payKey("loan", [u]), mint: ln.mint, tokens: ln.tokens, owed: ln.amount, sig: t.sig, slot: t.slot, time: t.time }));
        got.news++;
      }
      const rw = t.rewards;
      if (rw?.kind === CREATOR && !this.creators.has(rw.mint) && this.signKey(this.payKey("creator", [u])).address === rw.key) {
        this.creators.set(rw.mint, { mint: rw.mint, key: rw.key, id: this.payKey("creator", [u]), claims: new Map() });
        got.news++;
      }
      const cr = t.created;
      if (cr && !this.made.has(cr.mint)) {
        this.made.set(cr.mint, { mint: cr.mint, name: cr.name, symbol: cr.symbol, sig: t.sig, slot: t.slot, time: t.time, kind: rw?.mint === cr.mint ? rw.kind : null });
      }
    };
    // what the curve paid our stakes and creator keys, into records named after them (those notes may be spent by
    // now). true if it took any notes, then their spends need another pass
    const bookPaid = () => {
      let more = false;
      for (const t of txs) {
        for (const p of t.payouts) {
          const s = this.stakes.get(p.key);
          if (!s) continue;
          s.payouts.set(p.index, { sig: t.sig, amount: BigInt(p.amount), fee: BigInt(p.fee), time: Number(p.time) });
          more = takeNamedNotes(t, `payout:${p.key}:${p.index}`) || more;
        }
        const s = t.unstake && this.stakes.get(t.unstake.key);
        if (s) {
          s.ended ??= { sig: t.sig, amount: BigInt(t.unstake.amount), fee: BigInt(t.unstake.fee), time: Number(t.unstake.time) };
          more = takeNamedNotes(t, `unstake-tokens:${s.key}`) || more;
          more = takeNamedNotes(t, `unstake-pair:${s.key}`) || more;
          more = takeNamedNotes(t, `unstake-sol:${s.key}`) || more;
        }
        const l = t.repaid && this.loans.get(t.repaid.key);
        if (l) {
          l.ended ??= { sig: t.sig, amount: BigInt(t.repaid.amount), fee: BigInt(t.repaid.fee), time: Number(t.repaid.time) };
          more = takeNamedNotes(t, `repay-tokens:${l.key}`) || more;
          more = takeNamedNotes(t, `repay-sol:${l.key}`) || more;
        }
        const r = t.refilled && this.stakes.get(t.refilled.key);
        if (r) r.refills.set(t.sig, { slot: t.slot, at: t.at });
        const c = t.claim && this.creators.get(t.claim.mint);
        if (c) {
          c.claims.set(t.claim.index, { sig: t.sig, amount: BigInt(t.claim.amount), fee: BigInt(t.claim.fee), time: Number(t.claim.time) });
          // a claim built while another one landed carries the number before its own
          let took = takeNamedNotes(t, `claim:${c.key}:${t.claim.index}`);
          if (!took && t.claim.index > 0) took = takeNamedNotes(t, `claim:${c.key}:${t.claim.index - 1}`);
          more = took || more;
        }
      }
      return more;
    };
    for (let more = true; more; ) {
      while (queue.length) {
        const u = queue.pop();
        const t = u.final ? undefined : spentIn.get(this.nullifierOf(u));
        if (!t) continue;
        if (!u.spent) {
          got.news++;
          if (t.slot < from) got.late = true;
        }
        u.spent = true;
        let all = true;
        for (const what of PAY_KEYS) {
          if ([...t.notes.keys()].every((tag) => matched.has(tag))) break;
          const i = this.payKey(what, [u]);
          const kp = this.key(i);
          const tag = hex(kp.shieldedAddress().confidentialViewTag());
          if (t.notes.has(tag)) all = takeNotes(t, i, tag, kp) && all;
          kp.destroy();
        }
        // final: unsettle() leaves it spent
        u.final = all;
        bookSpend(t, u);
      }
      more = bookPaid();
    }
    this.trades.sort((a, b) => a.slot - b.slot || a.at - b.at);
    this.next = Math.max(this.next, this.last + 1);
    return got;
  }

  // where payment stands in transactions (curveHistory): tx = the one that carries it (found by its change output),
  // else taken = the spends some other tx used. doesn't touch the record
  paymentIn(transactions, payment) {
    const mine = new Map(payment.spends.map((u) => [this.nullifierOf(u), u]));
    const change = Buffer.from(this.utxoHash(payment.rest));
    const taken = new Set();
    for (const tx of transactions) {
      for (const call of callsOf(tx)) {
        let t;
        try {
          if (call.data[0] !== RING_TRANSACT) continue;
          t = readRingTransfer(call.data);
        } catch {
          continue;
        }
        const hits = t.nullifiers.map((n) => mine.get(hex(n))).filter(Boolean);
        if (!hits.length) continue;
        if (t.outputs.some((o) => change.equals(Buffer.from(o.utxoHash)))) return { tx, taken: [] };
        for (const u of hits) taken.add(u);
      }
    }
    return { tx: undefined, taken: [...taken] };
  }

  // the tx whose ring transfer made note
  madeIn(transactions, note) {
    const hash = Buffer.from(this.utxoHash(note));
    const made = ({ data }) => {
      try {
        return data[0] === RING_TRANSACT && readRingTransfer(data).outputs.some((o) => hash.equals(o.utxoHash));
      } catch {
        return false;
      }
    };
    return transactions.find((tx) => callsOf(tx).some(made));
  }
}

// wraps fetch (or base) so the sdk can keep it as a method: the browser's fetch throws when called on another `this`
export const ringFetch = (base = fetch) => (input, init) => base(input, init);

// the prover runs one proof per circuit key at a time and has no queue (the next one just gets a 429 prover_busy),
// so every proof in this process waits its turn here
let proofTurn = Promise.resolve();

// prove() once the ones queued before it are done. a busy prover gets asked again ~1s later, 20 tries
function inTurn(prove) {
  const turn = proofTurn.then(async () => {
    for (let tries = 1; ; tries++) {
      try {
        return await prove();
      } catch (e) {
        if (e?.code !== "CLIENT_PROVER_HTTP" || e.details?.status !== 429 || tries === 20) throw e;
      }
      await new Promise((r) => setTimeout(r, 800 + Math.random() * 700));
    }
  });
  proofTurn = turn.catch(() => {});
  return turn;
}

// owner's unspent notes of asset in the main pool, once the indexer has slot. what topUp spends
export async function mainPoolNotes(client, owner, asset, slot) {
  const wallet = new Wallet({ identity: owner.shieldedAddress() });
  const keys = LocalShieldedKeys.fromKeypair(owner);
  try {
    await syncWallet({ wallet, keys, client, config: slot === undefined ? {} : { requireSlot: BigInt(slot) } });
  } finally {
    keys.destroy();
  }
  return wallet.utxos().filter((u) => !u.spent && u.utxo.asset === asset && u.utxo.ringProgramId === undefined && u.outputContext.tree === client.tree);
}

export const mainPoolSol = (client, owner, slot) => mainPoolNotes(client, owner, SOL_MINT, slot);

// sets the config's relayer. authority = the program's upgrade authority
export async function setRelayerIx({ payer, authority, relayer }) {
  return {
    programAddress: CURVE,
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: authority, role: AccountRole.READONLY_SIGNER },
      { address: CURVE, role: AccountRole.READONLY },
      { address: await pda([enc.encode(CURVE)], LOADER), role: AccountRole.READONLY },
      { address: CONFIG, role: AccountRole.WRITABLE },
      { address: SYSTEM, role: AccountRole.READONLY },
    ],
    data: Buffer.concat([disc("set_relayer"), enc.encode(relayer)]),
  };
}

// sets the others the config trusts like ours to exactly relayers, none clears the list. same accts as set_relayer
export async function setRelayersIx({ payer, authority, relayers }) {
  const { accounts } = await setRelayerIx({ payer, authority, relayer: payer });
  return {
    programAddress: CURVE,
    accounts,
    data: Buffer.concat([disc("set_relayers"), u32(relayers.length), ...relayers.map((r) => enc.encode(r))]),
  };
}

// makes the ring config, once per program. authority = the upgrade authority, it becomes the ring's
export async function initRingIx({ payer, authority }) {
  return {
    programAddress: CURVE,
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: authority, role: AccountRole.READONLY_SIGNER },
      { address: CURVE, role: AccountRole.READONLY },
      { address: await pda([enc.encode(CURVE)], LOADER), role: AccountRole.READONLY },
      { address: await getProtocolConfigAddress(), role: AccountRole.READONLY },
      { address: RING_CONFIG, role: AccountRole.WRITABLE },
      { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
    ],
    data: disc("init_ring"),
  };
}

// devnet build only: ends mint's coin for good, burns the curve's tokens and pays its accounts out to `to`.
// authority = the upgrade authority
export async function closeCurveIx({ authority, mint, to }) {
  const c = await curveAccounts(mint);
  return {
    programAddress: CURVE,
    accounts: [
      { address: authority, role: AccountRole.READONLY_SIGNER },
      { address: CURVE, role: AccountRole.READONLY },
      { address: await pda([enc.encode(CURVE)], LOADER), role: AccountRole.READONLY },
      { address: mint, role: AccountRole.WRITABLE },
      { address: c.curve, role: AccountRole.WRITABLE },
      { address: c.solVault, role: AccountRole.WRITABLE },
      { address: c.tokenVault, role: AccountRole.WRITABLE },
      { address: to, role: AccountRole.WRITABLE },
      { address: TOKEN, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
    ],
    data: disc("close_curve"),
  };
}

// config acct data -> the relayer it names
export const readConfig = (d) => dec.decode(d.subarray(8, 40));

// config acct data -> the others set_relayers listed: a u32 count after the bump, then the keys. a config from
// befor the list is 41 bytes and lists none
export function readRelayers(d) {
  const n = d.length > 41 ? d.readUInt32LE(41) : 0;
  return Array.from({ length: n }, (_, i) => dec.decode(d.subarray(45 + 32 * i, 77 + 32 * i)));
}

// what a key is to this config: "main" the relayer it names, "partner" one set_relayers lists next to it, null neither
// (lib.rs Config::trusts). payouts and refills only go through the main one
export const relayerRole = (d, key) => (readConfig(d) === key ? "main" : readRelayers(d).includes(key) ? "partner" : null);

// pair coins: curves that run in another coin (USDC) and still trade in SOL, swapped through the program the pair's
// settings name. the upgrade authority sets those at ["pair", pair mint]
export const pairAddress = (mint) => pda([Buffer.from("pair"), enc.encode(mint)]);
// signs the swaps. owns the wSOL acct (open only inside a trade) and a pair coin acct per pair, empty between trades
export const ROUTE = await pda([Buffer.from("route")]);
export const WSOL = await pda([Buffer.from("wsol")]);
export const tokenAccount = (owner, mint) => pda([enc.encode(owner), enc.encode(TOKEN), enc.encode(mint)], ATA_PROGRAM);
// swap rates: what comes out per RATE_ONE going in
export const RATE_ONE = 1_000_000_000n;

// the pair accts of a pair coin's curve
async function pairAccounts(curve, mint) {
  const [pool, poolBump] = await splInterfaceWithBump(mint);
  return { mint, config: await pairAddress(mint), vault: await tokenAccount(curve, mint), route: await tokenAccount(ROUTE, mint), pool, poolBump };
}

// the pair mint's settings: the one program its trades swap through, the pool vault's bump for the mint, the shape and
// boost new coins get and the caps on relay fees paid in it. opens the route's acct for the mint too
export async function setPairIx({ payer, authority, mint, swapProgram, poolBump, base, tokensEnd, curveTokens, boost, maxRelayFee, maxPayoutFee, payoutMin }) {
  return {
    programAddress: CURVE,
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: authority, role: AccountRole.READONLY_SIGNER },
      { address: CURVE, role: AccountRole.READONLY },
      { address: await pda([enc.encode(CURVE)], LOADER), role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: await pairAddress(mint), role: AccountRole.WRITABLE },
      { address: ROUTE, role: AccountRole.READONLY },
      { address: await tokenAccount(ROUTE, mint), role: AccountRole.WRITABLE },
      { address: TOKEN, role: AccountRole.READONLY },
      { address: ATA_PROGRAM, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
    ],
    data: Buffer.concat([
      disc("set_pair"), enc.encode(swapProgram), u8(poolBump), u64(base), u64(tokensEnd), u64(curveTokens), u64(boost), u64(maxRelayFee), u64(maxPayoutFee), u64(payoutMin),
    ]),
  };
}

// lib.rs PairConfig
export function readPair(d) {
  const at = (o) => d.readBigUInt64LE(o);
  return {
    mint: dec.decode(d.subarray(8, 40)), swapProgram: dec.decode(d.subarray(40, 72)), poolBump: d[72],
    base: at(73), tokensEnd: at(81), curveTokens: at(89), boost: at(97), maxRelayFee: at(105), maxPayoutFee: at(113), payoutMin: at(121),
  };
}

// pads inputs to SPENDS notes w/ fillers (their nullifiers look like real ones) and puts expiry (unix s) and the terms
// hash into the signed data, the transfer builder writes none of these. blinding(i) is filler i's, the same on every
// proof of a payment, else two tries on chain would give away the real inputs (the ones in both)
function filled(inputs, { expiry, terms, blinding }) {
  const fields = Object.fromEntries(Object.entries(inputs.externalData).filter(([, v]) => typeof v !== "function"));
  const real = inputs.inputUtxos.filter((u) => !u.isDummy());
  return new SppProofInputs({
    payer: inputs.payer,
    inputUtxos: Array.from({ length: SPENDS }, (_, i) => real[i] ?? ProofInputUtxo.dummy(blinding(i), real[0].treeId)),
    outputs: inputs.outputs,
    externalData: createExternalData({
      ...fields,
      ...(expiry === undefined ? {} : { expiryUnixTs: BigInt(expiry) }),
      ...(terms ? { ringDataHash: terms } : {}),
    }),
    blindingSeed: inputs.blindingSeed,
    outputTreeId: inputs.outputTreeId,
    cacheAccounts: inputs.cacheAccounts,
  });
}

// tree -> { fee it takes per tx, when that was read }
const treeFees = new Map();
const FEE_MS = 480_000;
// a note this many seconds past its block counts as indexed without asking
const INDEXED_AFTER_S = 60;
const oldEnough = (u) => !!u.time && Date.now() / 1000 - u.time > INDEXED_AFTER_S;
const setOf = (list) => ({ list, total: sumOf(list) });
const isOwn = (set) => set?.list[0].key === OWNER;
// paying part out of total leaves at least 1% of it
const leavesSome = (total, part) => (total - part) * 100n >= total;

// polls the indexer until it can prove hash: true, or false after ms or once stop() says so. a new note is usually
// there within 2s of its trade, so the first polls come quicker
async function untilIndexed(client, hash, ms, stop = () => false) {
  const start = Date.now();
  for (;;) {
    try {
      // a call that hangs gets asked again after 3s
      const r = await Promise.race([client.getMerkleProofs(client.tree, [hash]), new Promise((done) => setTimeout(done, 3_000))]);
      if (r?.proofs?.length === 1) return true;
    } catch {
      // the proof call throws untill the indexer has it (or on a network blip), either way just poll again
    }
    if (stop() || Date.now() > start + ms) return false;
    await new Promise((done) => setTimeout(done, Date.now() - start < 2_500 ? 200 : 400));
  }
}

// what sending a payment costs the relayer: its sig (SIGNATURE_FEE) + the tree's fee, however many notes it shows
export async function relayCost(client) {
  const read = async () => {
    const v = (await client.solanaRpc.getAccountInfo(client.tree, { encoding: "base64" }).send()).value;
    treeFees.set(client.tree, { fee: Buffer.from(v.data[0], "base64").readBigUInt64LE(8), at: Date.now() });
  };
  const had = treeFees.get(client.tree);
  if (!had) await read();
  else if (Date.now() - had.at > FEE_MS) {
    // stale: re-read in the background, this payment doesn't wait for it
    had.at = Date.now();
    void read().catch(() => {});
  }
  return SIGNATURE_FEE + treeFees.get(client.tree).fee;
}

const rents = new Map();
// rent an acct of len bytes holds to stay open. read once per size, again after a failed read
function rentOf(client, len) {
  if (!rents.has(len)) {
    const read = client.solanaRpc
      .getMinimumBalanceForRentExemption(BigInt(len))
      .send()
      .then(BigInt, (e) => {
        rents.delete(len);
        throw e;
      });
    rents.set(len, read);
  }
  return rents.get(len);
}
// a stake's is the holder's SOL until it ends, a loan's until it's paid back
export const stakeRent = (client) => rentOf(client, STAKE_LEN);
export const loanRent = (client) => rentOf(client, LOAN_LEN);

// what a creation costs its relayer: rent for the mint (82 bytes), curve (CURVE_LEN) and its token acct (165), the
// pool's token acct (165) and registry entry (48) for the mint, the metadata + metaplex's fee, the mint's sig and
// relaying the payment. the creator pays this plus the vault's rent
// a pair coin's: a longer curve acct and its pair vault too
export async function createCost(client, paired = false) {
  let total = METADATA_FEE + SIGNATURE_FEE + (await relayCost(client));
  for (const n of [82, paired ? PAIR_CURVE_LEN : CURVE_LEN, 165, 165, 48, METADATA_LEN, ...(paired ? [165] : [])]) {
    total += BigInt(await client.solanaRpc.getMinimumBalanceForRentExemption(BigInt(n)).send());
  }
  return total;
}

// a creation's own accts, the payment's go after them
async function creationAccounts(c, relayer) {
  const metadata = await pda([Buffer.from("metadata"), enc.encode(METADATA), enc.encode(c.mint)], METADATA);
  return [
    { address: CONFIG, role: AccountRole.READONLY },
    { address: relayer, role: AccountRole.WRITABLE_SIGNER },
    { address: c.mint, role: AccountRole.WRITABLE_SIGNER },
    { address: c.curve, role: AccountRole.WRITABLE },
    { address: c.solVault, role: AccountRole.WRITABLE },
    { address: c.tokenVault, role: AccountRole.WRITABLE },
    { address: metadata, role: AccountRole.WRITABLE },
    { address: TOKEN, role: AccountRole.READONLY },
    { address: ATA_PROGRAM, role: AccountRole.READONLY },
    { address: METADATA, role: AccountRole.READONLY },
    { address: SYSTEM, role: AccountRole.READONLY },
    { address: RENT, role: AccountRole.READONLY },
    { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
  ];
}
const str = (v) => vec(Buffer.from(v));

// bps a coin's trades pay: the platform fee, plus the rewards part if it has rewards (holders / creator / floor / loans),
// plus its extra
export const feeFor = (rewards, extraBps = 0) => (rewards ? FEE_BPS + REWARDS_BPS + extraBps : FEE_BPS);
// only creator coins (theirs or someone they name), floor and loans coins can add an extra fee
export const takesExtra = (rewards) => rewards === "creator" || rewards === "floor" || rewards === "loans";

// rewards (RewardsTo) -> its lib.rs Payee kind
export const KINDS = { holders: HOLDERS, creator: CREATOR, floor: FLOOR, loans: LOANS };

// lib.rs Launch: the opening if set (zeros in its place when only rewards are), the payee kind, a creator's key, the extra fee last
function launchBytes(opening, rewards, key, extraBps = 0) {
  const open = opening ? [u16(opening.feeBps), u32(opening.seconds)] : [];
  if (extraBps && !EXTRA_FEES.includes(extraBps)) throw new Error(`no extra fee of ${extraBps} bps`);
  if (extraBps && !takesExtra(rewards)) throw new Error("only a creator's, floor or loans coin takes an extra fee");
  if (!rewards) return open;
  const kind = KINDS[rewards];
  if (!kind) throw new Error(`no rewards called ${rewards}`);
  if (kind === CREATOR && !key) throw new Error("a creator's rewards need the key the payment signed");
  return [...(opening ? open : [u16(0), u32(0)]), u8(kind), ...(kind === CREATOR ? [enc.encode(key)] : []), ...(extraBps ? [u16(extraBps)] : [])];
}

// a new coin, sent by relayer and paid for by payment (the creator's ring transfer into its vault). its trades start
// at opening's fee if it has one. rewards go to the stakers or to the creator key payment signed, extraBps on top
export async function createIx(c, relayer, payment, { name, symbol, uri, opening, rewards, extraBps }) {
  return {
    programAddress: CURVE,
    accounts: [...(await creationAccounts(c, relayer)), ...payment.accounts],
    data: Buffer.concat([disc("create"), str(name), str(symbol), str(uri), vec(payment.data), ...launchBytes(opening, rewards, payment.terms?.key, extraBps)]),
  };
}

// createIx plus the creator's first buy: buy lamports for to, the "create-buy" terms payment signed (buy rides in
// terms.relayFee, see termsHash). it goes at the coin's own fee whatever the opening, before anyone else can trade,
// and opens the pool's vault for the mint. o can override the terms, the program refuses that
export async function createAndBuyIx(c, relayer, tree, payment, o) {
  const { name, symbol, uri, opening, rewards, extraBps, buy, to } = { buy: payment.terms.relayFee, to: payment.terms.to, ...o };
  const [protocolConfig, assetCounter, registry] = await Promise.all([getProtocolConfigAddress(), getSplAssetCounterAddress(), getSplAssetRegistryAddress(c.mint)]);
  return {
    programAddress: CURVE,
    accounts: [
      ...(await creationAccounts(c, relayer)),
      { address: protocolConfig, role: AccountRole.READONLY },
      { address: assetCounter, role: AccountRole.WRITABLE },
      { address: registry, role: AccountRole.WRITABLE },
      { address: c.poolTokens, role: AccountRole.WRITABLE },
      { address: tree, role: AccountRole.WRITABLE },
      { address: RING_CONFIG, role: AccountRole.READONLY },
      ...payment.accounts,
    ],
    data: Buffer.concat([
      disc("create_and_buy"), str(name), str(symbol), str(uri), u64(buy), to, u8(c.poolBump), vec(payment.data), ...launchBytes(opening, rewards, payment.terms.key, extraBps),
    ]),
  };
}

// curve acct fields. opening and rewards only if the coin has them; older accts end at 125 bytes (no opening) or 131
// (no rewards)
export function readCurve(d) {
  let o = 8 + 32;
  const r = () => { const x = d.readBigUInt64LE(o); o += 8; return x; };
  const s = { base_sol: r(), tokens_end: r(), curve_tokens: r(), sol_reserve: r(), tokens_for_sale: r(), pool_tokens: r() };
  s.bonded = d[o] === 1; o += 1;
  // a pair coin's amounts are in its pair mint, sol_reserve too
  if (d.length >= PAIR_CURVE_LEN) s.pair = { mint: dec.decode(d.subarray(CURVE_LEN, CURVE_LEN + 32)), boost: d.readBigUInt64LE(CURVE_LEN + 32) };
  // same as the program: a bonded devnet coin still on the start base_sol has no virtual SOL in its pool
  if (s.bonded && s.base_sol === DEVNET_START.base_sol && !s.pair) s.base_sol = 0n;
  s.fee_bps = d.readUInt16LE(o); o += 2;
  s.fees_owed = r();
  s.created_at = r(); s.bonded_at = r(); s.trades = r();
  // past the two bumps
  o += 2;
  const opening = d.length >= o + 6 && { feeBps: d.readUInt16LE(o), seconds: d.readUInt32LE(o + 2) };
  if (opening && opening.feeBps) s.opening = opening;
  o += 6;
  if (d.length >= o + 113 && d[o] !== 0) {
    const kind = d[o];
    const key = dec.decode(d.subarray(o + 1, o + 33));
    o += 33;
    const [held, paid] = [r(), r()];
    const [stakes, claims] = [d.readUInt32LE(o), d.readUInt32LE(o + 4)];
    o += 8;
    const [pot, stream, streamed] = [r(), r(), r()];
    const window_end = Number(d.readBigInt64LE(o));
    o += 8;
    const staked = r();
    const acc = d.readBigUInt64LE(o) | (d.readBigUInt64LE(o + 8) << 64n);
    s.rewards = { kind, key, held, paid, stakes, claims, pot, stream, streamed, window_end, staked, acc };
  }
  return s;
}

export const stakeAddress = (mint, key) => pda([Buffer.from("stake"), enc.encode(mint), enc.encode(key)]);

// lib.rs Stake
export function readStake(d) {
  return {
    mint: dec.decode(d.subarray(8, 40)),
    key: dec.decode(d.subarray(40, 72)),
    tokens: d.readBigUInt64LE(72),
    acc: d.readBigUInt64LE(80) | (d.readBigUInt64LE(88) << 64n),
    owed: d.readBigUInt64LE(96),
    fee_due: d.readBigUInt64LE(104),
    head: Buffer.from(d.subarray(112, 144)),
    payouts: d.readUInt32LE(144),
    paid: d.readBigUInt64LE(148),
    paid_window: Number(d.readBigInt64LE(156)),
    created_at: Number(d.readBigInt64LE(164)),
  };
}

export const loanAddress = (mint, key) => pda([Buffer.from("loan"), enc.encode(mint), enc.encode(key)]);

// lib.rs Loan
export function readLoan(d) {
  return { mint: dec.decode(d.subarray(8, 40)), key: dec.decode(d.subarray(40, 72)), tokens: d.readBigUInt64LE(72), owed: d.readBigUInt64LE(80), created_at: Number(d.readBigInt64LE(88)) };
}

function tradeAccounts(c, tree, relayer) {
  return [
    { address: c.curve, role: AccountRole.WRITABLE },
    { address: c.mint, role: AccountRole.READONLY },
    { address: c.solVault, role: AccountRole.WRITABLE },
    { address: c.tokenVault, role: AccountRole.WRITABLE },
    { address: tree, role: AccountRole.WRITABLE },
    { address: solInterfaceAddress(), role: AccountRole.WRITABLE },
    { address: c.poolTokens, role: AccountRole.WRITABLE },
    { address: RING_CONFIG, role: AccountRole.READONLY },
    { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
    { address: TOKEN, role: AccountRole.READONLY },
    { address: SYSTEM, role: AccountRole.READONLY },
    { address: CONFIG, role: AccountRole.READONLY },
    { address: relayer, role: AccountRole.WRITABLE_SIGNER },
  ];
}

// a buy on the terms its payment signed, relayFee comes off before the buy. o can override the terms (the program
// refuses that)
export function buyIx(c, tree, payment, o) {
  const { minTokensOut = 1n, to, refund, relayer, relayFee } = { ...payment.terms, ...o };
  return {
    programAddress: CURVE,
    accounts: [...tradeAccounts(c, tree, relayer), ...payment.accounts],
    data: Buffer.concat([
      disc("buy"),
      u64(minTokensOut),
      to,
      option(refund),
      u8(c.poolBump),
      u64(relayFee),
      vec(payment.data),
    ]),
  };
}

// relayFee comes off the proceeds, minSolOut counts what's left after it
export function sellIx(c, tree, payment, o) {
  const { minSolOut = 1n, to, relayer, relayFee } = { ...payment.terms, ...o };
  return {
    programAddress: CURVE,
    accounts: [...tradeAccounts(c, tree, relayer), ...payment.accounts],
    data: Buffer.concat([disc("sell"), u64(minSolOut), to, u64(relayFee), vec(payment.data)]),
  };
}

// a floor coin's hand in: sellIx's accounts but with the mint writable, the tokens get burned for their share
export function handInIx(c, tree, payment, o) {
  const { minSolOut = 1n, to, relayer, relayFee } = { ...payment.terms, ...o };
  const accounts = tradeAccounts(c, tree, relayer);
  accounts[1] = { address: c.mint, role: AccountRole.WRITABLE };
  return {
    programAddress: CURVE,
    accounts: [...accounts, ...payment.accounts],
    data: Buffer.concat([disc("hand_in"), u64(minSolOut), to, u64(relayFee), vec(payment.data)]),
  };
}

// where an exit's payment withdraws to, so the proof itself names the wallet
export const exitVault = (to) => pda([Buffer.from("exit"), enc.encode(to)]);

// nb: relayFee isn't in any signed terms, whoever sends the exit picks it. the program only caps it (MAX_RELAY_FEE,
// and below what lands)
export async function exitIx(to, payment, { relayer, relayFee = 0n }) {
  return {
    programAddress: CURVE,
    accounts: [
      { address: relayer, role: AccountRole.WRITABLE_SIGNER },
      { address: to, role: AccountRole.WRITABLE },
      { address: await exitVault(to), role: AccountRole.WRITABLE },
      { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
      ...payment.accounts,
    ],
    data: Buffer.concat([disc("exit"), u64(relayFee), vec(payment.data)]),
  };
}

// a bonded coin's boost. anyone can send it, the clock decides what's due
export const boostIx = (c) => ({
  programAddress: CURVE,
  accounts: [
    { address: c.curve, role: AccountRole.WRITABLE },
    { address: c.mint, role: AccountRole.WRITABLE },
    { address: c.tokenVault, role: AccountRole.WRITABLE },
    { address: TOKEN, role: AccountRole.READONLY },
  ],
  data: disc("boost"),
});

// a stake on the terms its payment signed (stakePiece): its key, the head of its payout records and the relayer's fee,
// which comes out of the SOL the holder sent to the stake's address first (stakePlan). the key signs too (keySignedTx)
// so nobody else opens a stake on that SOL
export async function stakeIx(c, relayer, payment) {
  const { key, head, relayFee } = payment.terms;
  return {
    programAddress: CURVE,
    accounts: [
      { address: c.curve, role: AccountRole.WRITABLE },
      { address: c.mint, role: AccountRole.READONLY },
      { address: c.tokenVault, role: AccountRole.WRITABLE },
      { address: await stakeAddress(c.mint, key), role: AccountRole.WRITABLE },
      { address: key, role: AccountRole.READONLY_SIGNER },
      { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
      { address: TOKEN, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
      { address: CONFIG, role: AccountRole.READONLY },
      { address: relayer, role: AccountRole.WRITABLE_SIGNER },
      ...payment.accounts,
    ],
    data: Buffer.concat([disc("stake"), head, u64(relayFee), vec(payment.data)]),
  };
}

// pays key's stake in c what it earned, into record (the stake's next one), next = the hash of the ones after it.
// fee goes to the relayer, the only one who sends these
export async function payoutIx(c, key, { tree, relayer, record, next, fee }) {
  return {
    programAddress: CURVE,
    accounts: [
      { address: c.curve, role: AccountRole.WRITABLE },
      { address: c.solVault, role: AccountRole.WRITABLE },
      { address: await stakeAddress(c.mint, key), role: AccountRole.WRITABLE },
      { address: tree, role: AccountRole.WRITABLE },
      { address: solInterfaceAddress(), role: AccountRole.WRITABLE },
      { address: RING_CONFIG, role: AccountRole.READONLY },
      { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
      { address: CONFIG, role: AccountRole.READONLY },
      { address: relayer, role: AccountRole.WRITABLE_SIGNER },
    ],
    data: Buffer.concat([disc("payout"), record, next, u64(fee)]),
  };
}

// new payout records for key's stake in mint, head = their hash. the key signs, the relayer sends it and takes
// relayFee out of what the stake keeps for refills
export async function refillIx(mint, key, { relayer, head, relayFee }) {
  return {
    programAddress: CURVE,
    accounts: [
      { address: await stakeAddress(mint, key), role: AccountRole.WRITABLE },
      { address: key, role: AccountRole.READONLY_SIGNER },
      { address: CONFIG, role: AccountRole.READONLY },
      { address: relayer, role: AccountRole.WRITABLE_SIGNER },
    ],
    data: Buffer.concat([disc("refill"), head, u64(relayFee)]),
  };
}

// ends key's stake in c, the key signs: its tokens into the record tokensTo, the SOL it opened on plus what it earned
// into solTo, less what it owes. dueTo = the config's relayer, relayer = whoever sends it
export async function unstakeIx(c, { key, tree, relayer, dueTo, tokensTo, solTo, relayFee }) {
  return {
    programAddress: CURVE,
    accounts: [
      { address: c.curve, role: AccountRole.WRITABLE },
      { address: c.mint, role: AccountRole.READONLY },
      { address: c.solVault, role: AccountRole.WRITABLE },
      { address: c.tokenVault, role: AccountRole.WRITABLE },
      { address: await stakeAddress(c.mint, key), role: AccountRole.WRITABLE },
      { address: key, role: AccountRole.READONLY_SIGNER },
      { address: tree, role: AccountRole.WRITABLE },
      { address: solInterfaceAddress(), role: AccountRole.WRITABLE },
      { address: c.poolTokens, role: AccountRole.WRITABLE },
      { address: RING_CONFIG, role: AccountRole.READONLY },
      { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
      { address: TOKEN, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
      { address: CONFIG, role: AccountRole.READONLY },
      { address: dueTo, role: AccountRole.WRITABLE },
      { address: relayer, role: AccountRole.WRITABLE_SIGNER },
    ],
    data: Buffer.concat([disc("unstake"), tokensTo, solTo, u8(c.poolBump), u64(relayFee)]),
  };
}

// the creator's rewards on c so far into the record to, less relayFee. signed by key, the one the coin names
export function claimCreatorIx(c, { key, tree, relayer, to, relayFee }) {
  return {
    programAddress: CURVE,
    accounts: [
      { address: c.curve, role: AccountRole.WRITABLE },
      { address: c.solVault, role: AccountRole.WRITABLE },
      { address: key, role: AccountRole.READONLY_SIGNER },
      { address: tree, role: AccountRole.WRITABLE },
      { address: solInterfaceAddress(), role: AccountRole.WRITABLE },
      { address: RING_CONFIG, role: AccountRole.READONLY },
      { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
      { address: relayer, role: AccountRole.WRITABLE_SIGNER },
    ],
    data: Buffer.concat([disc("claim_creator"), to, u64(relayFee)]),
  };
}

// a loan on a loans coin, on the terms its payment signed (borrowPiece): the tokens it brings stay locked under the
// loan key until it's paid back. minOut = the least it may lend. relayFee comes out of the SOL the holder sent to the
// loan's address first (loanPlan). the key signs too (keySignedTx) so nobody else opens a loan on that SOL
export async function borrowIx(c, tree, payment, o) {
  const { key, to, relayFee, minOut = 1n, relayer } = { ...payment.terms, ...o };
  return {
    programAddress: CURVE,
    accounts: [
      { address: c.curve, role: AccountRole.WRITABLE },
      { address: c.mint, role: AccountRole.READONLY },
      { address: c.solVault, role: AccountRole.WRITABLE },
      { address: c.tokenVault, role: AccountRole.WRITABLE },
      { address: await loanAddress(c.mint, key), role: AccountRole.WRITABLE },
      { address: key, role: AccountRole.READONLY_SIGNER },
      { address: tree, role: AccountRole.WRITABLE },
      { address: solInterfaceAddress(), role: AccountRole.WRITABLE },
      { address: RING_CONFIG, role: AccountRole.READONLY },
      { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
      { address: TOKEN, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
      { address: CONFIG, role: AccountRole.READONLY },
      { address: relayer, role: AccountRole.WRITABLE_SIGNER },
      ...payment.accounts,
    ],
    data: Buffer.concat([disc("borrow"), u64(minOut), to, u64(relayFee), vec(payment.data)]),
  };
}

// pays key's loan on c back, the key signs: payment brings exactly what it owes into the SOL vault, then its tokens go
// into the ring for tokensTo and the loan acct's lamports less relayFee for solTo
export async function repayIx(c, payment, { key, tree, relayer, tokensTo, solTo, relayFee }) {
  return {
    programAddress: CURVE,
    accounts: [
      { address: c.curve, role: AccountRole.WRITABLE },
      { address: c.mint, role: AccountRole.READONLY },
      { address: c.solVault, role: AccountRole.WRITABLE },
      { address: c.tokenVault, role: AccountRole.WRITABLE },
      { address: await loanAddress(c.mint, key), role: AccountRole.WRITABLE },
      { address: key, role: AccountRole.READONLY_SIGNER },
      { address: tree, role: AccountRole.WRITABLE },
      { address: solInterfaceAddress(), role: AccountRole.WRITABLE },
      { address: c.poolTokens, role: AccountRole.WRITABLE },
      { address: RING_CONFIG, role: AccountRole.READONLY },
      { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
      { address: TOKEN, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
      { address: CONFIG, role: AccountRole.READONLY },
      { address: relayer, role: AccountRole.WRITABLE_SIGNER },
      ...payment.accounts,
    ],
    data: Buffer.concat([disc("repay"), tokensTo, solTo, u8(c.poolBump), u64(relayFee), vec(payment.data)]),
  };
}

// lib.rs Route: the swap's data (the amount in goes in at amountAt), its accts (the last of the remaining ones) and the
// least it may give per RATE_ONE in, which the payment signs
const routeBytes = (r) => Buffer.concat([vec(r.data), u16(r.amountAt), u8(r.accounts.length), u64(r.minRate)]);

// a pair coin's pair config, mint, vault and the pool's vault for the mint
const pairMetas = (c) => [
  { address: c.pair.config, role: AccountRole.READONLY },
  { address: c.pair.mint, role: AccountRole.READONLY },
  { address: c.pair.vault, role: AccountRole.WRITABLE },
  { address: c.pair.pool, role: AccountRole.WRITABLE },
];

// PairTrade: TradeRing's accts, the pair's and the route's
const pairTradeAccounts = (c, tree, relayer, route) => [
  ...tradeAccounts(c, tree, relayer),
  ...pairMetas(c),
  { address: ROUTE, role: AccountRole.READONLY },
  { address: c.pair.route, role: AccountRole.WRITABLE },
  { address: WSOL, role: AccountRole.WRITABLE },
  { address: NATIVE_MINT, role: AccountRole.READONLY },
  { address: route.program, role: AccountRole.READONLY },
];

// buyIx for a pair coin: what's left after relayFee gets swapped through route into the pair coin, which buys. the
// refund of a bonding buy comes back in the pair coin. route.minRate has to be the one the payment signed
export function buyPairIx(c, tree, payment, o) {
  const { minTokensOut = 1n, to, refund, relayer, relayFee, route } = { ...payment.terms, ...o };
  return {
    programAddress: CURVE,
    accounts: [...pairTradeAccounts(c, tree, relayer, route), ...payment.accounts, ...route.accounts],
    data: Buffer.concat([disc("buy_pair"), u64(minTokensOut), to, option(refund), u8(c.poolBump), u64(relayFee), routeBytes(route), vec(payment.data)]),
  };
}

// sellIx for a pair coin: the pair coin the tokens sell for gets swapped into SOL, relayFee comes off that
export function sellPairIx(c, tree, payment, o) {
  const { minSolOut = 1n, to, relayer, relayFee, route } = { ...payment.terms, ...o };
  return {
    programAddress: CURVE,
    accounts: [...pairTradeAccounts(c, tree, relayer, route), ...payment.accounts, ...route.accounts],
    data: Buffer.concat([disc("sell_pair"), u64(minSolOut), to, u64(relayFee), routeBytes(route), vec(payment.data)]),
  };
}

// handInIx for a pair coin: the floor pays in the pair coin, relayFee too (into relayerPair, a token acct of the
// relayer's)
export function handInPairIx(c, tree, payment, o) {
  const { minOut = 1n, to, relayer, relayFee, relayerPair } = { ...payment.terms, ...o };
  const accounts = tradeAccounts(c, tree, relayer);
  accounts[1] = { address: c.mint, role: AccountRole.WRITABLE };
  return {
    programAddress: CURVE,
    accounts: [...accounts, ...pairMetas(c), { address: relayerPair, role: AccountRole.WRITABLE }, ...payment.accounts],
    data: Buffer.concat([disc("hand_in_pair"), u64(minOut), to, u64(relayFee), vec(payment.data)]),
  };
}

// a pair coin. the payment pays the creation in SOL like createIx's, and signs the pair mint if a creator key signs
export async function createPairIx(c, relayer, payment, { name, symbol, uri, opening, rewards, extraBps }) {
  return {
    programAddress: CURVE,
    accounts: [...(await creationAccounts(c, relayer)), ...pairMetas(c).slice(0, 3), ...payment.accounts],
    data: Buffer.concat([disc("create_pair"), str(name), str(symbol), str(uri), vec(payment.data), ...launchBytes(opening, rewards, payment.terms?.key, extraBps)]),
  };
}

// createAndBuyIx for a pair coin: the first buy's lamports get swapped through route first. payment signs buy, to
// and route.minRate ("create-buy-pair")
export async function createAndBuyPairIx(c, relayer, tree, payment, o) {
  const { name, symbol, uri, opening, rewards, extraBps, buy, to, route } = { buy: payment.terms.relayFee, to: payment.terms.to, ...o };
  const [protocolConfig, assetCounter, registry] = await Promise.all([getProtocolConfigAddress(), getSplAssetCounterAddress(), getSplAssetRegistryAddress(c.mint)]);
  return {
    programAddress: CURVE,
    accounts: [
      ...(await creationAccounts(c, relayer)),
      { address: protocolConfig, role: AccountRole.READONLY },
      { address: assetCounter, role: AccountRole.WRITABLE },
      { address: registry, role: AccountRole.WRITABLE },
      { address: c.poolTokens, role: AccountRole.WRITABLE },
      { address: tree, role: AccountRole.WRITABLE },
      { address: RING_CONFIG, role: AccountRole.READONLY },
      ...pairMetas(c).slice(0, 3),
      { address: ROUTE, role: AccountRole.READONLY },
      { address: WSOL, role: AccountRole.WRITABLE },
      { address: NATIVE_MINT, role: AccountRole.READONLY },
      { address: route.program, role: AccountRole.READONLY },
      ...payment.accounts,
      ...route.accounts,
    ],
    data: Buffer.concat([
      disc("create_and_buy_pair"), str(name), str(symbol), str(uri), u64(buy), to, u8(c.poolBump), routeBytes(route), vec(payment.data),
      ...launchBytes(opening, rewards, payment.terms.key, extraBps),
    ]),
  };
}

// payoutIx for a pair coin's stake: paid in the pair coin, fee too (into relayerPair)
export async function payoutPairIx(c, key, { tree, relayer, record, next, fee, relayerPair }) {
  const { accounts } = await payoutIx(c, key, { tree, relayer, record, next, fee });
  return {
    programAddress: CURVE,
    accounts: [...accounts, ...pairMetas(c), { address: relayerPair, role: AccountRole.WRITABLE }, { address: TOKEN, role: AccountRole.READONLY }],
    data: Buffer.concat([disc("payout_pair"), record, next, u64(fee)]),
  };
}

// unstakeIx for a pair coin's stake: its earnings (pair coin) into pairTo, the rest as unstake's. relayFee is SOL
export async function unstakePairIx(c, { key, tree, relayer, dueTo, tokensTo, pairTo, solTo, relayFee }) {
  const { accounts } = await unstakeIx(c, { key, tree, relayer, dueTo, tokensTo, solTo, relayFee });
  return {
    programAddress: CURVE,
    accounts: [...accounts, ...pairMetas(c)],
    data: Buffer.concat([disc("unstake_pair"), tokensTo, pairTo, solTo, u8(c.poolBump), u64(relayFee)]),
  };
}

// claimCreatorIx for a pair coin: rewards and relayFee in the pair coin
export function claimCreatorPairIx(c, { key, tree, relayer, to, relayFee, relayerPair }) {
  const { accounts } = claimCreatorIx(c, { key, tree, relayer, to, relayFee });
  return {
    programAddress: CURVE,
    accounts: [...accounts, ...pairMetas(c), { address: relayerPair, role: AccountRole.WRITABLE }, { address: TOKEN, role: AccountRole.READONLY }],
    data: Buffer.concat([disc("claim_creator_pair"), to, u64(relayFee)]),
  };
}

// borrowIx for a pair coin: it lends the pair coin, out of the pair vault. relayFee is still SOL
export async function borrowPairIx(c, tree, payment, o) {
  const { accounts, data } = await borrowIx(c, tree, payment, o);
  const own = accounts.length - payment.accounts.length;
  return { programAddress: CURVE, accounts: [...accounts.slice(0, own), ...pairMetas(c), ...payment.accounts], data: Buffer.concat([disc("borrow_pair"), data.subarray(8)]) };
}

// repayIx for a pair coin: payment brings the pair coin back into the pair vault, the loan acct's lamports stay SOL
export async function repayPairIx(c, payment, o) {
  const { accounts, data } = await repayIx(c, payment, o);
  const own = accounts.length - payment.accounts.length;
  return { programAddress: CURVE, accounts: [...accounts.slice(0, own), ...pairMetas(c).slice(0, 3), ...payment.accounts], data: Buffer.concat([disc("repay_pair"), data.subarray(8)]) };
}

// upgrade authority only: a pair coin's platform fees (in the pair coin) to `to`, a token acct of it
export function claimFeesPairIx(c, { authority, to, programData }) {
  return {
    programAddress: CURVE,
    accounts: [
      { address: authority, role: AccountRole.READONLY_SIGNER },
      { address: CURVE, role: AccountRole.READONLY },
      { address: programData, role: AccountRole.READONLY },
      { address: c.curve, role: AccountRole.WRITABLE },
      { address: c.pair.mint, role: AccountRole.READONLY },
      { address: c.pair.vault, role: AccountRole.WRITABLE },
      { address: to, role: AccountRole.WRITABLE },
      { address: TOKEN, role: AccountRole.READONLY },
    ],
    data: disc("claim_fees_pair"),
  };
}

// the pair coin `mint` out of the ring to the wallet `to`: payment withdraws into the exit vault's token acct, which
// the sender opens first (exitPairIxs) and gets the rent of back. relayFee (the sender's pick, under the pair's cap)
// goes to relayerTokens, the rest to toTokens
export async function exitPairIx(to, payment, { relayer, relayFee = 0n, mint, toTokens, relayerTokens }) {
  const vault = await exitVault(to);
  return {
    programAddress: CURVE,
    accounts: [
      { address: relayer, role: AccountRole.WRITABLE_SIGNER },
      { address: to, role: AccountRole.READONLY },
      { address: vault, role: AccountRole.READONLY },
      { address: await pairAddress(mint), role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: await tokenAccount(vault, mint), role: AccountRole.WRITABLE },
      { address: toTokens ?? (await tokenAccount(to, mint)), role: AccountRole.WRITABLE },
      { address: relayerTokens ?? (await tokenAccount(relayer, mint)), role: AccountRole.WRITABLE },
      { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
      { address: TOKEN, role: AccountRole.READONLY },
      ...payment.accounts,
    ],
    data: Buffer.concat([disc("exit_pair"), u64(relayFee), vec(payment.data)]),
  };
}

// the ata program's create_idempotent: owner's token acct for mint, payer pays the rent
export const openTokenAccountIx = async (payer, owner, mint) => ({
  programAddress: ATA_PROGRAM,
  accounts: [
    { address: payer, role: AccountRole.WRITABLE_SIGNER },
    { address: await tokenAccount(owner, mint), role: AccountRole.WRITABLE },
    { address: owner, role: AccountRole.READONLY },
    { address: mint, role: AccountRole.READONLY },
    { address: SYSTEM, role: AccountRole.READONLY },
    { address: TOKEN, role: AccountRole.READONLY },
  ],
  data: u8(1),
});

// exit_pair as sent: the exit vault's token acct opened first, and the wallet's if it has none (openTo)
export async function exitPairIxs(to, payment, o) {
  const vault = await exitVault(to);
  return [
    await openTokenAccountIx(o.relayer, vault, o.mint),
    ...(o.openTo ? [await openTokenAccountIx(o.relayer, to, o.mint)] : []),
    await exitPairIx(to, payment, o),
  ];
}

// cu limit for txs a stake, creator or loan key signs. a stake, borrow or repay carries a ring payment, so it gets
// what a trade gets
export const KEY_CU = 400_000;
export const LOAN_CU = 600_000;
const PAYING = ["stake", "borrow", "borrow_pair", "repay", "repay_pair"].map(disc);

// an unsigned tx of instructions as the pool sdk compiles them, cu = its compute unit limit
export const compileTx = ({ feePayer, lifetime, instructions, cu }) =>
  compileUnsignedTransaction({ feePayer, lifetime, instructions, setupInstructions: [], computeUnitLimit: cu });

// the tx relayer sends ix in. lifetime = { blockhash, lastValidBlockHeight }. it compiles byte for byte the same in the
// browser and on the server, which is what lets the key ix names as a signer sign the message first (keySignature)
export function keySignedTx(ix, relayer, lifetime) {
  const { blockhash, lastValidBlockHeight } = lifetime;
  const pays = PAYING.some((d) => d.equals(ix.data.subarray(0, 8)));
  return compileTx({
    feePayer: relayer, lifetime: { blockhash, lastValidBlockHeight: BigInt(lastValidBlockHeight) }, instructions: [ix], cu: pays ? LOAN_CU : KEY_CU,
  });
}

// seed as RingWallet.signKey gives it
export const keySignature = (tx, seed) => Buffer.from(ed25519.sign(tx.messageBytes, seed));

export const keySigned = (tx, key, signature) => {
  try {
    return ed25519.verify(signature, tx.messageBytes, enc.encode(key));
  } catch {
    return false;
  }
};

// the curve's own events called name. it follows the invoke stack b/c any program can log the same bytes in a tx
// that names the curve
function events(logs, name) {
  const want = sha(`event:${name}`).subarray(0, 8);
  const running = [];
  const out = [];
  for (const l of logs) {
    const step = /^Program (\w+) (invoke|success|failed)/.exec(l);
    if (step?.[2] === "invoke") running.push(step[1]);
    else if (step) running.pop();
    else if (l.startsWith("Program data: ") && running.at(-1) === CURVE) {
      const d = Buffer.from(l.slice(14), "base64");
      if (d.subarray(0, 8).equals(want)) out.push(d);
    }
  }
  return out;
}

// TradeEvent: 130 bytes, 122 from programs that don't log reward (the part of its fee that went to the coin's
// rewards), 114 from ones w/o baseSol either
export function tradeEvent(logs) {
  const d = events(logs, "TradeEvent")[0];
  if (d?.length !== 114 && d?.length !== 122 && d?.length !== 130) return undefined;
  return {
    mint: dec.decode(d.subarray(8, 40)), buy: d[40] === 1, pool: d[41] === 1,
    sol: d.readBigUInt64LE(42), tokens: d.readBigUInt64LE(50), fee: d.readBigUInt64LE(58), relayFee: d.readBigUInt64LE(66),
    solReserve: d.readBigUInt64LE(74), tokensForSale: d.readBigUInt64LE(82), poolTokens: d.readBigUInt64LE(90),
    marketCap: d.readBigUInt64LE(98), time: d.readBigInt64LE(106),
    ...(d.length >= 122 ? { baseSol: d.readBigUInt64LE(114) } : {}),
    ...(d.length === 130 ? { reward: d.readBigUInt64LE(122) } : {}),
  };
}

// anyone may send boosts, so one tx can hold several coins' BoostEvents
export function boostEvents(logs) {
  return events(logs, "BoostEvent").filter((d) => d.length === 112).map((d) => ({
    mint: dec.decode(d.subarray(8, 40)), sol: d.readBigUInt64LE(40), burned: d.readBigUInt64LE(48), rest: d.readBigUInt64LE(56),
    baseSol: d.readBigUInt64LE(64), solReserve: d.readBigUInt64LE(72), poolTokens: d.readBigUInt64LE(80),
    supply: d.readBigUInt64LE(88), marketCap: d.readBigUInt64LE(96), time: d.readBigInt64LE(104),
  }));
}

// CurveCreated: name, ticker, metadata uri, fee and the starting marketCap, which programs that don't log it leave out.
// undefined for any other layout
export function createdEvent(logs) {
  const d = events(logs, "CurveCreated")[0];
  if (!d) return undefined;
  let o = 40;
  const str = () => {
    const n = o + 4 <= d.length ? d.readUInt32LE(o) : Infinity;
    if (o + 4 + n > d.length) throw new RangeError("not this layout");
    const s = d.subarray(o + 4, o + 4 + n).toString("utf8");
    o += 4 + n;
    return s;
  };
  try {
    const [name, symbol, uri] = [str(), str(), str()];
    if (o + 10 !== d.length && o + 18 !== d.length) return undefined;
    const ev = { mint: dec.decode(d.subarray(8, 40)), name, symbol, uri, feeBps: d.readUInt16LE(o), time: d.readBigInt64LE(o + 2) };
    return d.length === o + 18 ? { ...ev, marketCap: d.readBigUInt64LE(o + 10) } : ev;
  } catch {
    return undefined;
  }
}

// OpeningSet, logged beside CurveCreated: the fee a new coin's buys start at and how many seconds it takes to fall
export function openingEvent(logs) {
  const d = events(logs, "OpeningSet")[0];
  if (d?.length !== 46) return undefined;
  return { mint: dec.decode(d.subarray(8, 40)), feeBps: d.readUInt16LE(40), seconds: d.readUInt32LE(42) };
}

// BondedEvent: the curve that became a pool and what the pool starts with
export function bondedEvent(logs) {
  const d = events(logs, "BondedEvent")[0];
  if (d?.length !== 64) return undefined;
  return { mint: dec.decode(d.subarray(8, 40)), solReserve: d.readBigUInt64LE(40), poolTokens: d.readBigUInt64LE(48), time: d.readBigInt64LE(56) };
}

// CurveClosed, from a devnet build's close_curve: the lamports the coin's accts paid out and the tokens burned
export function closedEvent(logs) {
  const d = events(logs, "CurveClosed")[0];
  if (d?.length !== 56) return undefined;
  return { mint: dec.decode(d.subarray(8, 40)), sol: d.readBigUInt64LE(40), tokens: d.readBigUInt64LE(48) };
}

// RewardsSet: a coin made with rewards, for its holders (HOLDERS) or its creator's key (CREATOR)
export function rewardsEvent(logs) {
  const d = events(logs, "RewardsSet")[0];
  if (d?.length !== 73) return undefined;
  return { mint: dec.decode(d.subarray(8, 40)), kind: d[40], key: dec.decode(d.subarray(41, 73)) };
}

// StakeEvent: a stake begun by key. staked = the coin's staked tokens after it
export function stakeEvent(logs) {
  const d = events(logs, "StakeEvent")[0];
  if (d?.length !== 96) return undefined;
  return { mint: dec.decode(d.subarray(8, 40)), key: dec.decode(d.subarray(40, 72)), tokens: d.readBigUInt64LE(72), staked: d.readBigUInt64LE(80), time: d.readBigInt64LE(88) };
}

// PayoutEvents: each one a stake's payout number index into the ring, fee to the relayer
export function payoutEvents(logs) {
  return events(logs, "PayoutEvent").filter((d) => d.length === 100).map((d) => ({
    mint: dec.decode(d.subarray(8, 40)), key: dec.decode(d.subarray(40, 72)), index: d.readUInt32LE(72), amount: d.readBigUInt64LE(76), fee: d.readBigUInt64LE(84), time: d.readBigInt64LE(92),
  }));
}

// Refilled: new payout records for a stake
export function refilledEvent(logs) {
  const d = events(logs, "Refilled")[0];
  if (d?.length !== 80) return undefined;
  return { mint: dec.decode(d.subarray(8, 40)), key: dec.decode(d.subarray(40, 72)), fee: d.readBigUInt64LE(72) };
}

// UnstakeEvent: a stake ended, its tokens and amount (SOL) back into the ring, fee to the relayers
export function unstakeEvent(logs) {
  const d = events(logs, "UnstakeEvent")[0];
  if (d?.length !== 112) return undefined;
  return {
    mint: dec.decode(d.subarray(8, 40)), key: dec.decode(d.subarray(40, 72)), tokens: d.readBigUInt64LE(72),
    amount: d.readBigUInt64LE(80), fee: d.readBigUInt64LE(88), staked: d.readBigUInt64LE(96), time: d.readBigInt64LE(104),
  };
}

// CreatorClaimed: the creator's claim number index into the ring, fee to the relayer
export function claimEvent(logs) {
  const d = events(logs, "CreatorClaimed")[0];
  if (d?.length !== 68) return undefined;
  return { mint: dec.decode(d.subarray(8, 40)), index: d.readUInt32LE(40), amount: d.readBigUInt64LE(44), fee: d.readBigUInt64LE(52), time: d.readBigInt64LE(60) };
}

// HandedIn: tokens burned for sol into the ring, fee the relayer's, then the floor and supply left
export function handedInEvent(logs) {
  const d = events(logs, "HandedIn")[0];
  if (d?.length !== 88) return undefined;
  return {
    mint: dec.decode(d.subarray(8, 40)), tokens: d.readBigUInt64LE(40), sol: d.readBigUInt64LE(48), fee: d.readBigUInt64LE(56),
    floor: d.readBigUInt64LE(64), supply: d.readBigUInt64LE(72), time: d.readBigInt64LE(80),
  };
}

// Borrowed and Repaid: key's loan of amount (the pair coin on pair coins) on tokens, fee the relayer's in SOL, then the
// coin's pot, lent and locked after it. a repay's back is the loan acct's SOL that came back with the tokens
const loanEvent = (d) => ({
  mint: dec.decode(d.subarray(8, 40)), key: dec.decode(d.subarray(40, 72)), tokens: d.readBigUInt64LE(72), amount: d.readBigUInt64LE(80), fee: d.readBigUInt64LE(88),
  pot: d.readBigUInt64LE(d.length - 32), lent: d.readBigUInt64LE(d.length - 24), locked: d.readBigUInt64LE(d.length - 16), time: d.readBigInt64LE(d.length - 8),
});

export function borrowedEvent(logs) {
  const d = events(logs, "Borrowed")[0];
  return d?.length === 128 ? loanEvent(d) : undefined;
}

export function repaidEvent(logs) {
  const d = events(logs, "Repaid")[0];
  return d?.length === 136 ? { ...loanEvent(d), back: d.readBigUInt64LE(96) } : undefined;
}

// Paired, beside CurveCreated: the coin runs in `pair` (its other events count in it, trade relay fees stay SOL)
export function pairedEvent(logs) {
  const d = events(logs, "Paired")[0];
  if (d?.length !== 72) return undefined;
  return { mint: dec.decode(d.subarray(8, 40)), pair: dec.decode(d.subarray(40, 72)) };
}

// Swapped: a pair trade's swap, sol lamports for pair of the pair coin either way
export function swappedEvent(logs) {
  const d = events(logs, "Swapped")[0];
  if (d?.length !== 57) return undefined;
  return { mint: dec.decode(d.subarray(8, 40)), buy: d[40] === 1, sol: d.readBigUInt64LE(41), pair: d.readBigUInt64LE(49) };
}

const BPS = 10_000n;
const RING_SCHEME = 4;
const b58 = getBase58Encoder();
const hex = (b) => Buffer.from(b).toString("hex");
const ceilDiv = (a, b) => (a + b - 1n) / b;
const feeOn = (amount, bps) => ceilDiv(amount * BigInt(bps), BPS);
const reserveX = (r) => r.base_sol + r.sol_reserve;
const reserveY = (r) => (r.bonded ? r.pool_tokens : r.tokens_end + r.tokens_for_sale);
// v less bps of slippage, at least 1
export const lessSlippage = (v, bps) => {
  const m = (v * (BPS - BigInt(bps))) / BPS;
  return m > 0n ? m : 1n;
};

// want cut to 3 significant figures, and always short of total (all the notes hold)
function cutPart(want, total) {
  let unit = 1n;
  while (want / unit >= 1000n) unit *= 10n;
  const part = (want / unit) * unit;
  return part < total ? part : part - unit;
}

// a new curve's reserves (math.rs Reserves::start): 30 to 420 SOL, at the fee of a coin w/o rewards
export const START = {
  base_sol: 32_307_692_307n, tokens_end: 287_819_798_976_444n, curve_tokens: 789_103_277_923_556n, sol_reserve: 0n,
  tokens_for_sale: 789_103_277_923_556n, pool_tokens: 0n, bonded: false, fee_bps: FEE_BPS,
};
// the devnet build's: a hundredth of the SOL rounded up, same tokens, so 0.3 to 4.2 SOL
export const DEVNET_START = { ...START, base_sol: ceilDiv(START.base_sol, 100n) };

// lamports a boost spends in all (math.rs BOOST_SOL, a hundredth on the devnet build) and over how many seconds
export const BOOST_SOL = 15_000_000_000n;
export const DEVNET_BOOST_SOL = BOOST_SOL / 100n;
export const BOOST_SECONDS = 300;

// market cap (lamports) at which a curve that started at start sells out
export function endCap(r, start) {
  const y = r.tokens_end + r.curve_tokens;
  return (start * y * y) / (r.tokens_end * r.tokens_end);
}

// math.rs market_cap: supply tokens at the curve's price, in lamports
export const marketCap = (r, supply = TOTAL_SUPPLY) => (reserveX(r) * supply) / reserveY(r);

// math.rs opening_fee, elapsed seconds in: opening.feeBps falling to base with the cube of the time left
export function openingFee(opening, elapsed, base = START.fee_bps) {
  const [total, left] = [BigInt(opening.seconds), BigInt(Math.max(0, opening.seconds - Math.max(0, Math.floor(elapsed))))];
  return left === 0n || opening.feeBps <= base ? base : base + Number(ceilDiv(BigInt(opening.feeBps - base) * left ** 3n, total ** 3n));
}

// the curve as a trade at now (unix secs) finds it (lib.rs trading): fee_bps counts the opening in until it bonds
export const tradingAt = (r, now) =>
  !r.opening ? r : r.bonded ? { ...r, opening: undefined } : { ...r, fee_bps: openingFee(r.opening, now - Number(r.created_at), r.fee_bps), opening: undefined };

// math.rs buy on readCurve fields: what solIn lamports buy. the buy that bonds is charged only for the tokens left,
// so its solIn can come back smaller
export function quoteBuy(r, solIn) {
  if (!r.bonded && r.tokens_for_sale === 0n) throw new Error("the curve is sold out");
  const fee = feeOn(solIn, r.fee_bps);
  const net = solIn - fee;
  const [x, y] = [reserveX(r), reserveY(r)];
  const out = net > 0n ? y - ceilDiv(x * y, x + net) : 0n;
  if (r.bonded || out < r.tokens_for_sale) {
    if (out <= 0n) throw new Error("too little to buy a token");
    return { solIn, fee, net, tokensOut: out, bonds: false };
  }
  const last = ceilDiv(x * y, y - r.tokens_for_sale) - x;
  const charged = ceilDiv(last * BPS, BPS - BigInt(r.fee_bps));
  return { solIn: charged, fee: charged - last, net: last, tokensOut: r.tokens_for_sale, bonds: true };
}

// math.rs sell: what tokensIn sell for, fee taken off
export function quoteSell(r, tokensIn) {
  if (tokensIn <= 0n) throw new Error("nothing to sell");
  if (!r.bonded && tokensIn > r.curve_tokens - r.tokens_for_sale) throw new Error("more tokens than the curve sold");
  const [x, y] = [reserveX(r), reserveY(r)];
  const gross = x - ceilDiv(x * y, y + tokensIn);
  if (gross > r.sol_reserve) throw new Error("more than the reserve");
  const fee = feeOn(gross, r.fee_bps);
  if (gross - fee <= 0n) throw new Error("too few tokens to get any SOL");
  return { gross, fee, solOut: gross - fee, tokensIn };
}

// apply_buy: the curve after a quoted buy
export function afterBuy(r, b) {
  if (r.bonded) return { ...r, sol_reserve: r.sol_reserve + b.net, pool_tokens: r.pool_tokens - b.tokensOut };
  const s = { ...r, sol_reserve: r.sol_reserve + b.net, tokens_for_sale: r.tokens_for_sale - b.tokensOut };
  return b.bonds ? { ...s, base_sol: 0n, bonded: true, pool_tokens: TOTAL_SUPPLY - r.curve_tokens } : s;
}

// r after a buy of spend lamports. one that buys nothing leaves r as it is: a piece that small doesn't count in the
// others' mins, it gets refused on its own
export function afterSpend(r, spend) {
  try {
    return afterBuy(r, quoteBuy(r, spend));
  } catch {
    return r;
  }
}

// apply_sell
export function afterSell(r, q) {
  const s = { ...r, sol_reserve: r.sol_reserve - q.gross };
  return r.bonded ? { ...s, pool_tokens: r.pool_tokens + q.tokensIn } : { ...s, tokens_for_sale: r.tokens_for_sale + q.tokensIn };
}

// math.rs boost: what's due of a boost of total, elapsed secs after bonding w/ supply tokens left. null if nothing is
export function quoteBoost(r, supply, elapsed, total = BOOST_SOL) {
  if (!r.bonded || r.base_sol >= total) return null;
  const last = elapsed >= BOOST_SECONDS;
  const reached = (total * BigInt(Math.min(elapsed, BOOST_SECONDS))) / BigInt(BOOST_SECONDS);
  const sol = reached > r.base_sol ? reached - r.base_sol : 0n;
  if (!last && sol < total / 60n) return null;
  const [x, y] = [reserveX(r) + sol, reserveY(r)];
  const after = ceilDiv(reserveX(r) * y, x);
  const burned = y - after;
  return { sol, burned, rest: last ? (x * after) / (supply - burned) - reached : 0n };
}

// apply_boost: the pool after a boost
export function afterBoost(r, b) {
  return { ...r, base_sol: r.base_sol + b.sol + b.rest, sol_reserve: r.sol_reserve - b.rest, pool_tokens: r.pool_tokens - b.burned };
}

const U64 = (1n << 64n) - 1n;
const U128 = (1n << 128n) - 1n;

// math.rs rewards_part: the part of a trade's fee (charged at feeBps) that goes to its coin's rewards. that's all but
// the platform's 0.8% of the trade, so an opening fee's extra goes too
export const rewardsPart = (fee, feeBps) => (feeBps ? (BigInt(fee) * BigInt(Math.max(0, feeBps - FEE_BPS))) / BigInt(feeBps) : 0n);

// math.rs hand_in: what a floor of floor lamports pays for tokens out of supply. 0n where the program refuses it
// (all of the supply, or dust that pays nothing)
export function quoteHandIn(floor, supply, tokens) {
  [floor, supply, tokens] = [BigInt(floor), BigInt(supply), BigInt(tokens)];
  if (tokens <= 0n || tokens >= supply) return 0n;
  return (floor * tokens * HAND_IN_BPS) / (supply * 10_000n);
}

// math.rs loan: what tokens out of supply borrow from a loans coin's rewards (readCurve), its pot counted with what's
// lent out. 0n where the program refuses it
export const quoteLoan = (rewards, supply, tokens) => quoteHandIn(BigInt(rewards.held) + BigInt(rewards.paid), supply, tokens);

// math.rs window_end: the end of the clock hour now (unix secs) is in
export const windowEnd = (now) => (Math.floor(now / WINDOW) + 1) * WINDOW;

// math.rs Stream::advance: a coin's rewards (readCurve) as they stand at now, unix secs
export function streamAt(rewards, now) {
  const s = { ...rewards };
  for (;;) {
    const start = s.window_end - WINDOW;
    const t = Math.min(now, s.window_end);
    if (s.stream > 0n && t > start) {
      const reached = (s.stream * BigInt(t - start)) / BigInt(WINDOW);
      const fresh = reached > s.streamed ? reached - s.streamed : 0n;
      if (reached > s.streamed) s.streamed = reached;
      if (s.staked > 0n) s.acc = (s.acc + (fresh << 64n) / s.staked) & U128;
      else s.pot += fresh;
    }
    if (now < s.window_end) return s;
    if (s.staked === 0n || s.pot === 0n) return { ...s, stream: 0n, streamed: 0n, window_end: windowEnd(now) };
    [s.stream, s.pot, s.streamed] = [s.pot, 0n, 0n];
    s.window_end += WINDOW;
  }
}

// math.rs earned: what tokens staked earned while the stream's acc went from -> to. acc wraps at u128, the sum caps
// at u64 max
export function earned(from, to, tokens) {
  const per = (to - from) & U128;
  const t = BigInt(tokens);
  const sum = (per >> 64n) * t + (((per & U64) * t) >> 64n);
  return sum > U64 ? U64 : sum;
}

// what a stake (readStake) is owed at now, w/ its coin's rewards streamed up to then (lib.rs Stake::settle)
export const stakeOwed = (stake, rewards, now) => stake.owed + earned(stake.acc, streamAt(rewards, now).acc, stake.tokens);

// one of the ring's stakes as the history shows it: payouts by number, refills by sig, its end once it has one
const newStake = (s) => ({ ...s, tokens: BigInt(s.tokens), payouts: new Map(), refills: new Map(), ended: undefined });
// and a loan: what it locked and owes, its end once it's paid back
const newLoan = (l) => ({ ...l, tokens: BigInt(l.tokens), owed: BigInt(l.owed), ended: undefined });

const keysOf = (tx) => [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];

// whether the curve ran in tx (getTransaction json), top level or called by another program
export function curveRan(tx) {
  const curve = keysOf(tx).indexOf(CURVE);
  return [tx.transaction.message, ...(tx.meta.innerInstructions ?? [])].some((g) => g.instructions.some((ix) => ix.programIdIndex === curve));
}

// acct index where RING_CONFIG signs each pool call that moves ring notes. the pool moves none w/o that sig, wich only
// the curve can give
const SIGNED_AT = { [RING_DEPOSIT]: 2, [RING_TRANSACT]: 4 };

// the pool calls the curve made in a successful tx (getTransaction json), w/ their accounts. under another program's
// ix only the ones the ring signed count
export function poolCalls(tx) {
  if (!tx?.meta || tx.meta.err) return [];
  const keys = keysOf(tx);
  const top = tx.transaction.message.instructions;
  return (tx.meta.innerInstructions ?? []).flatMap((g) => {
    const own = keys[top[g.index]?.programIdIndex] === CURVE;
    return g.instructions
      .filter((ix) => keys[ix.programIdIndex] === SHIELDED_POOL_PROGRAM_ID)
      .map((ix) => ({ data: Buffer.from(b58.encode(ix.data)), accounts: ix.accounts.map((n) => keys[n]) }))
      .filter((c) => own || c.accounts[SIGNED_AT[c.data[0]]] === RING_CONFIG);
  });
}

// a pool call cut down to what rings read, as records keep it: a ring deposit up to its sealed part (a token's mint at
// acct 5, the others blank), a ring transfer w/ the parts rings don't read zeroed. other calls and empty deposits go,
// one that can't be read stays whole
function slim({ data, accounts }) {
  const kept = (d, a = []) => [{ data: d.toString("base64"), accounts: a }];
  try {
    if (data[0] === RING_DEPOSIT) {
      const { amount, asset, end } = readRingDeposit(data, accounts);
      return amount === 0n ? [] : kept(data.subarray(0, end), data[2] === 1 ? ["", "", "", "", "", asset] : []);
    }
    if (data[0] !== RING_TRANSACT) return [];
    const d = Buffer.from(data);
    for (const [from, to] of readRingTransfer(d).unused) d.fill(0, from, to);
    return kept(d);
  } catch {
    return kept(data, accounts.map(String));
  }
}

const text = (v) => (v === undefined ? undefined : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === "bigint" ? String(x) : x])));

// a successful curve tx as the history keeps it: its pool calls slimmed and the curve's events, bigints as strings
export function historyRecord(tx) {
  const logs = tx.meta.logMessages ?? [];
  const boosts = boostEvents(logs).map(text);
  const payouts = payoutEvents(logs).map(text);
  return {
    sig: tx.transaction.signatures[0],
    slot: Number(tx.slot),
    time: tx.blockTime == null ? null : Number(tx.blockTime),
    reader: READER,
    calls: poolCalls(tx).flatMap(slim),
    created: text(createdEvent(logs)),
    opening: text(openingEvent(logs)),
    rewards: text(rewardsEvent(logs)),
    trade: text(tradeEvent(logs)),
    bonded: text(bondedEvent(logs)),
    boosts: boosts.length ? boosts : undefined,
    closed: text(closedEvent(logs)),
    stake: text(stakeEvent(logs)),
    payouts: payouts.length ? payouts : undefined,
    refilled: text(refilledEvent(logs)),
    unstake: text(unstakeEvent(logs)),
    claim: text(claimEvent(logs)),
    handIn: text(handedInEvent(logs)),
    paired: text(pairedEvent(logs)),
    swapped: text(swappedEvent(logs)),
    borrowed: text(borrowedEvent(logs)),
    repaid: text(repaidEvent(logs)),
  };
}

// a kept record as it's served, the same to everyone: only what parsed reads of it, undefined if nothing in it is a
// ring's. records w/o a reader hold whole calls, those get slimmed here
export function pageRecord(r) {
  const calls = r.reader ? r.calls : r.calls.flatMap((c) => slim({ data: Buffer.from(c.data, "base64"), accounts: c.accounts }));
  const { created: c, trade: t, rewards, stake, payouts, refilled, unstake, claim, handIn: h, swapped: s, borrowed, repaid } = r;
  if (!calls.length && ![c, t, rewards, stake, payouts, refilled, unstake, claim, h, borrowed, repaid].some(Boolean)) return undefined;
  return {
    sig: r.sig, slot: r.slot, time: r.time, calls,
    created: c && { mint: c.mint, name: c.name, symbol: c.symbol },
    trade: t && { mint: t.mint, buy: t.buy, sol: t.sol, tokens: t.tokens, fee: t.fee, relayFee: t.relayFee },
    rewards, stake, payouts, refilled, unstake, claim,
    handIn: h && { mint: h.mint, tokens: h.tokens, sol: h.sol, fee: h.fee },
    swapped: s && { sol: s.sol, pair: s.pair },
    borrowed, repaid,
  };
}

// a hand-in kept among a ring's trades like a sell: sol is what it paid before the relay fee, and no trading fee
const handInTrade = (h) =>
  h && { mint: h.mint, buy: false, handIn: true, sol: String(BigInt(h.sol) + BigInt(h.fee)), tokens: String(h.tokens), fee: "0", relayFee: String(h.fee) };

// a pair trade kept among a ring's trades in the SOL the member paid or got (before the relay fee), pair = the pair
// coin at the curve
const pairTrade = (t, s) => (t && s ? { ...t, sol: s.sol, pair: t.sol } : t);

// tx is a cached record (base64 calls) or a getTransaction one
const callsOf = (tx) => (tx.calls ? tx.calls.map((c) => ({ data: Buffer.from(c.data, "base64"), accounts: c.accounts })) : poolCalls(tx));

// what read needs of the history's tx number at (a cached record or a getTransaction one): the nullifiers it
// publishes, its new notes by tag, the trade, stake and rewards events. unread counts calls that don't parse
function parsed(tx, at) {
  const r = tx.calls ? tx : historyRecord(tx);
  const t = {
    at, sig: r.sig, slot: Number(r.slot), time: typeof r.time === "number" ? r.time : undefined, trade: pairTrade(r.trade, r.swapped) ?? handInTrade(r.handIn), created: r.created,
    stake: r.stake, payouts: r.payouts ?? [], refilled: r.refilled, unstake: r.unstake, claim: r.claim, rewards: r.rewards,
    borrowed: r.borrowed, repaid: r.repaid,
    nullifiers: [], notes: new Map(), unread: 0,
  };
  const put = (tag, note) => addTo(t.notes, hex(tag), note);
  for (const call of callsOf(r)) {
    try {
      if (call.data[0] === RING_DEPOSIT) {
        const deposit = readRingDeposit(call.data, call.accounts);
        put(deposit.viewTag, { deposit });
      } else if (call.data[0] === RING_TRANSACT) {
        const x = readRingTransfer(call.data);
        t.nullifiers.push(...x.nullifiers.map(hex));
        for (const o of x.outputs) if (o.tag) put(o.tag, { output: { ...o, txViewingPk: x.txViewingPk, salt: x.salt } });
      }
    } catch {
      t.unread++;
    }
  }
  return t;
}

// lib.rs ring_deposit: its tag, owner utxo hash, amount, ring data hash and asset, and the offset they end at
export function readRingDeposit(d, accounts) {
  const tokens = d[2] === 1;
  const o = tokens ? 6 : 5;
  if (d.length < o + 104) throw new Error("a ring deposit cut short");
  return {
    viewTag: d.subarray(o, o + 32),
    ownerUtxoHash: d.subarray(o + 32, o + 64),
    amount: d.readBigUInt64LE(o + 64),
    ringData: d.subarray(o + 72, o + 104),
    asset: tokens ? accounts[5] : SOL_MINT,
    end: o + 104,
  };
}

// a ring transfer in the pool's transact layout: tx viewing key, salt, public transfers, outputs, input nullifiers.
// unused = the [from, to) ranges rings doesn't read (hashes, the proof)
export function readRingTransfer(d) {
  let o = 1 + 8;
  const unused = [];
  const skip = (n) => {
    unused.push([o, o + n]);
    o += n;
  };
  const txViewingPk = d.subarray(o, o + 33);
  const salt = d.subarray(o + 33, o + 49);
  o += 49;
  const transfers = [];
  for (let i = 0, n = d[o++]; i < n; i++) {
    transfers.push({ kind: d[o], amount: d.readBigUInt64LE(o + 1) });
    o += d[o] >= 2 ? 10 : 9;
  }
  for (let i = 0; i < 2; i++) if (d[o++] === 1) skip(32);
  const outputs = [];
  for (let i = 0, n = d[o++]; i < n; i++) {
    const utxoHash = d.subarray(o, o + 32);
    o += 32;
    const tag = d[o] === 0 ? d.subarray(o + 1, o + 33) : undefined;
    o += d[o] === 0 ? 33 : 2;
    let data;
    if (d[o++] === 1) {
      const len = d.readUInt16LE(o);
      data = d.subarray(o + 2, o + 2 + len);
      o += 2 + len;
    }
    outputs.push({ index: i, utxoHash, tag, data });
  }
  for (let i = 0, n = d[o++]; i < n; i++) o += 32 + 2 + d.readUInt16LE(o + 32);
  skip(32);
  const circuit = d.readUInt16LE(o);
  o += 5;
  if (circuit === 3) skip(97);
  else if (circuit === 7) skip(96);
  else if (circuit > 2) throw new Error(`circuit ${circuit} is not read here`);
  skip(192);
  const nullifiers = [];
  for (let i = 0, n = d[o++]; i < n; i++, o += 33) nullifiers.push(d.subarray(o, o + 32));
  o += 1 + 4 * d[o];
  if (o !== d.length) throw new Error("a ring transfer not in the expected layout");
  return { txViewingPk, salt, transfers, outputs, nullifiers, unused };
}

// the curve's successful txs from slot since on, oldest first, for scan. everyone who scans downloads the same data,
// so the source learns nothing about whose notes turn up. sigs in skip get listed, not fetched
export async function curveHistory(rpc, { since = 0n, until, skip, concurrency = 8 } = {}) {
  // a stalled call fails after 15s so it can't hold up whoever waits on the history
  const sent = () => ({ abortSignal: AbortSignal.timeout(15_000) });
  const sigs = [];
  for (let before; ;) {
    const page = await rpc.getSignaturesForAddress(CURVE, { limit: 1000, commitment: "confirmed", ...(before ? { before } : {}), ...(until ? { until } : {}) }).send(sent());
    for (const s of page) if (s.err === null && BigInt(s.slot) >= BigInt(since) && !skip?.has(s.signature)) sigs.push(s.signature);
    if (page.length < 1000 || BigInt(page.at(-1).slot) < BigInt(since)) break;
    before = page.at(-1).signature;
  }
  const get = async (sig) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send(sent());
      } catch (e) {
        if (attempt >= 4) throw e;
        await new Promise((done) => setTimeout(done, 500 * 2 ** attempt));
      }
    }
  };
  const txs = [];
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < sigs.length) {
      const i = next++;
      txs[i] = await get(sigs[i]);
    }
  }));
  return txs.filter(Boolean).reverse();
}
