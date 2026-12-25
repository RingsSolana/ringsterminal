// devnet faucet next to rings_curve: 0.1 SOL to a member's wallet from one that's topped up by hand
// (RINGS_CURVE_FAUCET_KEY, keypair file), once a day per wallet and per network address. off unless the curve is on and
// the key is set. claims go to faucet-devnet.jsonl (wallet + transfer, public on chain anyway), network addresses stay
// in memory only
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isAddress,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { untilConfirmed } from "@/server/curve";
import { sleep } from "@/server/curveHistory";
import { curveDataDir, curveOn, env } from "@/server/env";
import { ApiError } from "@/server/http";
import { SIGNATURE_FEE } from "../lib/curve/relay";

export const FAUCET_LAMPORTS = 100_000_000n;
const DAY = 86_400_000;
const HELD_MS = 10_000; // the page's balance is read from chain at most this often
// the key may hold SOL on other clusters too, it only ever sends on devnet
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const SYSTEM = address("11111111111111111111111111111111");

type Faucet = {
  rpc: ReturnType<typeof createSolanaRpc>;
  signer: KeyPairSigner;
  rent0: bigint;
  file: string;
  // last claim per wallet / per network address, last 24 h only
  wallets: Map<string, number>;
  ips: Map<string, number>;
  held?: { at: number; lamports: Promise<bigint> }; // balance when last read
};
const slots = globalThis as { __ringsCurveFaucet?: Promise<Faucet> };

export const faucetOn = () => curveOn() && !!process.env.RINGS_CURVE_FAUCET_KEY;

function faucet(): Promise<Faucet> {
  if (!faucetOn()) throw new ApiError(404, "Not found.");
  slots.__ringsCurveFaucet ??= (async () => {
    const key = JSON.parse(readFileSync(resolve(process.env.RINGS_CURVE_FAUCET_KEY!), "utf8"));
    const signer = await createKeyPairSignerFromBytes(Uint8Array.from(key));
    const rpc = createSolanaRpc(env().rpcUrl);
    if ((await rpc.getGenesisHash().send()) !== DEVNET_GENESIS) throw new Error("the faucet's RPC isn't devnet");
    const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
    const dir = curveDataDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "faucet-devnet.jsonl");
    const wallets = new Map<string, number>();
    const since = Date.now() - DAY;
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        try {
          const r = JSON.parse(line) as { at: number; wallet: string };
          if (r.at > since && r.at > (wallets.get(r.wallet) ?? 0)) wallets.set(r.wallet, r.at);
        } catch {
          // an empty or cut line
        }
      }
    }
    return { rpc, signer, rent0, file, wallets, ips: new Map() };
  })().catch((err) => {
    slots.__ringsCurveFaucet = undefined;
    throw err;
  });
  return slots.__ringsCurveFaucet;
}

function heldNow(f: Faucet): Promise<bigint> {
  const lamports = f.rpc.getBalance(f.signer.address, { commitment: "confirmed" }).send().then((r) => BigInt(r.value));
  const read = { at: Date.now(), lamports };
  f.held = read;
  lamports.catch(() => {
    if (f.held === read) f.held = undefined;
  });
  return lamports;
}

// what it can still give (balance - rent - one fee) and when this network address may ask again
export async function faucetLeft(ip: string) {
  const f = await faucet();
  const now = Date.now();
  const held = await (f.held && now - f.held.at < HELD_MS ? f.held.lamports : heldNow(f));
  const spare = held - f.rent0 - SIGNATURE_FEE;
  const last = f.ips.get(ip) ?? 0;
  return { left: spare > 0n ? spare : 0n, amount: FAUCET_LAMPORTS, nextAt: now - last < DAY ? last + DAY : null };
}

function transfer(from: Address, to: Address, lamports: bigint): Instruction {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true); // system program Transfer
  view.setBigUint64(4, lamports, true);
  return {
    programAddress: SYSTEM,
    accounts: [
      { address: from, role: AccountRole.WRITABLE_SIGNER },
      { address: to, role: AccountRole.WRITABLE },
    ],
    data,
  };
}

// 0.1 devnet SOL to `wallet`. refused if that wallet or this network address had some in the last 24 h (the answer
// says when to ask again) or if paying would leave the faucet under rent. the claim is taken in the same tick as the
// checks so two requests at once cant both pass, and given back if nothing was sent
export async function faucetClaim(wallet: unknown, ip: string) {
  const f = await faucet();
  if (typeof wallet !== "string" || !isAddress(wallet)) throw new ApiError(400, "That isn't a Solana address.");
  const to = address(wallet);
  if (to === f.signer.address) throw new ApiError(400, "That's the faucet's own address.");
  const now = Date.now();
  for (const m of [f.wallets, f.ips]) for (const [k, at] of m) if (now - at >= DAY) m.delete(k);
  const last = Math.max(f.wallets.get(to) ?? 0, f.ips.get(ip) ?? 0);
  if (last) throw new ApiError(429, f.wallets.has(to) ? "This wallet claimed today." : "Your network claimed today.", { nextAt: last + DAY });
  f.wallets.set(to, now);
  f.ips.set(ip, now);
  let sent = false;
  try {
    const held = await heldNow(f);
    if (held < FAUCET_LAMPORTS + SIGNATURE_FEE + f.rent0) throw new ApiError(503, "The faucet is empty for now.", { empty: true });
    const { value: lifetime } = await f.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const signed = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(f.signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) => appendTransactionMessageInstruction(transfer(f.signer.address, to, FAUCET_LAMPORTS), m),
      ),
    );
    const sig = getSignatureFromTransaction(signed);
    const wire = getBase64EncodedWireTransaction(signed);
    const sim = (await f.rpc.simulateTransaction(wire, { encoding: "base64", sigVerify: true, commitment: "confirmed" }).send()).value;
    if (sim.err) throw new ApiError(502, "The network refused the transfer.");
    await f.rpc.sendTransaction(wire, { encoding: "base64", skipPreflight: true }).send();
    sent = true;
    // 120 reads, 500 ms after each
    const st = await untilConfirmed(
      () => f.rpc.getSignatureStatuses([sig]).send().then((r) => r.value[0]),
      async (asked) => {
        if (asked) await sleep(500);
        return asked < 120;
      },
    );
    if (!st) throw new ApiError(504, "Sent, but not confirmed in a minute. Check your wallet before asking again.", { sig, nextAt: now + DAY });
    if (st.err) {
      sent = false;
      throw new ApiError(502, "The transfer failed on chain.");
    }
    appendFileSync(f.file, JSON.stringify({ at: now, wallet: to, lamports: String(FAUCET_LAMPORTS), sig }) + "\n");
    f.held = { at: Date.now(), lamports: Promise.resolve(held - FAUCET_LAMPORTS - SIGNATURE_FEE) };
    return { sig, lamports: FAUCET_LAMPORTS, nextAt: now + DAY };
  } catch (e) {
    if (!sent) {
      if (f.wallets.get(to) === now) f.wallets.delete(to);
      if (f.ips.get(ip) === now) f.ips.delete(ip);
    }
    throw e;
  }
}
