// the curve's ring on devnet, straight against Helius's devnet pool, indexer and prover. the Helius key comes from
// .env.devnet.local and is never printed (hide() masks it); the devnet deployer is the upgrade authority. the
// relayer is the one the config names, if that's the deployer or the site's (its key file named in .env.devnet.local).
//   node scripts/curve-ring-devnet-e2e.mjs --check   simulates creating the ring config against devnet's pool, sigs
//                                                    off: costs nothing
//   node scripts/curve-ring-devnet-e2e.mjs           the ring and the relayer (once), an entry, a coin paid for from
//                                                    the ring, a buy, a sell, a top-up from a main-pool balance and a
//                                                    buy out of it, refusals (simulated, a miss is only logged), a buy
//                                                    through a relayer on the config's list, a buy and a sell-all in
//                                                    pieces w/ notes of older keys (one sell piece fails on purpose,
//                                                    then gets retried), those notes moved in, ready trades (proved
//                                                    ahead: two from the same notes, one past its end, a sell), the
//                                                    record rebuilt from chain and an exit out of it, the relayer paid
//                                                    back each time, what the payments show. leftovers go back
//   CURVE_PROVER=http://localhost:3001               proofs from our own prover on loopback (no TEE); note paths from
//                                                    Helius's indexer, or fetched by the prover itself w/
//                                                    CURVE_PROOF_DATA=prover
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountRole,
  address,
  createKeyPairSignerFromBytes,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  signBytes,
  signTransaction,
} from "@solana/kit";
import { SHIELDED_POOL_PROGRAM_ID, SOL_MINT, ShieldedKeypair, buildDepositTransaction, createSprClient } from "@heliuslabs/spr";
import { SignedTeePolicy } from "@heliuslabs/spr/client";
import { compileUnsignedTransaction } from "@heliuslabs/spr/internal";
import { getCreateSplInterfaceInstructionAsync } from "@heliuslabs/spr/instructions";
import { setting } from "./curve-devnet-id.mjs";
import {
  ATA_PROGRAM, CONFIG, CURVE, KEY_MESSAGE, MAX_RELAY_FEE, OWNER, POOL_TOKENS, RING_CONFIG, RING_DEPOSIT, RING_TRANSACT, RingWallet, SPENDS, SYSTEM, TOKEN, TOTAL_SUPPLY,
  buyIx, closeCurveIx, closedEvent, createCost, createIx, createdEvent, curveAccounts, curveHistory, disc, exitIx, exitVault, mainPoolSol, marketCap, pda, poolCalls,
  quoteBuy, quoteSell, readConfig, readCurve, readRingDeposit, readRingTransfer, relayCost, ringFetch, sellIx, setRelayerIx, tradeEvent, u64, u8,
} from "./curve-ring.mjs";
import { fund } from "./curve-fund.mjs";
import { olderWallet } from "./curve-older-notes.mjs";
import { heliusKey, transfer } from "./curve-e2e.mjs";

const { KEY, hide } = heliusKey({ logs: true });

const HOST = "https://devnet.helius-rpc.com";
const LOADER = address("BPFLoaderUpgradeab1e11111111111111111111111");
const PROTOCOL_CONFIG = address("EienwBSpsbAetT3RAAMzVA9rB5RHgCF7yTH7FFST6AK5");
const CREATE_RING_CONFIG = 8;
const CU = 1_400_000;
const SOL = 1_000_000_000n;
const ENTRY = 50_000_000n;
const BUY = 20_000_000n;
// what each trade piece pays the relayer on top of the network cost, where a relay asks for it (RINGS_CURVE_PROOF_FEE)
const PROOF_FEE = 100_000n;

const log = (...a) => console.log(...a.map(hide));
const sol = (l) => (Number(l) / 1e9).toFixed(9);
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const enc = getAddressEncoder();

const OWN_PROVER = process.env.CURVE_PROVER;
const client = await createSprClient({
  solanaRpcUrl: `${HOST}/?api-key=${KEY}`,
  indexerUrl: `${HOST}/v1/spr?api-key=${KEY}`,
  ...(OWN_PROVER
    ? { proverUrl: OWN_PROVER, proofDataSource: process.env.CURVE_PROOF_DATA ?? "client" }
    : { proverUrl: `${HOST}/v1/spr?api-key=${KEY}`, proofDataSource: "prover", proverTee: SignedTeePolicy.forNetwork("devnet"), fetch: ringFetch() }),
});
if (OWN_PROVER) log("prover:", OWN_PROVER, "| note paths from", client.proofDataSource === "client" ? "Helius's indexer, fetched here" : "the prover");
const rpc = client.solanaRpc;
const signerOf = async (file) => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(file, "utf8"))));
const deployer = await signerOf(new URL("../../onchain/.keys/devnet-deployer.json", import.meta.url));
const siteKey = setting("RINGS_CURVE_RELAYER_KEY") && resolve(fileURLToPath(new URL("..", import.meta.url)), setting("RINGS_CURVE_RELAYER_KEY"));
const siteRelayer = siteKey && existsSync(siteKey) ? await signerOf(siteKey) : undefined;

async function compile(instructions, feePayer) {
  const lifetime = (await rpc.getLatestBlockhash().send()).value;
  return compileUnsignedTransaction({ feePayer, lifetime, instructions, setupInstructions: [], computeUnitLimit: CU });
}

async function send(instructions, signers) {
  return submit(await signTransaction(signers.map((s) => s.keyPair), await compile(instructions, signers[0].address)));
}

// a tx the SDK built, signed and sent like the rest
async function sendBuilt(tx, signers) {
  return submit(await signTransaction(signers.map((s) => s.keyPair), tx));
}

async function submit(signed) {
  const sig = getSignatureFromTransaction(signed);
  await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", skipPreflight: true }).send();
  for (let i = 0; i < 120; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
      const t = await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
      if (st.err) {
        const e = new Error(`${sig} failed: ${JSON.stringify(st.err, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
        e.sig = sig;
        e.logs = t?.meta?.logMessages ?? [];
        e.payer = BigInt(t?.meta?.postBalances?.[0] ?? 0) - BigInt(t?.meta?.preBalances?.[0] ?? 0);
        throw e;
      }
      await client.confirmTransaction(sig);
      const keys = t?.transaction?.message?.accountKeys ?? [];
      return {
        sig,
        slot: st.slot,
        cu: t?.meta?.computeUnitsConsumed,
        size: signed.messageBytes.length,
        logs: t?.meta?.logMessages ?? [],
        keys,
        signers: Number(t?.transaction?.message?.header?.numRequiredSignatures ?? 0),
        // the fee payer's balance change, read from the transaction itself
        payer: BigInt(t?.meta?.postBalances?.[0] ?? 0) - BigInt(t?.meta?.preBalances?.[0] ?? 0),
      };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`not confirmed: ${sig}`);
}

// signed and simulated, never sent, so the refusals cost nothing
async function simulate(instructions, signers) {
  const signed = await signTransaction(signers.map((s) => s.keyPair), await compile(instructions, signers[0].address));
  const r = await rpc.simulateTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", sigVerify: true, commitment: "confirmed" }).send();
  return { err: r.value.err, logs: r.value.logs ?? [] };
}

const balance = async (a) => BigInt((await rpc.getBalance(a, { commitment: "confirmed" }).send()).value);
const account = async (a) => (await rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send()).value;

// --check: creating the ring config, simulated against devnet's pool w/o sig checks
async function check() {
  if (await account(RING_CONFIG)) {
    log("the ring config already exists on devnet: nothing to simulate");
    return;
  }
  const create = {
    programAddress: SHIELDED_POOL_PROGRAM_ID,
    accounts: [
      { address: deployer.address, role: AccountRole.WRITABLE_SIGNER },
      { address: PROTOCOL_CONFIG, role: AccountRole.READONLY },
      { address: RING_CONFIG, role: AccountRole.WRITABLE_SIGNER },
      { address: SYSTEM, role: AccountRole.READONLY },
    ],
    data: Buffer.concat([u8(CREATE_RING_CONFIG), enc.encode(CURVE), enc.encode(deployer.address)]),
  };
  const tx = await compile([create], deployer.address);
  const r = await rpc.simulateTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true }).send();
  log(r.value.logs?.filter((l) => !l.includes("consumed") || l.includes(SHIELDED_POOL_PROGRAM_ID)).join("\n"));
  log(r.value.err ? `devnet's pool refused: ${JSON.stringify(r.value.err)}` : `devnet's pool takes the ring config (${r.value.unitsConsumed} cu)`);
}

if (process.argv.includes("--check")) {
  await check();
  process.exit(0);
}

// books: every vault lamport is rent, reserve or an owed fee; tokens are in the vault or the ring
async function books(c) {
  const s = readCurve(Buffer.from((await account(c.curve)).data[0], "base64"));
  const vault = await balance(c.solVault);
  const rent = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
  const tokens = BigInt((await rpc.getTokenAccountBalance(c.tokenVault, { commitment: "confirmed" }).send()).value.amount);
  const supply = BigInt((await rpc.getTokenSupply(c.mint, { commitment: "confirmed" }).send()).value.amount);
  const ok = vault === rent + s.sol_reserve + s.fees_owed
    && tokens === (s.bonded ? s.pool_tokens : POOL_TOKENS + s.tokens_for_sale)
    && supply === TOTAL_SUPPLY;
  return { ok, s, vault, tokens, supply };
}

const program = await account(CURVE);
if (!program?.executable) throw new Error("rings_curve is not on devnet yet: deploy it first");
const start = await balance(deployer.address);
log("deployer", short(deployer.address), "has", sol(start), "SOL");
let relayed = 0n;

// ---- the ring, once: the deployer is the upgrade authority and becomes the ring's authority
let r;
if (!(await account(RING_CONFIG))) {
  const programData = await pda([enc.encode(CURVE)], LOADER);
  r = await send(
    [{
      programAddress: CURVE,
      accounts: [
        { address: deployer.address, role: AccountRole.WRITABLE_SIGNER },
        { address: deployer.address, role: AccountRole.READONLY_SIGNER },
        { address: CURVE, role: AccountRole.READONLY },
        { address: programData, role: AccountRole.READONLY },
        { address: PROTOCOL_CONFIG, role: AccountRole.READONLY },
        { address: RING_CONFIG, role: AccountRole.WRITABLE },
        { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
        { address: SYSTEM, role: AccountRole.READONLY },
      ],
      data: disc("init_ring"),
    }],
    [deployer],
  );
  log("ring created:", r.sig);
}
const ring = Buffer.from((await account(RING_CONFIG)).data[0], "base64");
log("ring config", short(RING_CONFIG), ring.length, "bytes | activated", ring.at(-2), "| paused", ring.at(-3));

// ---- the relayer: the one the config names if its key is here, the deployer if none is named yet
const config = await account(CONFIG);
const named = config && readConfig(Buffer.from(config.data[0], "base64"));
const relayer = [siteRelayer, deployer].find((x) => x && x.address === named) ?? (!named || process.argv.includes("--take-relayer") ? deployer : undefined);
if (!relayer) throw new Error(`the config names ${short(named)}, whose key isn't here (--take-relayer names the deployer, and stops the site's trades until the other is named again)`);
if (named !== relayer.address) {
  r = await send([await setRelayerIx({ payer: deployer.address, authority: deployer.address, relayer: relayer.address })], [deployer]);
  log("relayer named:", r.sig);
}
log("config", short(CONFIG), "names relayer", short(relayer.address), relayer === deployer ? "= the deployer" : "= the site's");
// every tx the relayer sent for alice + what it was, for the last check
const hers = [];

// amount from alice's wallet into w's ring the way the site does it; the deployer covers the deposit's costs
const into = async (w, amount) => {
  await send([transfer(deployer, alice.address, amount + (await relayCost(client)) + 5_000n)], [deployer]);
  return fund(w, { wallet: alice.address, amount, relayer: relayer.address, deposit: (tx) => sendBuilt(tx, [alice]), relay: (ix) => send([ix], [relayer]) });
};

// ---- entry: alice's wallet puts SOL in the ring. the deposit into the pool is the one step that shows her wallet
const alice = await generateKeyPairSigner();
// her ring keys come from her wallet's signature, so any device of hers can rebuild them
const aliceSignature = () => signBytes(alice.keyPair.privateKey, new TextEncoder().encode(KEY_MESSAGE));
const A = await RingWallet.fromSignature(client, await aliceSignature());
const opened = await curveHistory(rpc);
await A.scan(opened); // scanned before first use, as the app does on open
const O = olderWallet(A);
r = await into(O, ENTRY);
A.add(O.utxos[0]);
hers.push(["top-up", r]);
relayed += r.payer;
log("alice put", sol(ENTRY), "SOL in, in a note of an older key:", r.sig, "| her wallet in the top-up:", r.keys.includes(alice.address));

// ---- a coin made out of alice's ring SOL: the relayer opens and signs everything and is paid back exactly
const mintKey = await generateKeyPairSigner();
const c = await curveAccounts(mintKey.address);
const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
const cost = await createCost(client);
let pay = await A.withdrawal({ asset: SOL_MINT, amount: cost + rent0, to: c.solVault, payer: relayer.address });
r = await send(
  [
    await createIx(c, relayer.address, pay, { name: "Ring Devnet", symbol: "RDEV", uri: "https://rings.run/t.json" }),
    await getCreateSplInterfaceInstructionAsync({ authority: relayer, mint: c.mint }),
  ],
  [relayer, mintKey],
);
hers.push(["creation", r]);
relayed += r.payer;
A.settle(pay.spends, pay.rest);
await A.refreshAssets();
let b = await books(c);
log("anonymous creation: mint", c.mint, "| paid from the ring", sol(cost + rent0), "| relayer's balance change", r.payer, "| vault", await balance(c.solVault),
  "| fee", b.s.fee_bps, "bps | books ok", b.ok, "| cu", r.cu, "| bytes", r.size, "| signers", r.signers, "| alice in it:", r.keys.includes(alice.address));
log("  ", r.sig);
const made = createdEvent(r.logs);
if (made?.marketCap !== marketCap(b.s)) throw new Error(`the creation logged ${made?.marketCap} as its start, the curve is at ${marketCap(b.s)}`);
log("  starts at a", sol(made.marketCap), "SOL market cap, as logged");

// where each output's data sits in a ring transfer, walked the way rings_curve reads it
function outputData(data) {
  let o = 1 + 8 + 33 + 16;
  const legs = data[o++];
  for (let i = 0; i < legs; i++) o += data[o] >= 2 ? 10 : 9;
  for (let i = 0; i < 2; i++) o += data[o] === 1 ? 33 : 1;
  const outs = [];
  for (let i = 0, n = data[o++]; i < n; i++) {
    o += 32;
    o += data[o] === 0 ? 33 : 2;
    if (data[o++] === 1) {
      const len = data.readUInt16LE(o);
      outs.push({ start: o + 2, len });
      o += 2 + len;
    }
  }
  return outs;
}
// an encrypted output: tag 1, a u32 length (the rest), then the payload w/ its scheme byte first
const encrypted = (d, { start, len }) => len > 5 && d[start] === 1 && d.readUInt32LE(start + 1) === len - 5;

// w's payment for a buy of amount lamports or a sell of amount tokens, w/ its terms signed
const buyPay = async (w, amount) =>
  w.withdrawal({ asset: SOL_MINT, amount, to: c.solVault, payer: relayer.address, trade: { side: "buy", mint: c.mint, relayFee: await relayCost(client) } });
const sellPay = async (w, amount) =>
  w.withdrawal({ asset: c.mint, amount, to: c.tokenVault, payer: relayer.address, mint: c.mint, trade: { side: "sell", mint: c.mint, relayFee: await relayCost(client) } });
// what a trade gave w besides its change: a note of its ring's key, wich the payment names
const outOf = (w, pay, asset, amount) => ({ key: pay.rest.key, id: w.payKey("out", pay.spends), asset, amount, blinding: w.blinding(w.payKey("out", pay.spends)) });

// ---- anonymous buy: only the relayer signs, nothing in it names alice, and the payment covers the relayer
pay = await buyPay(A, BUY);
const schemes = outputData(pay.data).map((o) => (encrypted(pay.data, o) ? `scheme ${pay.data[o.start + 5]}` : "random"));
log("a payment's outputs:", schemes.join(", "));
const quotedTokens = quoteBuy(b.s, BUY - pay.terms.relayFee).tokensOut;
r = await send([buyIx(c, client.tree, pay, { relayer: relayer.address })], [relayer]);
hers.push(["buy", r]);
relayed += r.payer;
let ev = tradeEvent(r.logs);
A.settle(pay.spends, pay.rest, outOf(A, pay, c.mint, ev.tokens));
b = await books(c);
log("anonymous buy: tokens", ev.tokens, "| curve took", sol(ev.sol), "| fee", ev.fee, "| relay fee", ev.relayFee, "| relayer's balance change", r.payer,
  "| cu", r.cu, "| bytes", r.size, "| signers", r.signers, "| books ok", b.ok, "| alice in it:", r.keys.includes(alice.address),
  "| quote matches:", ev.tokens === quotedTokens);
log("  ", r.sig);

// ---- anonymous sell of half: the relay fee comes out of the proceeds
const half = A.balance(c.mint) / 2n;
pay = await sellPay(A, half);
const quotedSol = quoteSell(b.s, half).solOut;
r = await send([sellIx(c, client.tree, pay, { relayer: relayer.address })], [relayer]);
hers.push(["sell", r]);
relayed += r.payer;
ev = tradeEvent(r.logs);
A.settle(pay.spends, pay.rest, outOf(A, pay, SOL_MINT, ev.sol - ev.relayFee));
b = await books(c);
log("anonymous sell: tokens in", ev.tokens, "| SOL to alice", sol(ev.sol - ev.relayFee), "| relay fee", ev.relayFee, "| relayer's balance change", r.payer,
  "| cu", r.cu, "| books ok", b.ok, "| alice in it:", r.keys.includes(alice.address), "| quote matches:", ev.sol === quotedSol);
log("  ", r.sig);

// ---- a top-up from the main pool: bob's Rings balance pays into the ring. the pool shows his Rings account spent, not
// how much; the relayer's cost comes out of it through `exit`, w/ the relayer as `to`
const bob = await generateKeyPairSigner();
const bobKey = ShieldedKeypair.generate();
const TOP_UP = SOL / 50n;
const topUpFee = await relayCost(client);
await send([transfer(deployer, bob.address, TOP_UP + topUpFee + SOL / 200n)], [deployer]);
r = await sendBuilt(
  await buildDepositTransaction({ client, feePayer: bob.address, depositor: bob.address, recipient: bobKey.shieldedAddress(), asset: SOL_MINT, amount: TOP_UP + topUpFee }),
  [bob],
);
log("bob's wallet put", sol(TOP_UP + topUpFee), "SOL into his Rings balance (a public deposit, as today):", r.sig);
const notes = await mainPoolSol(client, bobKey, r.slot);
if (notes.length !== 1) throw new Error(`bob's main-pool notes: ${notes.length}`);
const B = await RingWallet.create(client, randomBytes(32));
const top = await B.topUp({ owner: bobKey, notes, relayer: relayer.address, relayFee: topUpFee });
r = await send([await exitIx(relayer.address, top, { relayer: relayer.address })], [relayer]);
hers.push(["top-up", r]);
relayed += r.payer;
B.add(top.utxo);
const topData = Buffer.from(top.data);
const bobOwner = Buffer.from(bobKey.signingPublicKey().ed25519());
log("top-up: ring note", sol(top.utxo.amount), "| relayer's balance change", r.payer, "| exit vault left", await balance(await exitVault(relayer.address)),
  "| names bob's Rings account:", topData.includes(bobOwner), "| amount in it:", topData.includes(u64(top.utxo.amount)) || topData.includes(u64(TOP_UP + topUpFee)),
  "| bob's wallet in it:", r.keys.includes(bob.address),
  "| outputs:", outputData(topData).map((o) => (encrypted(topData, o) ? `scheme ${topData[o.start + 5]}` : "random")).join(", "), "| cu", r.cu, "| bytes", r.size);
log("  ", r.sig);

// ---- bob buys w/ all of it: his ring's key pays now, and the buy shows neither that key nor his Rings account
pay = await buyPay(B, B.balance(SOL_MINT));
r = await send([buyIx(c, client.tree, pay, { relayer: relayer.address })], [relayer]);
hers.push(["buy", r]);
relayed += r.payer;
ev = tradeEvent(r.logs);
B.settle(pay.spends, pay.rest, outOf(B, pay, c.mint, ev.tokens));
b = await books(c);
log("bob's buy: tokens", ev.tokens, "| curve took", sol(ev.sol), "| relayer's balance change", r.payer, "| books ok", b.ok,
  "| names bob's Rings account:", Buffer.from(pay.data).includes(bobOwner), "| bob's wallet in it:", r.keys.includes(bob.address), "| cu", r.cu);
log("  ", r.sig);
const bobLeft = await balance(bob.address);
if (bobLeft > 0n) await send([transfer(bob, deployer.address, bobLeft)], [deployer, bob]);

// ---- refusals, simulated: each should fail with its error. nb: a miss only logs NOT AS EXPECTED, the run goes on
async function refused(label, build, want) {
  let { err, logs } = await build();
  // a node behind the one that gave the blockhash doesn't know it yet
  for (let i = 0; err === "BlockhashNotFound" && i < 5; i++) {
    await new Promise((r) => setTimeout(r, 1_000));
    ({ err, logs } = await build());
  }
  const hit = !!err && logs.some((l) => l.includes(want));
  const shown = JSON.stringify(err, (_, v) => (typeof v === "bigint" ? Number(v) : v));
  log(`refused ${label}: ${hit ? want : `NOT AS EXPECTED: ${shown} ${logs.slice(-3).join(" | ")}`}`);
}
const fresh = await generateKeyPairSigner();
const terms = { side: "buy", mint: c.mint, relayFee: 10_000n };
await refused("payment to someone else", async () => {
  const p = await A.withdrawal({ asset: SOL_MINT, amount: SOL / 1000n, to: deployer.address, payer: relayer.address, trade: terms });
  return simulate([buyIx(c, client.tree, p, { relayer: relayer.address })], [relayer]);
}, "BadPayment");
await refused("buy under its minimum", async () =>
  simulate([buyIx(c, client.tree, await buyPay(A, SOL / 1000n), { minTokensOut: 10n ** 15n, relayer: relayer.address })], [relayer]), "Slippage");
await refused("relay fee over the cap", async () => {
  const p = await A.withdrawal({ asset: SOL_MINT, amount: SOL / 100n, to: c.solVault, payer: relayer.address, trade: { ...terms, relayFee: MAX_RELAY_FEE + 1n } });
  return simulate([buyIx(c, client.tree, p, { relayer: relayer.address })], [relayer]);
}, "BadRelayFee");
// other terms than the payment signed, then the hash in it changed to match them
const thief = await RingWallet.create(client, randomBytes(32));
const hashOf = (side, t) =>
  createHash("sha256")
    .update(Buffer.concat([`rings-curve/${side}`, enc.encode(c.mint), enc.encode(client.tree), u64(t.relayFee), t.to, ...(t.refund ? [u8(1), t.refund] : [u8(0)])].map((x) => Buffer.from(x))))
    .digest();
for (const [side, ix, p] of [["buy", buyIx, await buyPay(A, SOL / 1000n)], ["sell", sellIx, await sellPay(A, 1_000_000_000n)]]) {
  const mine = () => thief.recipientBytes(thief.take());
  for (const [what, changed] of [
    [side === "buy" ? "the tokens" : "the SOL", { to: mine() }],
    ...(side === "buy" ? [["the refund", { refund: mine() }]] : []),
    ["a bigger relay fee", { relayFee: p.terms.relayFee + 1n }],
  ]) {
    await refused(`a ${side} sent with ${what} to the relayer`, () => simulate([ix(c, client.tree, p, { relayer: relayer.address, ...changed })], [relayer]), "TermsNotSigned");
    const data = Buffer.from(p.data);
    const at = data.indexOf(hashOf(side, p.terms));
    if (at < 0) throw new Error("the payment doesn't hold the hash of its terms");
    hashOf(side, { ...p.terms, ...changed }).copy(data, at);
    await refused("  and the signed hash changed to match", () => simulate([ix(c, client.tree, { ...p, data }, { relayer: relayer.address, ...changed })], [relayer]), `${SHIELDED_POOL_PROGRAM_ID} failed`);
  }
}
await refused("exit sent to another wallet than the proof names", async () => {
  const p = await A.withdrawal({ asset: SOL_MINT, amount: SOL / 1000n, to: await exitVault(fresh.address), payer: relayer.address });
  return simulate([await exitIx(relayer.address, p, { relayer: relayer.address })], [relayer]);
}, "BadPayment");
await refused("the old call for a wallet's own deposit", () =>
  simulate([{ programAddress: CURVE, accounts: [{ address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY }], data: Buffer.concat([disc("enter"), Buffer.from([1, 0, 0, 0, 18])]) }], [deployer]),
"InstructionFallbackNotFound");
await refused("a buy sent by another relayer", async () => {
  const stranger = await generateKeyPairSigner();
  const p = await A.withdrawal({ asset: SOL_MINT, amount: SOL / 1000n, to: c.solVault, payer: stranger.address, trade: terms });
  return simulate([buyIx(c, client.tree, p, { relayer: stranger.address })], [deployer, stranger]);
}, "NotRelayer");
await refused("a creation sent by another relayer", async () => {
  const [stranger, m] = [await generateKeyPairSigner(), await generateKeyPairSigner()];
  const cc = await curveAccounts(m.address);
  const p = await A.withdrawal({ asset: SOL_MINT, amount: SOL / 1000n, to: cc.solVault, payer: stranger.address });
  // funded, else the mint's rent fails before the relayer is checked (Anchor opens init accounts first)
  const fund = transfer(deployer, stranger.address, SOL / 10n);
  return simulate([fund, await createIx(cc, stranger.address, p, { name: "No", symbol: "NO", uri: "" })], [deployer, stranger, m]);
}, "NotRelayer");
// ---- another platform's relayer on the config's list: a real buy goes through it like through ours, and once it's
// off the list the same buy is refused again
const listRelayers = async (keys) => {
  const n = Buffer.alloc(4);
  n.writeUInt32LE(keys.length);
  // same accounts as set_relayer
  const ix = await setRelayerIx({ payer: deployer.address, authority: deployer.address, relayer: deployer.address });
  return send([{ ...ix, data: Buffer.concat([disc("set_relayers"), n, ...keys.map((k) => Buffer.from(enc.encode(k)))]) }], [deployer]);
};
const other = await generateKeyPairSigner();
await send([transfer(deployer, other.address, SOL / 100n)], [deployer]);
await listRelayers([other.address]);
// small, the pieces below want alice's own SOL bigger than any older note
pay = await A.withdrawal({ asset: SOL_MINT, amount: SOL / 1000n, to: c.solVault, payer: other.address, trade: { side: "buy", mint: c.mint, relayFee: await relayCost(client) } });
r = await send([buyIx(c, client.tree, pay, { relayer: other.address })], [other]);
ev = tradeEvent(r.logs);
A.settle(pay.spends, pay.rest, outOf(A, pay, c.mint, ev.tokens));
b = await books(c);
log("a buy sent by a listed relayer:", short(other.address), "| tokens", ev.tokens, "| relay fee", ev.relayFee, "| its balance change", r.payer, "| books ok", b.ok);
log("  ", r.sig);
await listRelayers([]);
await refused("the same relayer's buy once it's off the list", async () => {
  const p = await A.withdrawal({ asset: SOL_MINT, amount: SOL / 1000n, to: c.solVault, payer: other.address, trade: terms });
  return simulate([buyIx(c, client.tree, p, { relayer: other.address })], [other]);
}, "NotRelayer");
const otherLeft = await balance(other.address);
if (otherLeft > 0n) await send([transfer(other, deployer.address, otherLeft)], [deployer, other]);
await refused("tokens out of the ring to a wallet", async () => {
  const ata = await pda([enc.encode(fresh.address), enc.encode(TOKEN), enc.encode(c.mint)], ATA_PROGRAM);
  const open = {
    programAddress: ATA_PROGRAM,
    accounts: [
      { address: deployer.address, role: AccountRole.WRITABLE_SIGNER },
      { address: ata, role: AccountRole.WRITABLE },
      { address: fresh.address, role: AccountRole.READONLY },
      { address: c.mint, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
      { address: TOKEN, role: AccountRole.READONLY },
    ],
    data: u8(1),
  };
  const p = await A.withdrawal({ asset: c.mint, amount: 1n, to: ata, payer: relayer.address, mint: c.mint });
  return simulate([open, await exitIx(fresh.address, p, { relayer: relayer.address })], [deployer, relayer]);
}, "TokensStayInRing");
await refused("a note outside the ring (a real payment, one output's scheme set to 3)", async () => {
  const p = await buyPay(A, SOL / 1000n);
  const out = outputData(p.data).find((o) => encrypted(p.data, o));
  if (!out) return { err: "no encrypted output", logs: [] };
  p.data[out.start + 5] = 3;
  return simulate([buyIx(c, client.tree, p, { relayer: relayer.address })], [relayer]);
}, "NoteOutsideRing");

const sendAll = async (what, pieces) => {
  const landed = await Promise.all(pieces.map((p) => send([p.ix], [relayer])));
  for (const x of landed) hers.push([what, x]);
  return landed;
};
const secs = (t) => ((Date.now() - t) / 1000).toFixed(1);
const sum = (xs) => xs.reduce((s, x) => s + x, 0n);
// a sell of everything empties its notes; a smaller piece leaves change and gets cut to 3 significant figures (sellPlan)
const emptied = (p) => p.pay.rest.amount === 0n;
const cut = (p) => p.pay.rest.amount > 0n && String(p.tokens).replace(/0+$/, "").length <= 3;
const inThem = (landed) => landed.some((x) => x.keys.includes(alice.address));

// ---- what a ring may hold from the site's first page: SOL and tokens in notes of older keys
O.next = A.next;
O.utxos = [];
for (const amount of [12_000_000n, 6_000_000n]) {
  r = await into(O, amount);
  hers.push(["top-up", r]);
  relayed += r.payer;
}
for (const p of await O.buyInPieces({ c, curve: (await books(c)).s, amount: 2_000_000n, relayer: relayer.address })) {
  r = await send([p.ix], [relayer]);
  O.bought(p, r.logs, c.mint);
  hers.push(["buy", r]);
  relayed += r.payer;
}
for (const x of O.utxos) if (!x.spent) A.add(x);
const sets = (asset) => A.holdings(asset).map((h) => `${h.list[0].key === OWNER ? "own" : "older"} ${h.list.length} x ${asset === SOL_MINT ? sol(h.total) : h.total}`).join(", ");
log("alice's ring with notes of older keys: SOL", sets(SOL_MINT), "| tokens", sets(c.mint));

// ---- a buy bigger than one payment can make: a buy per piece, proved and sent together
let t0 = Date.now();
let pieces = await A.buyInPieces({ c, curve: (await books(c)).s, amount: A.holdings(SOL_MINT)[0].total + SOL / 200n, relayer: relayer.address });
if (pieces.length < 2) throw new Error("that buy went out in one piece");
let landed = await sendAll("buy", pieces);
let took = secs(t0);
let evs = pieces.map((p, i) => A.bought(p, landed[i].logs, c.mint));
relayed += sum(landed.map((x) => x.payer));
b = await books(c);
log("buy in pieces:", pieces.map((p) => sol(p.spend + p.relayFee)).join(" + "), "SOL, proved and sent together in", took, "s | tokens", sum(evs.map((x) => x.tokens)),
  "| each above its minimum:", evs.every((x, i) => x.tokens >= pieces[i].minTokensOut), "| relayer's balance change", sum(landed.map((x) => x.payer)),
  "| books ok", b.ok, "| alice in them:", inThem(landed));
for (const x of landed) log("  ", x.sig);

// ---- the SOL one payment can't reach gets moved in, each move paying its own fee; then one payment can spend it all
t0 = Date.now();
const before = A.balance(SOL_MINT);
const strays = A.strays(await relayCost(client));
for (const set of strays) {
  const p = await A.moveIn(set, { relayer: relayer.address });
  r = await send([p.ix], [relayer]);
  hers.push(["move in", r]);
  relayed += r.payer;
  A.exited(p);
}
const moved = { one: A.holdings(SOL_MINT).length === 1, cost: before - A.balance(SOL_MINT) === (await relayCost(client)) * BigInt(strays.length) };
log("moved in:", strays.length, "in", secs(t0), "s | SOL now", sets(SOL_MINT), "| cost a relay fee each:", moved.cost, "| the last one's cu", r.cu, "| bytes", r.size, "| relayer's balance change", r.payer);
if (!strays.length || !moved.one || !moved.cost) throw new Error("the ring's SOL isn't in one set");

// ---- sell all: a sell per set of token notes, sent together. the first asks a minimum no price gives, as if the price
// moved past its limit: it fails on chain, the rest land, its notes stay unspent and a retry sells them
t0 = Date.now();
pieces = await A.sellInPieces({ c, curve: b.s, amount: A.balance(c.mint), relayer: relayer.address });
if (pieces.length < 2) throw new Error("that sell went out in one piece");
const failing = pieces[0];
failing.ix = sellIx(c, client.tree, failing.pay, { minSolOut: 10n ** 18n, relayer: relayer.address });
const results = await Promise.allSettled(pieces.map((p) => send([p.ix], [relayer])));
took = secs(t0);
const failure = results[0].reason;
if (!failure || results.slice(1).some((x) => x.status !== "fulfilled")) throw new Error(`pieces: ${results.map((x) => x.status).join(", ")}`);
const others = pieces.slice(1);
landed = results.slice(1).map((x) => x.value);
for (const x of landed) hers.push(["sell", x]);
evs = others.map((p, i) => A.sold(p, landed[i].logs));
relayed += sum(landed.map((x) => x.payer));
b = await books(c);
log("sell all in pieces, the first failing on purpose:", landed.length, "of", pieces.length, "landed together in", took, "s | each whole:",
  pieces.every(emptied), "| the first refused:",
  failure.logs?.some((l) => l.includes("Slippage")) ? "Slippage" : `NOT AS EXPECTED: ${failure.message}`, "| its notes still unspent:", failing.pay.spends.every((u) => !u.spent),
  "| it cost the relayer", -failure.payer, "lamports, alice nothing | SOL back", sol(sum(evs.map((x) => x.sol - x.relayFee))),
  "| each above its minimum:", evs.every((x, i) => x.sol - x.relayFee >= others[i].minSolOut), "| relayer's balance change", sum(landed.map((x) => x.payer)),
  "| books ok", b.ok, "| alice in them:", inThem(landed));
log("   failed", failure.sig);
for (const x of landed) log("  ", x.sig);

// ---- the retry: the failed piece's notes go again, w/ whatever else the same key holds by now
t0 = Date.now();
pieces = await A.sellInPieces({ c, curve: b.s, amount: sum(failing.pay.spends.map((u) => u.amount)), relayer: relayer.address });
landed = await sendAll("sell", pieces);
took = secs(t0);
evs = pieces.map((p, i) => A.sold(p, landed[i].logs));
relayed += sum(landed.map((x) => x.payer));
b = await books(c);
const withThem = (p) => failing.pay.spends.every((u) => p.pay.spends.includes(u));
log("retry:", pieces.length, "piece in", took, "s | spent the failed piece's notes:", pieces.length === 1 && withThem(pieces[0]), "| whole:", pieces.every(emptied),
  "| SOL back", sol(sum(evs.map((x) => x.sol - x.relayFee))), "| tokens left", A.balance(c.mint), "| relayer's balance change",
  sum(landed.map((x) => x.payer)), "| books ok", b.ok, "| alice in them:", inThem(landed));
if (!pieces.every(emptied) || A.balance(c.mint) !== 0n) throw new Error("a sell of everything left tokens");
for (const x of landed) log("  ", x.sig);

// ---- ready trades, as the terminal keeps them for its buttons: payments proved ahead of the click w/ an end time, the
// price set only when sent, each piece paying the relayer its proof fee on top of the network cost. two buys from the
// same notes: the first one sent spends them out from under the other
A.proofFee = PROOF_FEE;
const chainNow = async () => Number(await rpc.getBlockTime(await rpc.getSlot({ commitment: "confirmed" }).send()).send());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errOf = (r) => {
  const code = JSON.stringify(r.err ?? null, (_, v) => (typeof v === "bigint" ? Number(v) : v)).match(/"Custom":(\d+)/)?.[1];
  return code ? `custom error ${code}` : (r.logs.findLast((l) => /failed|Error/.test(l)) ?? JSON.stringify(r.err));
};
const [all] = A.holdings(SOL_MINT);
t0 = Date.now();
const ready = await Promise.all([all.total / 2n, all.total / 3n].map((amount) => A.buyProofs({ c, amount, relayer: relayer.address })));
let until = (await chainNow()) + 300;
const pays = await Promise.all(ready.map((r) => r[0].prove(until)));
took = secs(t0);
const sameSet = ready.every((r) => r.length === 1) && pays.every((p) => p.spends.length === all.list.length) && pays[0].rest.id === pays[1].rest.id;
await sleep(4_000);
t0 = Date.now();
const click = A.buyPiece(c, ready[0], 0, pays[0], { reserves: (await books(c)).s, relayer: relayer.address });
const bought = await send([click.ix], [relayer]);
hers.push(["buy", bought]);
const sentIn = secs(t0);
const ev1 = A.bought(click, bought.logs, c.mint);
relayed += bought.payer;
const net = await relayCost(client);
const twice = await simulate([A.buyPiece(c, ready[1], 0, pays[1], { reserves: (await books(c)).s, relayer: relayer.address }).ix], [relayer]);
b = await books(c);
log("ready buys of", ready.map((r) => sol(r[0].amount)).join(" and "), "SOL, proved in", took, "s | both from all", all.list.length, "of its notes:", sameSet,
  "| the first confirmed", sentIn, "s after its click: tokens", ev1.tokens, "| relay fee", ev1.relayFee, "= network cost + proof fee:", ev1.relayFee === net + PROOF_FEE,
  "| relayer's balance change", bought.payer, "| the other refused:", !!twice.err, `(${errOf(twice)})`, "| its notes spent:", !A.current(pays[1].spends),
  "| books ok", b.ok, "| alice in it:", inThem([bought]));
log("  ", bought.sig);
if (!sameSet || !twice.err) throw new Error("ready buys: not from the same notes, or the second not refused");

// ---- a ready buy past its end: the pool refuses it (custom error 7005), its note stays unspent
until = (await chainNow()) + 2;
const old = await A.buyProofs({ c, amount: SOL / 1000n, relayer: relayer.address });
const oldPay = await old[0].prove(until);
for (const end = Date.now() + 60_000; Date.now() < end && (await chainNow()) <= until + 1; ) await sleep(1_000);
const expired = await simulate([A.buyPiece(c, old, 0, oldPay, { reserves: (await books(c)).s, relayer: relayer.address }).ix], [relayer]);
const pastEnd = errOf(expired) === "custom error 7005";
log("a ready buy past its end: refused", pastEnd ? "ExpiredTransaction (7005)" : `NOT AS EXPECTED: ${errOf(expired)}`, "| its note unspent:", !!A.current(oldPay.spends));
if (!pastEnd) process.exitCode = 1;

// ---- a ready sell of half of what the ready buy got, proved ahead and sent a moment later
t0 = Date.now();
const sp = await A.sellProofs({ c, plan: await A.sellPlan(c.mint, ev1.tokens / 2n, b.s), relayer: relayer.address });
until = (await chainNow()) + 300;
const spPays = await Promise.all(sp.map((x) => x.prove(until)));
took = secs(t0);
await sleep(3_000);
b = await books(c);
pieces = sp.map((_, i) => A.sellPiece(c, sp, i, spPays[i], { reserves: b.s, relayer: relayer.address }));
landed = await sendAll("sell", pieces);
evs = pieces.map((x, i) => A.sold(x, landed[i].logs));
relayed += sum(landed.map((x) => x.payer));
b = await books(c);
log("ready sell:", pieces.length, "piece of", sum(pieces.map((x) => x.tokens)), "tokens, proved in", took, "s | cut:", pieces.every(cut), "| SOL back",
  sol(sum(evs.map((x) => x.sol - x.relayFee))), "| relay fees with the proof fee:", evs.every((x) => x.relayFee === net + PROOF_FEE),
  "| relayer's balance change", sum(landed.map((x) => x.payer)), "| books ok", b.ok, "| alice in it:", inThem(landed));
for (const x of landed) log("  ", x.sig);

// ---- recovery: a new device w/ only alice's wallet signs the same message and rebuilds her record from chain
t0 = Date.now();
const history = await curveHistory(rpc);
const fetched = secs(t0);
const R = await RingWallet.fromSignature(client, await aliceSignature());
t0 = Date.now();
const found = await R.scan(history);
const noteKey = (u) => [u.key, u.id, u.asset, u.amount, Buffer.from(u.blinding).toString("hex"), u.spent].join(":");
// what the older wallet spent itself, A never held
const theirs = O.utxos.filter((u) => u.spent && !A.known(u)).map((u) => ({ ...u, spent: true }));
const same = JSON.stringify([...A.utxos, ...theirs].map(noteKey).sort()) === JSON.stringify(R.utxos.map(noteKey).sort());
log("recovery: read", history.length, "curve transactions in", fetched, "s, matched in", secs(t0), "s | keys", found.keys, "| notes", found.notes,
  `(${found.unspent} unspent)`, "| unreadable pool calls", found.unread, "| same as alice's own record:", same, "| ring SOL", sol(R.balance(SOL_MINT)));
if (!same) throw new Error("the rebuilt record differs from alice's own");

// ---- a device open since before her first entry reads on as the history grows, and ends at the same record
const L = await RingWallet.fromSignature(client, await aliceSignature());
await L.scan(history.slice(0, opened.length));
for (let i = opened.length; i < history.length; i += 3) await L.read(history.slice(i, i + 3));
const onward = JSON.stringify(L.utxos.map(noteKey).sort()) === JSON.stringify(R.utxos.map(noteKey).sort()) && L.next === R.next;
log("a device open all along read on:", history.length - opened.length, "transactions in threes | same as the rebuilt record:", onward);
if (!onward) throw new Error("reading on gives another record than the rebuild");

// ---- out to a fresh wallet, all at once, spent from the rebuilt record; then back to the deployer
const total = R.balance(SOL_MINT);
t0 = Date.now();
pieces = await R.exitInPieces({ to: fresh.address, amount: total, relayer: relayer.address });
landed = await sendAll("exit", pieces);
took = secs(t0);
pieces.forEach((p) => R.exited(p));
relayed += sum(landed.map((x) => x.payer));
const got = await balance(fresh.address);
log("exit from the rebuilt record:", pieces.length, "payment of", sum(pieces.map((p) => BigInt(p.pay.spends.length))), "notes in", took, "s | fresh wallet got", sol(got), "=", sol(total), "less relay fees:",
  got === total - sum(pieces.map((p) => p.relayFee)), "| relayer's balance change", sum(landed.map((x) => x.payer)),
  "| exit vault left", await balance(await exitVault(fresh.address)), "| alice in them:", inThem(landed));
for (const x of landed) log("  ", x.sig);
await send([transfer(fresh, deployer.address, got)], [deployer, fresh]);

// ---- what the chain shows of the payments: how many notes each spends, size and compute, and that no label, note,
// nullifier, tx key or salt shows up in two of the program's txs
const everywhere = new Map();
const repeated = new Set();
const shows = new Map();
for (const tx of await curveHistory(rpc)) {
  const sig = tx.transaction.signatures[0];
  const on = new Set();
  for (const call of poolCalls(tx)) {
    const put = (kind, v) => on.add(`${kind}:${Buffer.from(v).toString("hex")}`);
    if (call.data[0] === RING_DEPOSIT) {
      const d = readRingDeposit(call.data, call.accounts);
      put("label", d.viewTag);
      put("note", d.ownerUtxoHash);
    } else if (call.data[0] === RING_TRANSACT) {
      const t = readRingTransfer(call.data);
      for (const n of t.nullifiers) put("nullifier", n);
      for (const o of t.outputs) {
        put("note", o.utxoHash);
        if (o.tag) put("label", o.tag);
      }
      put("key", t.txViewingPk);
      put("salt", t.salt);
      shows.set(sig, t.nullifiers.length);
    }
  }
  for (const v of on) {
    if (everywhere.has(v)) repeated.add(v);
    everywhere.set(v, sig);
  }
}
const kinds = [...new Set(hers.map(([what]) => what))].map((what) => {
  const xs = hers.filter(([w]) => w === what).map(([, x]) => x);
  return `${what}: ${[...new Set(xs.map((x) => shows.get(x.sig)))].join("/")} notes, ${Math.min(...xs.map((x) => Number(x.cu)))}-${Math.max(...xs.map((x) => Number(x.cu)))} cu, ${Math.max(...xs.map((x) => x.size))} bytes`;
});
for (const k of kinds) log("  ", k);
const all12 = hers.every(([, x]) => shows.get(x.sig) === SPENDS);
log("every payment shows", SPENDS, "notes:", all12, "| of", everywhere.size, "public values, in more than one transaction:", repeated.size);
if (!all12 || repeated.size) throw new Error("the payments show more than they should");

const end = await balance(deployer.address);
log("final curve:", JSON.stringify(Object.fromEntries(Object.entries((await books(c)).s).map(([kk, v]) => [kk, String(v)]))));
log("the relayed creation, trades and exits cost the relayer", -relayed, "lamports net, the failed piece", -failure.payer, "| devnet SOL spent:", sol(start - end), "| deployer has", sol(end),
  "| alice's ring now: SOL", R.balance(SOL_MINT), "tokens", R.balance(c.mint));

// ---- the coin ended for good (devnet build of the program): its curve's tokens burned, what its accounts hold goes to
// the deployer
const coinAccounts = [c.curve, c.solVault, c.tokenVault];
const held = sum(await Promise.all(coinAccounts.map(balance)));
const shut = await send([await closeCurveIx({ authority: deployer.address, mint: c.mint, to: deployer.address })], [deployer]);
const closed = closedEvent(shut.logs);
const left = (await Promise.all(coinAccounts.map((k) => rpc.getAccountInfo(k, { commitment: "confirmed" }).send()))).filter((x) => x.value).length;
log("closed the coin:", short(c.mint), "| its accounts paid", sol(closed?.sol ?? 0n), "SOL, all they held:", closed?.sol === held, "| tokens burned", closed?.tokens,
  "| accounts left", left, "| the deployer's balance change", shut.payer, "| deployer has", sol(await balance(deployer.address)));
if (closed?.sol !== held || left) throw new Error("the close left something behind");
process.exit(0);
