// rewards e2e against the service (src/server/curve.ts) on devnet, driven the way a member's browser does it. two coins
// made through POST /api/curve/relay, one paying its holders and one its creator. stakes go in w/ their payout records,
// each opened on member SOL that an exit sends to its address first (the relayer comes out even on both). then a refill
// the stake pays for itself, unstakes signed by their keys, a creator claim, the relay's refusals, and the board, the
// history page and the stakes list read back. last it waits for the hourly payout the service's own bot sends (at 3 and
// 20 min past each hour) and a second device has to find it from the history alone. the coins get closed at the end and
// the member's SOL goes back to the devnet deployer that funded it.
//   with the devnet site up on 3101 (RINGS_CURVE=1 in .env.devnet.local):
//   node scripts/curve-rewards-e2e.mjs   [origin, default http://127.0.0.1:3101]   up to ~80 min, ~0.05 devnet SOL
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  generateKeyPairSigner,
  signBytes,
  signTransaction,
} from "@solana/kit";
import { SOL_MINT } from "@heliuslabs/spr";
import "./curve-devnet-id.mjs";
import {
  CREATOR, HOLDERS, KEY_MESSAGE, PAYOUT_RECORDS, REFILL_SOL, REWARDS_BPS, RingWallet, claimCreatorIx, claimEvent, closeCurveIx, closedEvent, createCost,
  createIx, createdEvent, curveAccounts, feeFor, payoutChain, readStake, refillIx, refilledEvent,
  relayCost, rewardsEvent, rewardsPart, stakeAddress, stakeEvent, stakeRent, tradingAt, unstakeEvent,
} from "./curve-ring.mjs";
import { fund } from "./curve-fund.mjs";
import { historyOf, keyRelayer, onCrash, relayKit, serviceApi, serviceClient, serviceConfig, settled, transfer } from "./curve-e2e.mjs";

const ORIGIN = process.argv[2] ?? "http://127.0.0.1:3101";
const KEY_SEND = 10_000n;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sol = (l) => (Number(l) / 1e9).toFixed(9);
const short = (a) => `${String(a).slice(0, 4)}…${String(a).slice(-4)}`;
const b64 = (b) => Buffer.from(b).toString("base64");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (what) => {
  console.error("FAILED:", what);
  process.exitCode = 1;
};
// on a crash: the member's ring SOL and public SOL go back to the deployer
let sweep = async () => {};
onCrash(() => sweep());

const api = serviceApi(ORIGIN);
const refused = async (label, r, want) => {
  const hit = r.status >= 400 && (r.error === want || r.code === want);
  log(`refused ${label}: ${hit ? want : `NOT AS EXPECTED: ${r.status} ${r.error} ${r.code ?? ""}`}`);
  if (!hit) process.exitCode = 1;
};

const cfg = await serviceConfig(api);
const relayer = cfg.relayer;
const client = await serviceClient(ORIGIN);
const rpc = client.solanaRpc;
const { relay, send, submit, curveOf } = relayKit(rpc, api);
// ix signed by its key (seed), sent by the relayer
const keyRelay = keyRelayer(rpc, relay, relayer);
// relay or throw, the reply rides along as e.body. seed: the key that signs it too
async function must(ix, extra, seed) {
  const r = await (seed ? keyRelay(ix, seed, extra) : relay(ix, extra));
  if (r.status !== 200) throw Object.assign(new Error(`relay refused: ${r.status} ${r.error} ${r.code ?? ""}`), { body: r });
  return r;
}
const deployer = await createKeyPairSignerFromBytes(
  Uint8Array.from(JSON.parse(readFileSync(new URL("../../onchain/.keys/devnet-deployer.json", import.meta.url), "utf8"))),
);
const balance = async (a) => BigInt((await rpc.getBalance(a, { commitment: "confirmed" }).send()).value);
const start = await balance(deployer.address);
log("service at", ORIGIN, "| relayer", short(relayer), "| deployer has", sol(start), "SOL");

const stakeOf = async (mint, key) => {
  const v = (await rpc.getAccountInfo(await stakeAddress(mint, key), { encoding: "base64", commitment: "confirmed" }).send()).value;
  return v ? readStake(Buffer.from(v.data[0], "base64")) : null;
};
const clock = async () => Number(await rpc.getBlockTime(await rpc.getSlot({ commitment: "confirmed" }).send()).send());
// the relayer's lamport change in tx `sig`
async function relayerNet(sig) {
  const tx = await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
  const i = tx.transaction.message.accountKeys.indexOf(relayer);
  return BigInt(tx.meta.postBalances[i]) - BigInt(tx.meta.preBalances[i]);
}
const served = historyOf(api);
// the stakes list, read again untill `at` shows `want` (the service reads it from chain at most once a minute otherwise)
const left = async (at, want) => {
  for (let i = 0; ; i++) {
    const got = (await api("/api/curve/stakes")).left ?? {};
    if (got[at] === want || i >= 10) return got;
    await sleep(2_000);
  }
};

// ---- carol: a public wallet that enters once, her ring keys from one signature of KEY_MESSAGE
const carol = await generateKeyPairSigner();
await send([transfer(deployer, carol.address, 520_000_000n)], [deployer]);
const signature = await signBytes(carol.keyPair.privateKey, new TextEncoder().encode(KEY_MESSAGE));
const C = await RingWallet.fromSignature(client, signature);
C.proofFee = BigInt(cfg.proofFee);
await C.scan(await served());
await fund(C, { wallet: carol.address, amount: 500_000_000n, relayer, deposit: async (tx) => submit(await signTransaction([carol.keyPair], tx)), relay: must });
sweep = async () => {
  const out = await settled(() => C.exitInPieces({ to: deployer.address, amount: C.balance(SOL_MINT), relayer })).catch(() => []);
  for (const p of out) await relay(p.ix).catch(() => {});
  const leftOver = await balance(carol.address);
  if (leftOver > 5_000n) await send([transfer(carol, deployer.address, leftOver - 5_000n)], [carol]);
};
log("carol entered 0.5 SOL | ring SOL", sol(C.balance(SOL_MINT)));

// ---- two coins: rewards to the holders on one, to the creator (a key in carol's ring) on the other
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
async function makeCoin(name, symbol, rewards) {
  const seed = randomBytes(32);
  const mint = (await createKeyPairSignerFromPrivateKeyBytes(seed)).address;
  const meta = await api("/api/curve/meta", { mint, name, symbol, description: `Rewards for its ${rewards} on devnet.`, image: { type: "png", data: png.toString("base64") } });
  if (meta.status !== 200) throw new Error(`meta: ${meta.status} ${meta.error}`);
  const c = await curveAccounts(mint);
  const cost = (await createCost(client)) + rent0;
  const trade = rewards === "creator" ? { side: "create", mint, creator: true } : undefined;
  const pay = await settled(() => C.withdrawal({ asset: SOL_MINT, amount: cost, to: c.solVault, payer: relayer, trade }));
  const r = await must(await createIx(c, relayer, pay, { name, symbol, uri: meta.uri, opening: null, rewards }), { mintSeed: seed.toString("base64") });
  C.settle(pay.spends, pay.rest);
  await C.refreshAssets();
  if (rewards === "creator") C.creators.set(mint, { mint, key: pay.terms.key, id: C.payKey("creator", pay.spends), claims: new Map() });
  return { mint, c, r, key: pay.terms?.key };
}
const H = await makeCoin("Holder Test", "HLD", "holders");
const K = await makeCoin("Creator Test", "CRT", "creator");
for (const [x, kind, want] of [[H, HOLDERS, "holders"], [K, CREATOR, "creator"]]) {
  const made = createdEvent(x.r.logs), set = rewardsEvent(x.r.logs), r = await curveOf(x.c);
  const ok = made?.feeBps === feeFor(want) && set?.kind === kind && r.fee_bps === feeFor(want) && r.rewards?.kind === kind && (kind === HOLDERS || set.key === x.key);
  log(`${want}' coin made:`, short(x.mint), "| fee", made?.feeBps, "bps | RewardsSet", set?.kind, kind === CREATOR ? `key ${short(set?.key)} = carol's creator key: ${set?.key === x.key}` : "", "| as it should be:", ok);
  if (!ok) fail(`the ${want}' coin isn't made as it should be`);
}
const board = await api("/api/curve/coins");
const rowH = board.coins?.find((x) => x.mint === H.mint), rowK = board.coins?.find((x) => x.mint === K.mint);
log("the board tells their fees and rewards:", rowH?.feeBps, rowH?.rewards, "|", rowK?.feeBps, rowK?.rewards);
if (rowH?.feeBps !== 150 || rowH?.rewards !== "holders" || rowK?.feeBps !== 150 || rowK?.rewards !== "creator") fail("the board's rows");

// ---- trades: each pays the coin's 1.5%, 0.7% of the trade goes into the rewards
async function buy(x, amount) {
  const pieces = await settled(async () => C.buyInPieces({ c: x.c, curve: tradingAt(await curveOf(x.c), (await clock()) - 2), amount, relayer }));
  return Promise.all(pieces.map(async (p) => C.bought(p, (await must(p.ix)).logs, x.mint)));
}
async function sell(x, amount) {
  const pieces = await settled(async () => C.sellInPieces({ c: x.c, curve: tradingAt(await curveOf(x.c), (await clock()) - 2), amount, relayer }));
  const evs = [];
  for (const p of pieces) evs.push(C.sold(p, (await must(p.ix)).logs));
  return evs;
}
const evs = [...(await buy(H, 300_000_000n)), ...(await buy(K, 60_000_000n))];
evs.push(...(await sell(H, C.balance(H.mint) / 2n)));
const rightFee = (ev) => ev.reward === rewardsPart(ev.fee, 150) && ev.fee === (((ev.buy ? ev.sol : ev.sol + ev.fee) * 150n + 9_999n) / 10_000n);
log("trades:", evs.map((ev) => `${ev.buy ? "buy" : "sale"} ${sol(ev.sol)} fee ${sol(ev.fee)} reward ${sol(ev.reward)} right: ${rightFee(ev)}`).join(" | "));
if (!evs.every(rightFee)) fail("a trade's fee or reward");
const potH = (await curveOf(H.c)).rewards, heldK = (await curveOf(K.c)).rewards;
log("holders' pot", sol(potH.pot), "held", sol(potH.held), "| creator's held", sol(heldK.held));

// ---- refusals before the stakes
// records that don't lead to the head the stake's payment signed
const wrong = await settled(async () => C.stakePiece({ c: H.c, plan: await C.stakePlan({ c: H.c, amount: 1_000_000_000n }), relayer }));
await refused("a stake whose records don't match its head", await keyRelay(wrong.ix, wrong.seed, { records: wrong.pay.terms.records.slice(1).map(b64) }), "This stake's payout records don't match.");
await refused("a stake without its records", await keyRelay(wrong.ix, wrong.seed), "This stake's payout records don't match.");
// only its own key opens a stake
await refused("a stake its key didn't sign", await relay(wrong.ix, { records: wrong.pay.terms.records.map(b64) }), "Bad signature.");
await refused("a stake another key signed", await keyRelay(wrong.ix, C.signKey("not-this-stake").seed, { records: wrong.pay.terms.records.map(b64) }), "The key's signature doesn't match.");
// a stake on the creator coin
const onK = await settled(async () => C.stakePiece({ c: K.c, plan: await C.stakePlan({ c: K.c, amount: C.balance(K.mint) / 2n }), relayer }));
await refused("a stake on a coin whose rewards go to its creator", await keyRelay(onK.ix, onK.seed, { records: onK.pay.terms.records.map(b64) }), "NotForHolders");

// ---- stake A: half the tokens w/ only 3 payout records, so it gets refilled below. stake B: all the rest, ended right
// away. each opens on carol's SOL that an exit sends to its address first: its rent + what it keeps for refills (back
// when it ends), and the stake's network cost.
const holds = (await stakeRent(client)) + REFILL_SOL;
const allRecords = C.payoutRecords.bind(C);
// a stake of about `amount` of the holders coin w/ `records` payout records, its SOL sent first.
// unfunded: it's also sent once before that, to get refused
async function stake(amount, records, unfunded) {
  const plan = await settled(() => C.stakePlan({ c: H.c, amount }));
  C.payoutRecords = (key, from, count) => allRecords(key, from, Math.min(count, records));
  const p = await settled(() => C.stakePiece({ c: H.c, plan, relayer })).finally(() => (C.payoutRecords = allRecords));
  if (unfunded) await refused("a stake whose SOL isn't at its address yet", await keyRelay(p.ix, p.seed, { records: p.pay.terms.records.map(b64) }), "Unfunded");
  const pieces = await settled(async () => C.exitInPieces({ to: plan.address, amount: plan.short + (await relayCost(client)), relayer }));
  if (pieces.length !== 1) throw new Error(`a stake's SOL in ${pieces.length} exits`);
  const ex = await must(pieces[0].ix);
  C.exited(pieces[0]);
  const again = await C.stakePlan({ c: H.c, amount });
  const r = await must(p.ix, { records: p.pay.terms.records.map(b64) }, p.seed);
  C.staked(p, r, H.mint);
  return { p, r, plan, again, nets: [await relayerNet(ex.sig), await relayerNet(r.sig)] };
}
const A = await stake(C.balance(H.mint) / 2n, 3, true);
const restOfH = C.balance(H.mint);
const B = await stake(restOfH, PAYOUT_RECORDS, false);
const [pA, pB] = [A.p, B.p];
const [evA, evB] = [stakeEvent(A.r.logs), stakeEvent(B.r.logs)];
let r;
const [stA, stB] = [await stakeOf(H.mint, pA.key), await stakeOf(H.mint, pB.key)];
const headA = Buffer.from(payoutChain(pA.pay.terms.records)[0]).equals(Buffer.from(stA.head));
const [atA, atB] = [await stakeAddress(H.mint, pA.key), await stakeAddress(H.mint, pB.key)];
const [heldA, heldB] = [await balance(atA), await balance(atB)];
const nets = [...A.nets, ...B.nets];
log("stake A:", short(pA.key), "tokens", evA?.tokens, "= its piece:", evA?.tokens === pA.tokens, "| head", headA, "| owes the relayer", sol(stA.fee_due),
  "| its SOL sent", sol(A.plan.short), "| asked again, the same key with nothing short:", A.again.key === pA.key && A.again.short === 0n,
  "| stake B:", short(pB.key), evB?.tokens, "| staked in all", evB?.staked, "| B has its 336 records:", pB.pay.terms.records.length === PAYOUT_RECORDS);
log("their addresses hold", sol(heldA), "and", sol(heldB), "= a stake's rent and what its refills take:", heldA === holds && heldB === holds,
  "| the relayer's lamports in each exit and stake:", nets.join(", "), "| never less:", nets.every((n) => n >= 0n));
log("stake A cut:", pA.pay.rest.amount > 0n && String(pA.tokens).replace(/0+$/, "").length <= 3, "| B takes all that was left:", pB.tokens === restOfH && pB.pay.rest.amount === 0n, "| the coin left in the ring", C.balance(H.mint));
if (pA.pay.rest.amount === 0n || pB.tokens !== restOfH || C.balance(H.mint) !== 0n) fail("a stake of everything, or the cut of one of half");
if (!evA || !evB || evA.tokens !== pA.tokens || !headA || stA.fee_due !== 0n || stB.tokens !== pB.tokens) fail("the stakes");
if (A.again.key !== pA.key || A.again.short !== 0n || heldA !== holds || heldB !== holds) fail("the stakes' SOL");
if (!nets.every((n) => n >= 0n)) fail("the relayer put up SOL for a stake");
let list = await left(atB, PAYOUT_RECORDS);
log("the stakes list: A", list[atA], "records left, B", list[atB]);
if (list[atA] !== 3 || list[atB] !== PAYOUT_RECORDS) fail("the stakes list");

// ---- what the keys sign: refusals, a refill, an unstake, a claim
const sA = C.stakes.get(pA.key), sB = C.stakes.get(pB.key);
const fullB = await C.payoutRecords(pB.key, 0, PAYOUT_RECORDS);
await refused("a refill of records not running low", await keyRelay(await refillIx(H.mint, pB.key, { relayer, head: payoutChain(fullB)[0], relayFee: KEY_SEND }), C.seedOf(sB), { records: fullB.map(b64), from: 0 }),
  "This stake's payout records aren't running low yet.");
const fullA = await C.payoutRecords(pA.key, 0, PAYOUT_RECORDS);
const refillA = await refillIx(H.mint, pA.key, { relayer, head: payoutChain(fullA)[0], relayFee: KEY_SEND });
await refused("a refill signed by another key", await keyRelay(refillA, C.seedOf(sB), { records: fullA.map(b64), from: 0 }), "The key's signature doesn't match.");
await refused("a refill whose fee is short", await keyRelay(await refillIx(H.mint, pA.key, { relayer, head: payoutChain(fullA)[0], relayFee: 5_000n }), C.seedOf(sA), { records: fullA.map(b64), from: 0 }),
  "The relay fee doesn't cover the network fees.");
await refused("a refill that starts at another payout", await keyRelay(refillA, C.seedOf(sA), { records: fullA.map(b64), from: 1 }), "Moved");
const fewA = fullA.slice(0, 95);
await refused("a refill of too few records", await keyRelay(await refillIx(H.mint, pA.key, { relayer, head: payoutChain(fewA)[0], relayFee: KEY_SEND }), C.seedOf(sA), { records: fewA.map(b64), from: 0 }),
  "Too few payout records.");
r = await keyRelay(refillA, C.seedOf(sA), { records: fullA.map(b64), from: 0 });
if (r.status !== 200) throw Object.assign(new Error(`refill: ${r.status} ${r.error}`), { body: r });
const refilled = refilledEvent(r.logs);
const stA2 = await stakeOf(H.mint, pA.key);
const relayerPaid = BigInt((await rpc.getTransaction(r.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send()).meta.fee);
const [heldA2, netRefill] = [await balance(atA), await relayerNet(r.sig)];
log("refill of A:", !!refilled, "| new head", Buffer.from(stA2.head).equals(Buffer.from(payoutChain(fullA)[0])), "| owes the relayer", sol(stA2.fee_due), "| its network fee", sol(relayerPaid), "= two signatures:", relayerPaid === KEY_SEND,
  "| paid by the stake, which holds", sol(heldA2), ":", heldA2 === heldA - KEY_SEND, "| the relayer's lamports", netRefill);
if (!refilled || stA2.fee_due !== 0n || relayerPaid !== KEY_SEND || heldA2 !== heldA - KEY_SEND || netRefill !== 0n) fail("the refill");
list = await left(atA, PAYOUT_RECORDS);
log("the stakes list after it: A", list[atA]);
if (list[atA] !== PAYOUT_RECORDS) fail("the stakes list after the refill");

// stake B ends right away: its tokens come back, and its SOL less the relayer's fee
await refused("an unstake whose fee is short", await keyRelay(await C.unstakeIx(H.c, sB, { relayer, dueTo: relayer, relayFee: 5_000n }), C.seedOf(sB)),
  "The relay fee doesn't cover the network fees.");
const unB = await C.unstakeIx(H.c, sB, { relayer, dueTo: relayer, relayFee: KEY_SEND });
r = await keyRelay(unB, C.seedOf(sB));
if (r.status !== 200) throw Object.assign(new Error(`unstake B: ${r.status} ${r.error}`), { body: r });
const evUnB = unstakeEvent(r.logs);
C.unstaked(sB, evUnB, r.sig);
const netUnB = await relayerNet(r.sig);
const goneB = !(await stakeOf(H.mint, pB.key)) && (await balance(atB)) === 0n;
log("stake B ended:", evUnB?.tokens === pB.tokens, "| SOL back", sol(evUnB?.amount ?? 0n), "= its", sol(heldB), "and what it earned, less", sol(KEY_SEND), ":",
  (evUnB?.amount ?? 0n) >= heldB - KEY_SEND, "| to the relayers", sol(evUnB?.fee ?? 0n), "| the relayer's lamports", netUnB, "| its account closed:", goneB);
if (evUnB?.tokens !== pB.tokens || evUnB.fee !== KEY_SEND || evUnB.amount < heldB - KEY_SEND || netUnB < 0n || !goneB) fail("unstake B");

// the creator's claim, and one its key didn't sign
const cr = C.creators.get(K.mint);
const index = (await curveOf(K.c)).rewards.claims;
const claim = C.claimIx(K.c, cr, { relayer, relayFee: KEY_SEND, index });
await refused("a claim signed by another key", await keyRelay(claim, C.seedOf(sA)), "The key's signature doesn't match.");
const notCreator = claimCreatorIx(K.c, { key: pA.key, tree: client.tree, relayer, to: C.recipientBytes("claim:nobody:0"), relayFee: KEY_SEND });
await refused("a claim by a key that isn't the creator's", await keyRelay(notCreator, C.seedOf(sA)), "NotCreator");
const before = (await curveOf(K.c)).rewards.held;
r = await keyRelay(claim, C.seedOf(cr));
if (r.status !== 200) throw Object.assign(new Error(`claim: ${r.status} ${r.error}`), { body: r });
const evClaim = claimEvent(r.logs);
C.claimed(cr, evClaim, r.sig, index);
log("the creator claimed", sol(evClaim?.amount ?? 0n), "SOL into her ring =", sol(before), "held less the relayer's", sol(KEY_SEND), ":", evClaim?.amount === before - KEY_SEND);
if (evClaim?.amount !== before - KEY_SEND) fail("the claim");

// ---- the history page, and a second device that reads only that: the stakes, B's end, the claim
let page = await served();
const kinds = ["rewards", "stake", "refilled", "unstake", "claim"].map((k) => `${k} ${page.filter((x) => x[k]).length}`);
log("the history page carries:", kinds.join(", "));
const D = await RingWallet.fromSignature(client, signature);
D.proofFee = C.proofFee;
await D.scan(page);
const dA = D.stakes.get(pA.key), dB = D.stakes.get(pB.key), dK = D.creators.get(K.mint);
const same = D.balance(SOL_MINT) === C.balance(SOL_MINT) && D.balance(H.mint) === C.balance(H.mint) && D.balance(K.mint) === C.balance(K.mint);
log("a second device finds stake A:", !!dA && !dA.ended, "| B ended:", !!dB?.ended, "| the creator's key:", dK?.key === cr.key, "and its claim:", dK?.claims.has(index),
  "| the same balances:", same, sol(D.balance(SOL_MINT)), sol(C.balance(SOL_MINT)));
if (!dA || dA.ended || !dB?.ended || dK?.key !== cr.key || !same) fail("the second device's scan");

// ---- the hourly payout from the service's bot. A earns from the next full hour on
log("waiting for stake A's first payout (the bot pays at 3 and 20 minutes past each hour)…");
let paid;
for (const until = Date.now() + 80 * 60_000; Date.now() < until; await sleep(30_000)) {
  paid = await stakeOf(H.mint, pA.key);
  if (paid?.payouts >= 1) break;
}
if (!(paid?.payouts >= 1)) throw new Error("no payout in 80 minutes");
let pay0;
for (let i = 0; i < 15 && !pay0; i++) {
  if (i) await sleep(2_000);
  page = await served();
  pay0 = page.flatMap((x) => (x.payouts ?? []).map((p) => ({ ...p, sig: x.sig }))).find((p) => p.key === pA.key && p.index === 0);
}
log("payout 0 of stake A:", pay0 ? `${sol(BigInt(pay0.amount))} SOL, fee ${sol(BigInt(pay0.fee))} (5,000 + what it owed: ${sol(stA2.fee_due)})` : "NOT IN THE HISTORY",
  "| fee right:", BigInt(pay0?.fee ?? 0) === 5_000n + stA2.fee_due, "| stake paid", sol(paid.paid));
const heldA3 = await balance(atA);
log("the stake has what its refill took back:", heldA3 === holds, sol(heldA3));
if (!pay0 || BigInt(pay0.fee) !== 5_000n + stA2.fee_due || paid.paid !== BigInt(pay0.amount) || heldA3 !== holds) fail("the payout");
const E = await RingWallet.fromSignature(client, signature);
E.proofFee = C.proofFee;
await E.scan(page);
log("a fresh scan finds the payout in her ring:", E.stakes.get(pA.key)?.payouts.has(0), "| ring SOL", sol(E.balance(SOL_MINT)), "= before +", sol(BigInt(pay0.amount)), ":",
  E.balance(SOL_MINT) === C.balance(SOL_MINT) + BigInt(pay0.amount));
if (!E.stakes.get(pA.key)?.payouts.has(0) || E.balance(SOL_MINT) !== C.balance(SOL_MINT) + BigInt(pay0.amount)) fail("the payout in the ring");

// ---- stake A ends w/ what it earned since, then everything is sold and taken out and the coins closed
const sA2 = E.stakes.get(pA.key);
const stNow = await stakeOf(H.mint, pA.key), heldNow = await balance(atA);
r = await keyRelay(await E.unstakeIx(H.c, sA2, { relayer, dueTo: relayer, relayFee: KEY_SEND }), E.seedOf(sA2));
if (r.status !== 200) throw Object.assign(new Error(`unstake A: ${r.status} ${r.error}`), { body: r });
const evUnA = unstakeEvent(r.logs);
E.unstaked(sA2, evUnA, r.sig);
const netUnA = await relayerNet(r.sig);
log("stake A ended:", evUnA?.tokens === pA.tokens, "| SOL back", sol(evUnA?.amount ?? 0n), "from its", sol(heldNow), "and what it earned | to the relayers", sol(evUnA?.fee ?? 0n),
  "= what it owed and the fee:", evUnA?.fee === stNow.fee_due + KEY_SEND, "| the relayer's lamports", netUnA);
if (evUnA?.tokens !== pA.tokens || evUnA?.fee !== stNow.fee_due + KEY_SEND || (evUnA?.amount ?? 0n) < heldNow - evUnA.fee || netUnA < 0n) fail("unstake A");
await E.refreshAssets();
for (const x of [H, K]) {
  const tokens = E.balance(x.mint);
  if (tokens <= 0n) continue;
  const pieces = await settled(async () => E.sellInPieces({ c: x.c, curve: tradingAt(await curveOf(x.c), (await clock()) - 2), amount: tokens, relayer }));
  for (const p of pieces) E.sold(p, (await must(p.ix)).logs);
}
sweep = async () => {
  const out = await settled(() => E.exitInPieces({ to: deployer.address, amount: E.balance(SOL_MINT), relayer })).catch(() => []);
  for (const p of out) await relay(p.ix).catch(() => {});
  const leftOver = await balance(carol.address);
  if (leftOver > 5_000n) await send([transfer(carol, deployer.address, leftOver - 5_000n)], [carol]);
};
await sweep();
for (const x of [H, K]) {
  const shut = await send([await closeCurveIx({ authority: deployer.address, mint: x.mint, to: deployer.address })], [deployer]);
  const closed = closedEvent((await rpc.getTransaction(shut.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send())?.meta?.logMessages ?? []);
  log("closed", short(x.mint), "| its accounts paid", sol(closed?.sol ?? 0n), "SOL");
}
const end = await balance(deployer.address);
log("done | devnet SOL spent:", sol(start - end), "| deployer has", sol(end), "| rewards' share of a trade", REWARDS_BPS, "bps");
process.exit(process.exitCode ?? 0);
