// ends the curve's coins on devnet for good w/ the devnet build's close_curve: each curve's tokens burned, and what its
// curve, SOL vault and token account hold paid to the devnet deployer (the upgrade authority). mints + metadata stay.
// the Helius key comes from .env.devnet.local and is never printed (hide() masks it).
//   node scripts/curve-close-devnet.mjs --check [mint ...]   lists the coins and simulates each close: sends nothing
//   node scripts/curve-close-devnet.mjs [mint ...]           closes those, or every coin
// works on the test copy's coins; the live program's only w/ CURVE_ID set to it (see curve-devnet-id.mjs)
import { readFileSync } from "node:fs";
import {
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import "./curve-devnet-id.mjs";
import { CONFIG, CURVE, TOKEN, closeCurveIx, closedEvent, curveAccounts } from "./curve-ring.mjs";
import { devnetRpc, heliusKey } from "./curve-e2e.mjs";

const { KEY, hide } = heliusKey();
const rpc = await devnetRpc(KEY);
const deployer = await createKeyPairSignerFromBytes(
  Uint8Array.from(JSON.parse(readFileSync(new URL("../../onchain/.keys/devnet-deployer.json", import.meta.url), "utf8"))),
);
const check = process.argv.includes("--check");
const only = process.argv.slice(2).filter((a) => !a.startsWith("--"));

const log = (...a) => console.log(...a.map(hide));
const sol = (l) => (Number(l) / 1e9).toFixed(9);
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const json = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? String(x) : x));
const dec = getAddressDecoder();
const owned = () => rpc.getProgramAccounts(CURVE, { encoding: "base64", commitment: "confirmed" }).send();
const info = async (k) => (await rpc.getAccountInfo(k, { encoding: "base64", commitment: "confirmed" }).send()).value;
const balance = async (k) => (await rpc.getBalance(k, { commitment: "confirmed" }).send()).value;

// every curve the program owns, in whatever layout made it: the mint is at bytes 8..40 in all of them
const coins = [];
for (const { pubkey, account } of await owned()) {
  if (pubkey === CONFIG) continue;
  const d = Buffer.from(account.data[0], "base64");
  const mint = dec.decode(d.subarray(8, 40));
  const c = await curveAccounts(mint);
  if (c.curve !== pubkey) {
    log("skipped, not a curve:", pubkey, d.length, "bytes");
    continue;
  }
  if (only.length && !only.includes(mint)) continue;
  const [vault, tokens] = await Promise.all([info(c.solVault), info(c.tokenVault)]);
  // spl token account: owner at bytes 32..64, amount (u64) at 64
  const t = tokens && Buffer.from(tokens.data[0], "base64");
  const vaultOk = tokens?.owner === TOKEN && dec.decode(t.subarray(32, 64)) === pubkey;
  coins.push({ mint, bytes: d.length, worth: account.lamports + (vault?.lamports ?? 0n) + (tokens?.lamports ?? 0n), tokens: vaultOk ? t.readBigUInt64LE(64) : null });
}
for (const m of only) if (!coins.some((x) => x.mint === m)) log("no curve for", m);
const start = await balance(deployer.address);
log("program", CURVE, "|", check ? "checking" : "closing", coins.length, "coins | their accounts hold", sol(coins.reduce((s, x) => s + x.worth, 0n)), "SOL | deployer has", sol(start), "SOL");

async function signed(mint) {
  const ix = await closeCurveIx({ authority: deployer.address, mint, to: deployer.address });
  const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  return signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(deployer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstructions([ix], m),
    ),
  );
}

async function land(tx) {
  const sig = getSignatureFromTransaction(tx);
  await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
  for (let i = 0; i < 120; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
      if (st.err) throw new Error(`${sig} failed: ${json(st.err)}`);
      const t = await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
      return { sig, logs: t.meta.logMessages ?? [], fee: BigInt(t.meta.fee) };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`not confirmed: ${sig}`);
}

let paid = 0n;
let burned = 0n;
let bad = 0;
for (const x of coins) {
  const head = `${short(x.mint)} (${x.bytes} bytes)`;
  if (x.tokens === null) {
    log(head, "skipped: its token account is not the curve's");
    bad++;
    continue;
  }
  const tx = await signed(x.mint);
  if (check) {
    const r = (await rpc.simulateTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", commitment: "confirmed" }).send()).value;
    const ev = closedEvent(r.logs ?? []);
    if (r.err || !ev) bad++;
    log(head, r.err ? `refused: ${json(r.err)} | ${(r.logs ?? []).filter((l) => l.includes("Error")).join(" | ")}` : `pays ${sol(ev.sol)} SOL, burns ${ev.tokens} tokens`);
    continue;
  }
  const l = await land(tx);
  const ev = closedEvent(l.logs);
  const right = ev?.mint === x.mint && ev.sol === x.worth && ev.tokens === x.tokens;
  if (!right) bad++;
  paid += ev?.sol ?? 0n;
  burned += ev?.tokens ?? 0n;
  log(head, "closed: paid", sol(ev?.sol ?? 0n), "SOL, burned", ev?.tokens, "tokens | all its accounts held:", right, "|", l.sig);
}

const left = await owned();
const end = await balance(deployer.address);
log(check ? "checked" : "closed", coins.length - bad, "of", coins.length, check ? "" : `| paid back ${sol(paid)} SOL, burned ${burned} tokens | deployer ${sol(start)} -> ${sol(end)} SOL`);
log("the program now owns", left.length, "accounts:", left.map(({ pubkey, account }) => `${short(pubkey)} ${Buffer.from(account.data[0], "base64").length} bytes${pubkey === CONFIG ? " (config)" : ""}`).join(", "));
process.exit(bad ? 1 : 0);
