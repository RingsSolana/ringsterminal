// Solana + Privacy Rings SDK plumbing for the curve app. The SDK reaches Helius only through our /api/helius proxy, so
// the API key stays on the server. Prover requests are encrypted by the SDK to Helius's attested enclave, so the proxy
// only ever sees ciphertext.
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Instruction,
  type Transaction,
} from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519";
import {
  SOL_MINT,
  ShieldedKeypair,
  SigningKey,
  createSprClient,
  initializePoseidon,
  LocalKeys,
  Wallet,
  syncWallet,
  type Bytes32,
} from "@heliuslabs/spr";
import {
  getAssociatedTokenAddress,
  getSplAssetCounterAddress,
  getSplAssetRegistryAddress,
  getSplAssetVaultAddress,
} from "@heliuslabs/spr/addresses";
import { SignedTeePolicy } from "@heliuslabs/spr/client";
import { getCreateSplInterfaceInstructionAsync } from "@heliuslabs/spr/instructions";
import { DepositAsset, decodeSplAssetCounter, decodeSplAssetRegistry, depositInstruction, transactInstruction } from "@heliuslabs/spr/interface";
import { AssetRegistry, ConfidentialTransfer, ProofInputUtxo, type Utxo } from "@heliuslabs/spr/transaction";
import { SHIELDED_POOL_PROGRAM_ID } from "@heliuslabs/spr";
import { base58 } from "./codec";
import { matchPool } from "./signedProofs";

export type Network = "devnet" | "mainnet";
export type SprClient = Awaited<ReturnType<typeof createSprClient>>;
export { SOL_MINT };

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const COMPUTE_UNIT_LIMIT = 450_000; // v1 txs ask for this much, a 2-in/4-out proof tx needs about 151k
/** Public SOL the account key keeps for network fees and rent, sent from the wallet with a deposit. */
export const ACCOUNT_FEE_FLOAT = 15_000_000n;
const RENT_KEEP = 890_880n; // solana refuses a tx that leaves a plain account with less (unless it's emptied)
const MIN_FEE_FLOAT = 2_500_000n; // wallet can't spare the full float: still hundreds of private tx fees
const TINY_FEE_FLOAT = 1_000_000n; // the least: the key's own rent + ~20 fees (it has to stay rent exempt paying them)

// biggest float a wallet holding `have` public lamports can give once `spend` is paid, keeping the tx fee and its own
// rent. 0n when not even the tiny one fits
function feeFloatFor(have: bigint, spend: bigint): bigint {
  const room = have - spend - 20_000n - RENT_KEEP;
  return room >= ACCOUNT_FEE_FLOAT ? ACCOUNT_FEE_FLOAT : room >= MIN_FEE_FLOAT ? MIN_FEE_FLOAT : room >= TINY_FEE_FLOAT ? TINY_FEE_FLOAT : 0n;
}

/**
 * Float to send the account key along with a deposit of `spend` lamports of SOL (0n for a token): none while the key
 * still holds half of ACCOUNT_FEE_FLOAT, otherwise as much as the wallet has room for.
 */
export async function depositFeeFloat(client: SprClient, wallet: Address, account: Address, spend: bigint): Promise<bigint> {
  const [held, have] = await Promise.all([publicSol(client, account), publicSol(client, wallet)]);
  return held >= ACCOUNT_FEE_FLOAT / 2n ? 0n : feeFloatFor(have, spend);
}

let poseidon: Promise<void> | null = null;

export async function ringsClient(origin: string, network: Network, opts: { fetch?: typeof globalThis.fetch } = {}): Promise<SprClient> {
  await (poseidon ??= initializePoseidon());
  const client = await createSprClient({
    solanaRpcUrl: `${origin}/api/helius/rpc`,
    indexerUrl: `${origin}/api/helius/spr`,
    proverUrl: `${origin}/api/helius/spr`,
    proofDataSource: "prover",
    proverTee: SignedTeePolicy.forNetwork(network),
    // member.ts passes its own (429 backoff, the proof-ahead header)
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  return matchPool(client);
}

export const keypairFromSeed = (seed: Uint8Array) => ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(seed.slice() as Bytes32));
const addressOf = (seed: Uint8Array) => address(base58(ed25519.getPublicKey(seed)));

// ------------------------------------------------------------------ transactions ----

interface Lifetime {
  blockhash: Blockhash;
  lastValidBlockHeight: bigint;
}

// "confirmed", not the default "finalized": the tx gets its full ~60 s to land
async function latestLifetime(client: SprClient): Promise<Lifetime> {
  const { value } = await client.solanaRpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  return { blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight };
}

function compile(version: 0 | 1, payer: Address, lifetime: Lifetime, instructions: readonly Instruction[]): Transaction {
  const base = pipe(
    createTransactionMessage({ version: version as 1 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: lifetime.blockhash, lastValidBlockHeight: lifetime.lastValidBlockHeight },
        m,
      ),
  );
  // only v1 messages carry the compute and loaded-data limits
  const configured =
    version === 1
      ? setTransactionMessageConfig({ computeUnitLimit: COMPUTE_UNIT_LIMIT, loadedAccountsDataSizeLimit: 64 * 1024 * 1024 }, base)
      : base;
  return compileTransaction(appendTransactionMessageInstructions(instructions, configured));
}

// ed25519 signatures straight from raw seeds
function withSignatures(tx: Transaction, seeds: Uint8Array[]): Transaction {
  const message = tx.messageBytes as unknown as Uint8Array;
  const signatures: Record<string, Uint8Array | null> = { ...(tx.signatures as Record<string, Uint8Array | null>) };
  for (const seed of seeds) signatures[base58(ed25519.getPublicKey(seed))] = ed25519.sign(message, seed);
  return { ...tx, signatures } as Transaction;
}

const wire = (tx: Transaction) => getBase64EncodedWireTransaction(tx);

export async function sendWire(client: SprClient, base64Wire: string): Promise<{ signature: string; slot: bigint }> {
  const signature = await client.solanaRpc
    .sendTransaction(base64Wire as Base64EncodedWireTransaction, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" })
    .send();
  const slot = await client.confirmTransaction(signature);
  return { signature, slot };
}

// ------------------------------------------------------------------ assets ----

async function mintInfo(client: SprClient, mint: Address) {
  const { value } = await client.solanaRpc.getAccountInfo(mint, { encoding: "base64" }).send();
  if (!value) throw new Error("mint not found");
  const data = Uint8Array.from(atob(value.data[0]), (c) => c.charCodeAt(0));
  return { tokenProgram: value.owner, decimals: data[44]!, supply: new DataView(data.buffer).getBigUint64(36, true) };
}

// a mint's registration never changes once made, so hits are cached per rpc client (one network each). misses get
// asked again every time
const registeredBy = new WeakMap<object, Map<string, ReturnType<typeof decodeSplAssetRegistry>>>();
const unkeyed = new Map<string, ReturnType<typeof decodeSplAssetRegistry>>();
function registeredFor(client: Pick<SprClient, "solanaRpc">) {
  const rpc: unknown = client.solanaRpc;
  if (typeof rpc !== "object" || rpc === null) return unkeyed;
  let found = registeredBy.get(rpc);
  if (!found) registeredBy.set(rpc, (found = new Map()));
  return found;
}

// asset ids for `mints` from the pool's per-mint registry pdas, 100 accounts a call
async function assetRegistry(client: SprClient, mints: Address[]): Promise<AssetRegistry> {
  const registry = new AssetRegistry();
  const registered = registeredFor(client);
  const key = (mint: Address) => `${String(client.tree)}:${mint}`;
  const wanted = [...new Set(mints)].filter((m) => m !== SOL_MINT);
  const unknown = wanted.filter((m) => !registered.has(key(m)));
  const chunks: Address[][] = [];
  for (let i = 0; i < unknown.length; i += 100) chunks.push(unknown.slice(i, i + 100));
  await Promise.all(
    chunks.map(async (chunk) => {
      const accounts = await client.getMultipleAccounts(await Promise.all(chunk.map((m) => getSplAssetRegistryAddress(m))));
      accounts.forEach((account, i) => {
        if (account) registered.set(key(chunk[i]!), decodeSplAssetRegistry(account.data));
      });
    }),
  );
  for (const m of wanted) {
    const decoded = registered.get(key(m));
    if (decoded) registry.insert(decoded.assetId, decoded.mint);
  }
  return registry;
}

async function interfaceExists(client: SprClient, mint: Address) {
  return Boolean(await client.getAccount(await getSplAssetVaultAddress(mint)));
}

// ------------------------------------------------------------------ private balance ----

// a key's private balance from the indexer, decrypted locally
async function syncBalance(client: SprClient, seed: Uint8Array, mints: Address[]) {
  if (ON_SERVER) return syncKept(client, seed, mints);
  const keypair = keypairFromSeed(seed);
  const registry = await assetRegistry(client, mints);
  const wallet = new Wallet({ identity: keypair.shieldedAddress(), registry });
  await syncWallet({ wallet, keys: LocalKeys.fromKeypair(keypair, client.proofService), client });
  return { wallet, registry, keypair };
}

// node only (a worker has no window either, hence the versions check): one Wallet per key, synced incrementally from
// its checkpoints. a fresh Wallet re-reads and decrypts the key's whole history, wich takes seconds per payment
const ON_SERVER = typeof window === "undefined" && typeof process !== "undefined" && typeof process.versions?.node === "string";
type Kept = { wallet: Wallet | null; keypair: ReturnType<typeof keypairFromSeed>; queue: Promise<unknown> };
const kept = new Map<string, Kept>();

// does the wallet know every coin registered by the slot it was read to? ids are handed out in order, after SOL's 1
async function knowsEveryCoin(client: SprClient, wallet: Wallet): Promise<boolean> {
  const read = (["transactions", "proofless", "nullifiers"] as const).flatMap((stream) => wallet._checkpointEntries(stream).map(([, slot]) => slot));
  const minContextSlot = read.reduce((a, b) => (a > b ? a : b), 0n);
  const { value } = await client.solanaRpc.getAccountInfo(await getSplAssetCounterAddress(), { encoding: "base64", commitment: client.commitment, minContextSlot }).send();
  if (value?.owner !== SHIELDED_POOL_PROGRAM_ID) return false;
  return BigInt(wallet.registry.entries().length) >= decodeSplAssetCounter(Uint8Array.from(atob(value.data[0]), (c) => c.charCodeAt(0))).nextId - 1n;
}

async function syncKept(client: SprClient, seed: Uint8Array, mints: Address[]) {
  const id = `${String(client.tree)}:${addressOf(seed)}`;
  let k = kept.get(id);
  if (!k) {
    k = { wallet: null, keypair: keypairFromSeed(seed), queue: Promise.resolve() };
    kept.set(id, k);
    if (kept.size > 64) kept.delete(kept.keys().next().value!);
  }
  const entry = k;
  // calls for one key run one after another, a registry change landing mid-sync makes that sync's commit refuse
  const run = entry.queue.then(async () => {
    entry.wallet ??= new Wallet({ identity: entry.keypair.shieldedAddress() });
    const wallet = entry.wallet;
    const known = wallet.registry;
    const missing = mints.filter((m) => {
      try {
        known.assetId(m);
        return false;
      } catch {
        return true;
      }
    });
    if (missing.length) for (const [assetId, mint] of (await assetRegistry(client, missing)).entries()) if (mint !== SOL_MINT) wallet.ensureAsset(assetId, mint);
    const { unknownAssetIds, unknownAssetFields } = await syncWallet({ wallet, keys: LocalKeys.fromKeypair(entry.keypair, client.proofService), client });
    if (unknownAssetIds.length || unknownAssetFields.length) {
      const whole = await knowsEveryCoin(client, wallet).catch(() => false);
      console.error(`sync ${addressOf(seed)}: skipped notes in unknown coins, ids ${unknownAssetIds.slice(0, 8).join(", ") || "none"}${whole ? "" : "; the coin listing was incomplete"}`);
      // this copy is read past them already. with a coin missing from the listing it's dropped, the next call syncs
      // from scratch
      if (!whole) {
        entry.wallet = null;
        return wallet;
      }
    }
    return wallet;
  });
  entry.queue = run.catch(() => undefined);
  const wallet = await run;
  return { wallet, registry: wallet.registry, keypair: entry.keypair };
}

// the private owner is named by its seed, or straight by its owner hash and view tag
type DepositInput = {
  wallet: Address;
  mint: Address;
  amount: bigint;
  topUp?: { to: Address; lamports: bigint };
} & ({ recipientSeed: Uint8Array; recipient?: undefined } | { recipient: { ownerHash: Uint8Array; viewTag: Uint8Array }; recipientSeed?: undefined });

/**
 * The unsigned deposit the user's wallet signs: public SOL or tokens from the wallet into a private owner (the account
 * key). v0, so every wallet can sign it. Creates the mint's interface when it doesn't exist yet and tops up the account
 * key's public SOL for fees.
 */
export async function buildDeposit(client: SprClient, input: DepositInput): Promise<string> {
  return wire(compile(0, input.wallet, await latestLifetime(client), await depositInstructions(client, input)));
}

async function depositInstructions(client: SprClient, input: DepositInput): Promise<Instruction[]> {
  const depositor = createNoopSigner(input.wallet);
  const recipient =
    input.recipient ??
    (() => {
      const a = keypairFromSeed(input.recipientSeed).shieldedAddress();
      return { ownerHash: a.ownerHash(), viewTag: a.confidentialViewTag() };
    })();
  const instructions: Instruction[] = [];
  if (input.topUp && input.topUp.lamports > 0n) instructions.push(transferLamports(input.wallet, input.topUp.to, input.topUp.lamports));
  let asset;
  if (input.mint === SOL_MINT) {
    asset = DepositAsset.sol();
  } else {
    const { tokenProgram } = await mintInfo(client, input.mint);
    if (!(await interfaceExists(client, input.mint))) {
      instructions.push(await getCreateSplInterfaceInstructionAsync({ authority: depositor, mint: input.mint, tokenProgram }));
    }
    const sourceTokenAccount = await getAssociatedTokenAddress(input.wallet, input.mint, tokenProgram);
    asset = DepositAsset.spl({ mint: input.mint, sourceTokenAccount, tokenProgram });
  }
  instructions.push(
    await depositInstruction({
      tree: client.tree,
      depositor,
      deposits: [{ asset, viewTag: recipient.viewTag as Bytes32, recipientOwnerHash: recipient.ownerHash as Bytes32, amount: input.amount }],
    }),
  );
  return instructions;
}

function transferLamports(from: Address, to: Address, lamports: bigint): Instruction {
  // system program Transfer: index 2 as a u32, then the lamports as a u64, both little endian
  const data = new Uint8Array(12);
  data[0] = 2;
  new DataView(data.buffer).setBigUint64(4, lamports, true);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: from, role: AccountRole.WRITABLE_SIGNER },
      { address: to, role: AccountRole.WRITABLE },
    ],
    data,
  };
}

// gets the tx's signature and last valid block height once it's signed and before it's sent. a caller that records it
// there can look for that send after an error instead of sending it twice
type OnSigned = (signature: string, lastValidBlockHeight: bigint) => Promise<void>;

const FITTING_INPUTS = 40; // most utxos whose payment always fits a tx (4,096 bytes) with the proof's signature in it
// all of them, or past FITTING_INPUTS just the largest ones if they cover `amount`
function inputsFor(utxos: readonly Utxo[], amount: bigint): readonly Utxo[] {
  if (utxos.length <= FITTING_INPUTS) return utxos;
  const largest = [...utxos].sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0)).slice(0, FITTING_INPUTS);
  return largest.reduce((sum, u) => sum + u.amount, 0n) >= amount ? largest : utxos;
}

/**
 * Private transfer from one key's private balance to another shielded address. The sender key signs as owner, the fee
 * payer (usually the account key) signs too. Spends the sender's utxos of `mint`.
 */
export async function privateTransfer(
  client: SprClient,
  input: { fromSeed: Uint8Array; payerSeed: Uint8Array; to: ReturnType<ReturnType<typeof keypairFromSeed>["shieldedAddress"]>; mint: Address; amount: bigint; mints: Address[]; onSigned?: OnSigned },
) {
  const { wallet, registry, keypair } = await syncBalance(client, input.fromSeed, input.mints);
  const utxos = inputsFor(wallet.balance(input.mint).utxos, input.amount);
  if (utxos.length === 0) throw new Error("no private balance in that token");
  const payer = addressOf(input.payerSeed);
  const transfer = new ConfidentialTransfer(
    keypair.shieldedAddress(),
    utxos.map((u) => ProofInputUtxo.fromKeypair(u, keypair)),
    payer,
  );
  transfer.send(input.to, input.mint, input.amount);
  const data = await client.proveTransact(transfer.sign(keypair, registry), [keypair]);
  const ix = await transactInstruction({
    payer: createNoopSigner(payer),
    ownerSigners: [createNoopSigner(addressOf(input.fromSeed))],
    inputTree: client.tree,
    outputTree: client.tree,
    data,
  });
  const seeds = input.payerSeed === input.fromSeed ? [input.payerSeed] : [input.payerSeed, input.fromSeed];
  const lifetime = await latestLifetime(client);
  const tx = withSignatures(compile(1, payer, lifetime, [ix]), seeds);
  if (input.onSigned) await input.onSigned(getSignatureFromTransaction(tx), lifetime.lastValidBlockHeight);
  return { ...(await sendWire(client, wire(tx))), registry };
}

export async function publicSol(client: SprClient, who: Address) {
  return (await client.solanaRpc.getBalance(who).send()).value;
}

// who's public amount of mint in its own token acct, 0n while it has none
export async function publicTokens(client: SprClient, who: Address, mint: Address) {
  const { tokenProgram } = await mintInfo(client, mint);
  const { value } = await client.solanaRpc.getAccountInfo(await getAssociatedTokenAddress(who, mint, tokenProgram), { encoding: "base64" }).send();
  if (!value) return 0n;
  const data = Uint8Array.from(atob(value.data[0]), (c) => c.charCodeAt(0));
  return new DataView(data.buffer).getBigUint64(64, true);
}
