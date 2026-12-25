// The extra fee through the service (src/server/curve.ts) on the devnet test copy: a creator's coin at +2%, a floor
// coin at +1% and a creator's coin at +3% (both made with their first buy) traded by POST /api/curve/relay, each
// trade's fee and its split checked against the chain (Rings 0.8% of the trade, the rest to the creator or the floor),
// the board's fee, the refusals (a stakers coin, an off level, an opening under the new total), then the ring's SOL
// out and the coins closed.
//   the test site on 3101 first, then
//   node scripts/curve-extra-fee-e2e.mjs   [origin, default http://127.0.0.1:3101]   ~0.04 devnet SOL
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AccountRole,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  signBytes,
  signTransaction,
} from "@solana/kit";
import { SOL_MINT, createSprClient } from "@heliuslabs/spr";
import { SignedTeePolicy } from "@heliuslabs/spr/client";
import { compileUnsignedTransaction } from "@heliuslabs/spr/internal";
import "./curve-devnet-id.mjs";
import {
  CREATOR, CURVE, FEE_BPS, FLOOR, KEY_MESSAGE, RingWallet, SYSTEM, closeCurveIx, closedEvent, createAndBuyIx, createCost, createIx, curveAccounts, feeFor, readCurve,
  rewardsPart, ringFetch, tradingAt, u64,
} from "./curve-ring.mjs";
import { fund } from "./curve-fund.mjs";

const ORIGIN = process.argv[2] ?? "http://127.0.0.1:3101";
const CU = 400_000;
const ENTRY = 150_000_000n;
const BUY = 20_000_000n;
const FIRST = 10_000_000n;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sol = (l) => (Number(l) / 1e9).toFixed(9);
const short = (a) => `${String(a).slice(0, 4)}…${String(a).slice(-4)}`;
const sum = (xs) => xs.reduce((s, x) => s + x, 0n);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const must = (ok, what) => {
  if (!ok) throw new Error(`failed: ${what}`);
};
const check = (ok, what) => {
  if (!ok) {
    failed = true;
    log("NOT AS EXPECTED:", what);
  }
};
// on a failure the member's SOL goes back to the deployer
let sweep = async () => {};
for (const ev of ["uncaughtException", "unhandledRejection"]) {
  process.on(ev, async (e) => {
    console.error(e?.stack ?? e);
    if (e?.body) console.error(JSON.stringify(e.body).slice(0, 1500));
    await sweep().catch(() => {});
    process.exit(1);
  });
}

const api = async (path, body) => {
  const r = await fetch(`${ORIGIN}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const type = r.headers.get("content-type") ?? "";
  return { status: r.status, type, ...(type.includes("json") ? await r.json() : {}) };
};
const wire = (ix) => ({ data: Buffer.from(ix.data).toString("base64"), accounts: ix.accounts.map((a) => ({ address: a.address, role: a.role })) });
let lastSlot = 0;
const relay = (ix, extra = {}) => api("/api/curve/relay", { ix: wire(ix), ...extra });
const relayed = [];
/** Relayed, then waited for at "confirmed": devnet can answer "processed" from a fork that loses. */
async function sent(ix, extra) {
  const r = await relay(ix, extra);
  if (r.status !== 200) throw Object.assign(new Error(`relay refused: ${r.status} ${r.error} ${r.code ?? ""}`), { body: r });
  relayed.push(r.sig);
  for (let i = 0; i < 150; i++) {
    const st = (await rpc.getSignatureStatuses([r.sig]).send()).value[0];
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
      if (st.err) throw Object.assign(new Error(`${r.sig} failed once confirmed`), { body: r });
      let tx = null;
      for (let j = 0; !tx && j < 30; j++) {
        if (j) await pause(300);
        tx = await rpc.getTransaction(r.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
      }
      if (!tx) throw new Error(`no confirmed transaction for ${r.sig}`);
      lastSlot = Math.max(lastSlot, Number(st.slot));
      return { ...r, slot: Number(st.slot), logs: tx.meta.logMessages, tx };
    }
    await pause(400);
  }
  throw new Error(`not confirmed: ${r.sig}`);
}
const refused = async (label, r, want) => {
  const hit = r.status >= 400 && (r.error === want || r.code === want);
  log(`refused ${label}:`, hit ? want : `NOT AS EXPECTED: ${r.status} ${r.error} ${r.code ?? ""}`);
  check(hit, `${label} refused with ${want}`);
  return r;
};

const cfg = await api("/api/curve/config");
must(cfg.status === 200, `/api/curve/config: ${cfg.status} ${cfg.error}`);
must(cfg.curve === CURVE, `the service runs on ${cfg.curve}, this script on ${CURVE}`);
const relayer = cfg.relayer;
const client = await createSprClient({
  solanaRpcUrl: `${ORIGIN}/api/helius/rpc`,
  indexerUrl: `${ORIGIN}/api/helius/spr`,
  proverUrl: `${ORIGIN}/api/helius/spr`,
  proofDataSource: "prover",
  proverTee: SignedTeePolicy.forNetwork("devnet"),
  fetch: ringFetch(),
});
const rpc = client.solanaRpc;
const deployer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(new URL("../../onchain/.keys/devnet-deployer.json", import.meta.url), "utf8"))));
const balance = async (a) => BigInt((await rpc.getBalance(a, { commitment: "confirmed" }).send()).value);
const start = await balance(deployer.address);
log("service at", ORIGIN, "| program", short(CURVE), "| relayer", short(relayer), "| proof fee", cfg.proofFee, "| deployer has", sol(start), "SOL");

async function send(instructions, signers) {
  const lifetime = (await rpc.getLatestBlockhash().send()).value;
  const tx = compileUnsignedTransaction({ feePayer: signers[0].address, lifetime, instructions, setupInstructions: [], computeUnitLimit: CU });
  return submit(await signTransaction(signers.map((s) => s.keyPair), tx));
}
async function submit(signed) {
  const sig = getSignatureFromTransaction(signed);
  await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", skipPreflight: false }).send();
  for (let i = 0; i < 120; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
      if (st.err) throw new Error(`${sig} failed: ${JSON.stringify(st.err)}`);
      return { sig, slot: st.slot };
    }
    await pause(500);
  }
  throw new Error(`not confirmed: ${sig}`);
}
const transfer = (from, to, amount) => ({
  programAddress: SYSTEM,
  accounts: [{ address: from.address, role: AccountRole.WRITABLE_SIGNER }, { address: to, role: AccountRole.WRITABLE }],
  data: Buffer.concat([Buffer.from([2, 0, 0, 0]), u64(amount)]),
});
/** The curve account, confirmed, from the last relayed transaction's block on. */
async function curveNow(c) {
  for (let tries = 0; ; tries++) {
    try {
      const { value } = await rpc.getAccountInfo(c.curve, { encoding: "base64", commitment: "confirmed", ...(lastSlot ? { minContextSlot: BigInt(lastSlot) } : {}) }).send();
      return readCurve(Buffer.from(value.data[0], "base64"));
    } catch (e) {
      if (tries >= 60) throw e;
      await pause(250);
    }
  }
}
const clock = async () => Number(await rpc.getBlockTime(await rpc.getSlot({ commitment: "confirmed" }).send()).send());
async function rowWhen(mint, ok) {
  let row;
  for (let i = 0; i < 40; i++) {
    if (i) await pause(1_000);
    row = (await api("/api/curve/coins")).coins?.find((x) => x.mint === mint);
    if (row && ok(row)) return row;
  }
  return row;
}
const served = async () => {
  const records = [];
  for (let from = 0; ; ) {
    const page = await api(`/api/curve/history?from=${from}`);
    records.push(...page.records);
    if (page.next >= page.total) return records;
    from = page.next;
  }
};
/** A coin's details saved, its accounts, the seed of its mint. */
async function newCoin(name, symbol) {
  const seed = randomBytes(32);
  const mint = (await createKeyPairSignerFromPrivateKeyBytes(seed)).address;
  const meta = await api("/api/curve/meta", { mint, name, symbol, description: "An extra fee coin made through the relay on devnet." });
  must(meta.status === 200, `meta: ${meta.status} ${meta.error}`);
  return { mint, uri: meta.uri, c: await curveAccounts(mint), mintSeed: seed.toString("base64") };
}
/** A trade's fee at `bps` on its `base` (a buy's SOL in, a sale's gross), rounded up, and its split: the coin's part
 * rewardsPart, Rings' part its 0.8% of the trade but a lamport or two. */
function splitOk(ev, bps) {
  const base = ev.buy ? ev.sol : ev.sol + ev.fee;
  const over = ev.fee - ev.reward - (base * BigInt(FEE_BPS)) / 10_000n;
  return ev.fee === (base * BigInt(bps) + 9_999n) / 10_000n && ev.reward === rewardsPart(ev.fee, bps) && over >= 0n && over <= 2n;
}

// ---- carol's SOL into her ring, as the site puts it there.
const carol = await generateKeyPairSigner();
await send([transfer(deployer, carol.address, ENTRY + 20_000_000n)], [deployer]);
sweep = async () => {
  const left = await balance(carol.address);
  if (left > 5_000n) await send([transfer(carol, deployer.address, left - 5_000n)], [carol]);
};
const signature = await signBytes(carol.keyPair.privateKey, new TextEncoder().encode(KEY_MESSAGE));
const C = await RingWallet.fromSignature(client, signature);
C.proofFee = BigInt(cfg.proofFee);
await C.scan(await served());
await fund(C, { wallet: carol.address, amount: ENTRY, relayer, deposit: async (tx) => submit(await signTransaction([carol.keyPair], tx)), relay: sent });
const sweepPublic = sweep;
sweep = async () => {
  const out = await C.exitInPieces({ to: deployer.address, amount: C.balance(SOL_MINT), relayer }).catch(() => []);
  for (const p of out) await relay(p.ix).catch(() => {});
  await sweepPublic();
};
log("carol put", sol(ENTRY), "SOL in her ring | ring SOL", sol(C.balance(SOL_MINT)));
const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
const cost = (await createCost(client)) + rent0;

// ---- the refusals: the relay's own check first, then the program's, said its way.
const A = await newCoin("Extra Two", "XTWO");
let pay = await C.withdrawal({ asset: SOL_MINT, amount: cost, to: A.c.solVault, payer: relayer });
const fields = { name: "Extra Two", symbol: "XTWO", uri: A.uri };
const tail = (ix, bytes) => ({ ...ix, data: Buffer.concat([ix.data, Buffer.from(bytes)]) });
await refused("an extra fee on a stakers coin", await relay(tail(await createIx(A.c, relayer, pay, { ...fields, rewards: "holders" }), [100, 0]), { mintSeed: A.mintSeed }), "No payment in the instruction.");
await refused("an extra fee of 1.5%", await relay(tail(await createIx(A.c, relayer, pay, { ...fields, rewards: "floor" }), [150, 0]), { mintSeed: A.mintSeed }), "BadExtraFee");
await refused("an extra fee of 4%", await relay(tail(await createIx(A.c, relayer, pay, { ...fields, rewards: "floor" }), [0x90, 0x01]), { mintSeed: A.mintSeed }), "BadExtraFee");
await refused("an opening fee under the total with the extra", await relay(await createIx(A.c, relayer, pay, { ...fields, rewards: "floor", extraBps: 100, opening: { feeBps: 250, seconds: 60 } }), { mintSeed: A.mintSeed }), "BadOpening");

// ---- a creator's coin at +2%: 3.5% a trade, 2.7% of it the creator's.
const OWN_A = feeFor("creator", 200);
pay = await C.withdrawal({ asset: SOL_MINT, amount: cost, to: A.c.solVault, payer: relayer, trade: { side: "create", mint: A.mint, creator: true } });
await refused("a creator's coin with an extra fee of 4%", await relay(tail(await createIx(A.c, relayer, pay, { ...fields, rewards: "creator" }), [0x90, 0x01]), { mintSeed: A.mintSeed }), "BadExtraFee");
let r = await sent(await createIx(A.c, relayer, pay, { ...fields, rewards: "creator", extraBps: 200 }), { mintSeed: A.mintSeed });
C.settle(pay.spends, pay.rest);
await C.refreshAssets();
let s = await curveNow(A.c);
let row = await rowWhen(A.mint, (x) => x.feeBps === OWN_A);
log("creator's coin at +2% made:", short(A.mint), "| fee", s.fee_bps, "bps | kind", s.rewards?.kind, "| its key the payment's:", s.rewards?.key === pay.terms.key, "| the board:", row?.feeBps, row?.rewards);
must(s.fee_bps === OWN_A && OWN_A === 350 && s.rewards?.kind === CREATOR && s.rewards.key === pay.terms.key, "a creator's coin at 3.5% on chain");
check(row?.feeBps === OWN_A && row?.rewards === "creator", "the board knows its 3.5%");

/** Trades through the relay, each checked at `bps`, and the coin's books after them. */
async function trade(coin, label, bps, pieces, book) {
  const was = await curveNow(coin.c);
  const evs = [];
  for (const p of pieces) {
    r = await sent(p.ix);
    evs.push(book(p, r.logs));
  }
  const now = await curveNow(coin.c);
  const reward = sum(evs.map((ev) => ev.reward));
  const rings = sum(evs.map((ev) => ev.fee - ev.reward));
  log(`${label}: ${evs.length} piece(s) | SOL`, sol(sum(evs.map((ev) => ev.sol))), "| fee", sol(sum(evs.map((ev) => ev.fee))), "| to the coin's payee", sol(reward), "| to Rings", sol(rings));
  check(evs.every((ev) => splitOk(ev, bps)), `${label}: each piece paid ${bps / 100}%, 0.8% of it to Rings`);
  check(now.rewards.held - was.rewards.held === reward && now.fees_owed - was.fees_owed === rings, `${label}: the chain's books`);
}
const buy = async (coin, label, bps, amount) =>
  trade(coin, label, bps, await C.buyInPieces({ c: coin.c, curve: tradingAt(await curveNow(coin.c), (await clock()) - 2), amount, relayer }), (p, logs) => C.bought(p, logs, coin.mint));
const sell = async (coin, label, bps, amount) =>
  trade(coin, label, bps, await C.sellInPieces({ c: coin.c, curve: tradingAt(await curveNow(coin.c), await clock()), amount, relayer }), (p, logs) => C.sold(p, logs));
await buy(A, "a buy", OWN_A, BUY);
await sell(A, "a sale of half", OWN_A, C.balance(A.mint) / 2n);
await sell(A, "a sale of the rest", OWN_A, C.balance(A.mint));

// ---- a floor coin at +1%, made with its creator's first buy: 2.5% on that buy too, 1.7% of it to the floor.
const B = await newCoin("Extra One", "XONE");
const OWN_B = feeFor("floor", 100);
pay = await C.withdrawal({ asset: SOL_MINT, amount: cost + FIRST, to: B.c.solVault, payer: relayer, trade: { side: "create-buy", mint: B.mint, relayFee: FIRST } });
const withBuy = await createAndBuyIx(B.c, relayer, client.tree, pay, { name: "Extra One", symbol: "XONE", uri: B.uri, rewards: "floor", extraBps: 100 });
r = await sent(withBuy, { mintSeed: B.mintSeed });
const firstEv = C.bought({ pay, relayFee: 0n, spend: FIRST, to: C.payKey("out", pay.spends), refund: C.payKey("refund", pay.spends), minTokensOut: 0n, ix: withBuy }, r.logs, B.mint);
await C.refreshAssets();
s = await curveNow(B.c);
row = await rowWhen(B.mint, (x) => x.feeBps === OWN_B);
log("floor coin at +1% made with a first buy:", short(B.mint), "| fee", s.fee_bps, "bps | kind", s.rewards?.kind, "| the first buy's fee", sol(firstEv.fee), "of", sol(firstEv.sol),
  "| to the floor", sol(firstEv.reward), "| floor on chain", sol(s.rewards?.held ?? 0n), "| the board:", row?.feeBps, row?.rewards);
must(s.fee_bps === OWN_B && OWN_B === 250 && s.rewards?.kind === FLOOR, "a floor coin at 2.5% on chain");
check(splitOk(firstEv, OWN_B) && s.rewards.held === firstEv.reward && firstEv.sol === FIRST, "the first buy paid 2.5%, its 1.7% the floor");
check(row?.feeBps === OWN_B && row?.rewards === "floor", "the board knows its 2.5%");
await buy(B, "a buy", OWN_B, BUY);
await sell(B, "a sale of all of it", OWN_B, C.balance(B.mint));

// ---- a creator's coin at +3% made with its first buy: the 41 byte tail on create_and_buy, 4.5% on that buy, 3.7% the creator's.
const D = await newCoin("Extra Three", "XTRI");
const OWN_D = feeFor("creator", 300);
pay = await C.withdrawal({ asset: SOL_MINT, amount: cost + FIRST, to: D.c.solVault, payer: relayer, trade: { side: "create-buy", mint: D.mint, relayFee: FIRST, creator: true } });
const ownBuy = await createAndBuyIx(D.c, relayer, client.tree, pay, { name: "Extra Three", symbol: "XTRI", uri: D.uri, rewards: "creator", extraBps: 300 });
r = await sent(ownBuy, { mintSeed: D.mintSeed });
const ownEv = C.bought({ pay, relayFee: 0n, spend: FIRST, to: C.payKey("out", pay.spends), refund: C.payKey("refund", pay.spends), minTokensOut: 0n, ix: ownBuy }, r.logs, D.mint);
await C.refreshAssets();
s = await curveNow(D.c);
row = await rowWhen(D.mint, (x) => x.feeBps === OWN_D);
log("creator's coin at +3% made with a first buy:", short(D.mint), "| fee", s.fee_bps, "bps | kind", s.rewards?.kind, "| its key the payment's:", s.rewards?.key === pay.terms.key,
  "| the first buy's fee", sol(ownEv.fee), "of", sol(ownEv.sol), "| to the creator", sol(ownEv.reward), "| held on chain", sol(s.rewards?.held ?? 0n), "| the board:", row?.feeBps, row?.rewards);
must(s.fee_bps === OWN_D && OWN_D === 450 && s.rewards?.kind === CREATOR && s.rewards.key === pay.terms.key, "a creator's coin at 4.5% on chain");
check(splitOk(ownEv, OWN_D) && s.rewards.held === ownEv.reward && ownEv.sol === FIRST, "the first buy paid 4.5%, its 3.7% the creator's");
check(row?.feeBps === OWN_D && row?.rewards === "creator", "the board knows its 4.5%");
await sell(D, "a sale of all of it", OWN_D, C.balance(D.mint));

// ---- her SOL out, the relayer's books, the coins closed.
const out = await C.exitInPieces({ to: carol.address, amount: C.balance(SOL_MINT), relayer });
for (const x of out) {
  await sent(x.ix);
  C.exited(x);
}
let net = 0n;
for (const sig of relayed) {
  const t = await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
  net += BigInt(t.meta.postBalances[0]) - BigInt(t.meta.preBalances[0]);
}
await sweepPublic();
for (const coin of [A, B, D]) {
  const shut = await send([await closeCurveIx({ authority: deployer.address, mint: coin.mint, to: deployer.address })], [deployer]);
  const closed = closedEvent((await rpc.getTransaction(shut.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send())?.meta?.logMessages ?? []);
  let onBoard = true;
  for (let i = 0; i < 30 && onBoard; i++) {
    if (i) await pause(1_000);
    onBoard = (await api("/api/curve/coins")).coins.some((x) => x.mint === coin.mint);
  }
  log("closed", short(coin.mint), "| its accounts paid", sol(closed?.sol ?? 0n), "SOL | on the board:", onBoard);
  check(!!closed && !onBoard, `${short(coin.mint)} closed and off the board`);
}
const end = await balance(deployer.address);
log("relayed", relayed.length, "transactions; the relayer's balance change across them:", net, "| devnet SOL spent:", sol(start - end), "| deployer has", sol(end));
check(net >= 0n, "the relayer never paid for anyone");
log(failed ? "SOME CHECKS FAILED" : "ALL PASSED");
process.exit(failed ? 1 : 0);
