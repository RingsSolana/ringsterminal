// the curve through the service (src/server/curve.ts) on devnet, the way a member's browser uses it: ring keys from a
// wallet signature, the SDK through the app's Helius proxy, every creation, trade and exit sent by POST /api/curve/relay.
// covers a coin's opening fee paid as it falls by buys and sales (all of it but Rings' 0.8% to the coin's fee mode; a
// coin w/o one is refused an opening), a coin made w/ its creator's first buy at its own fee, one bonded while its
// opening fee is on (that buy pays it, its pool its own fee), notes of older keys moved in, the relay's refusals, the
// board and trade feed read back, and the record rebuilt from /api/curve/history. the devnet deployer funds the member
// (~1.1 SOL, comes back); the relayer is whichever one the config names.
//   with the devnet site up on 3101 (RINGS_CURVE=1 in .env.devnet.local):
//   node scripts/curve-service-e2e.mjs   [origin, default http://127.0.0.1:3101]   ~0.03 devnet SOL
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AccountRole,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  signBytes,
  signTransaction,
} from "@solana/kit";
import { SOL_MINT, ShieldedKeypair, buildDepositTransaction } from "@heliuslabs/spr";
import { compileUnsignedTransaction } from "@heliuslabs/spr/internal";
import "./curve-devnet-id.mjs";
import {
  FEE_BPS, KEY_MESSAGE, OWNER, RING_DEPOSIT, RING_TRANSACT, RingWallet, SPENDS, bondedEvent, buyIx, closeCurveIx, closedEvent, createAndBuyIx, createCost, createIx, createdEvent, curveAccounts, disc, exitIx,
  exitVault, feeFor, mainPoolSol, openingFee, readRingDeposit, readRingTransfer, relayCost, rewardsPart, sellIx, tradeEvent, tradingAt, u64, vec,
} from "./curve-ring.mjs";
import { fund } from "./curve-fund.mjs";
import { olderWallet } from "./curve-older-notes.mjs";
import { historyOf, onCrash, relayKit, serviceApi, serviceClient, serviceConfig, settled, transfer } from "./curve-e2e.mjs";

const ORIGIN = process.argv[2] ?? "http://127.0.0.1:3101";
const SOL = 1_000_000_000n;
const CU = 400_000;
const log = (...a) => console.log(...a);
const sol = (l) => (Number(l) / 1e9).toFixed(9);
const short = (a) => `${String(a).slice(0, 4)}…${String(a).slice(-4)}`;
const sum = (xs) => xs.reduce((s, x) => s + x, 0n);
const secs = (t) => ((Date.now() - t) / 1000).toFixed(1);
// a sell of everything empties its notes; a smaller piece leaves change and gets cut to 3 significant figures (sellPlan)
const emptied = (p) => p.pay.rest.amount === 0n;
const cut = (p) => p.pay.rest.amount > 0n && String(p.tokens).replace(/0+$/, "").length <= 3;
// on a crash: her public SOL back to the deployer (the ring balance stays behind till the bond part widens this)
let sweep = async () => {};
onCrash(() => sweep());

const api = serviceApi(ORIGIN);
const relayed = [];
async function must(ix, extra) {
  const r = await relay(ix, extra);
  if (r.status !== 200) throw Object.assign(new Error(`relay refused: ${r.status} ${r.error} ${r.code ?? ""}`), { body: r });
  relayed.push(r.sig);
  return r;
}
// every piece at once; one that's refused (an exit's small piece before the wallet holds rent) goes again after
async function relayPieces(pieces) {
  const first = await Promise.all(pieces.map((p) => relay(p.ix)));
  const out = [];
  for (const [i, r] of first.entries()) {
    if (r.status === 200) {
      relayed.push(r.sig);
      out[i] = r;
    }
  }
  for (const [i, r] of first.entries()) if (r.status !== 200) out[i] = await must(pieces[i].ix);
  return { results: out, again: first.filter((r) => r.status !== 200).length };
}

const cfg = await serviceConfig(api);
const relayer = cfg.relayer;
const client = await serviceClient(ORIGIN);
const rpc = client.solanaRpc;
const { relay, send, submit, curveOf } = relayKit(rpc, api);
const deployer = await createKeyPairSignerFromBytes(
  Uint8Array.from(JSON.parse(readFileSync(new URL("../../onchain/.keys/devnet-deployer.json", import.meta.url), "utf8"))),
);
const balance = async (a) => BigInt((await rpc.getBalance(a, { commitment: "confirmed" }).send()).value);
const start = await balance(deployer.address);
log("service at", ORIGIN, "| relayer", short(relayer), "= deployer:", relayer === deployer.address, "| tree as the config says:", String(client.tree) === cfg.tree,
  "| proof fee", cfg.proofFee, "| deployer has", sol(start), "SOL");
if (cfg.proofFee === undefined) throw new Error("/api/curve/config names no proof fee");

// logs of ix run the way the relayer would send it, sig not checked
async function simulate(ix) {
  const lifetime = (await rpc.getLatestBlockhash().send()).value;
  const tx = compileUnsignedTransaction({ feePayer: relayer, lifetime, instructions: [ix], setupInstructions: [], computeUnitLimit: CU });
  return (await rpc.simulateTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", sigVerify: false, commitment: "confirmed" }).send()).value.logs ?? [];
}
// a landed trade's logs at "confirmed": in a later block than first heard, whatever its time or turn decides can
// come out different
async function confirmedLogs({ sig, logs }) {
  for (let i = 0; i < 60; i++) {
    const tx = await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
    if (tx) return tx.meta.logMessages;
    await new Promise((done) => setTimeout(done, 300));
  }
  return logs;
}
const refused = async (label, r, want) => {
  const hit = r.status >= 400 && (r.error === want || r.code === want);
  log(`refused ${label}: ${hit ? want : `NOT AS EXPECTED: ${r.status} ${r.error} ${r.code ?? ""}`}`);
  if (!hit) process.exitCode = 1;
};

// ---- carol: a public wallet that enters four times, her ring keys from one signature of KEY_MESSAGE
const carol = await generateKeyPairSigner();
await send([transfer(deployer, carol.address, 120_000_000n)], [deployer]);
sweep = async () => {
  const left = await balance(carol.address);
  if (left > 5_000n) await send([transfer(carol, deployer.address, left - 5_000n)], [carol]);
};
const signature = await signBytes(carol.keyPair.privateKey, new TextEncoder().encode(KEY_MESSAGE));
const served = historyOf(api);
const C = await RingWallet.fromSignature(client, signature);
// each trade piece pays the relayer the network cost + its proof fee if it asks one, like the app's pieces
C.proofFee = BigInt(cfg.proofFee);
const opened = await served();
await C.scan(opened); // scanned before first use, as the app does on open
// her second device, open just as long
const D = await RingWallet.fromSignature(client, signature);
D.proofFee = C.proofFee;
await D.scan(opened);
// three entries w/ older-style notes, each owned by a seperate key (curve-older-notes.mjs), then one made the normal way
const enter = (w, amount) =>
  fund(w, { wallet: carol.address, amount, relayer, deposit: async (tx) => submit(await signTransaction([carol.keyPair], tx)), relay: must });
const older = olderWallet(C);
for (const amount of [26_000_000n, 8_000_000n, 4_000_000n]) await enter(older, amount);
for (const u of older.utxos) C.add(u);
await enter(C, 12_000_000n);
const setsOf = (w, asset) => w.holdings(asset).map((h) => `${h.list[0].key === OWNER ? "its own" : "an older key's"} ${h.list.length}`).join(", ");
log("carol entered 0.026 + 0.008 + 0.004 + 0.012 SOL from her wallet (its deposits are public) | ring SOL", sol(C.balance(SOL_MINT)), "| notes:", setsOf(C, SOL_MINT));

// ---- a coin: details saved first (the address goes on chain), then made through the relay, paid from the ring
const seed = randomBytes(32);
const mint = (await createKeyPairSignerFromPrivateKeyBytes(seed)).address;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const meta = await api("/api/curve/meta", {
  mint, name: "Relay Test", symbol: "RLY", description: "Made through the curve's relay on devnet.", website: "https://rings.run",
  image: { type: "png", data: png.toString("base64") },
});
if (meta.status !== 200) throw new Error(`meta: ${meta.status} ${meta.error}`);
await refused("details saved twice", await api("/api/curve/meta", { mint, name: "Swap", symbol: "SWP" }), "This coin's details are already saved.");
const c = await curveAccounts(mint);
const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
const cost = (await createCost(client)) + rent0;
let pay = await C.withdrawal({ asset: SOL_MINT, amount: rent0 + 1_000n, to: c.solVault, payer: relayer });
await refused("a creation that leaves the relayer paying", await relay(await createIx(c, relayer, pay, { name: "Cheap", symbol: "CHP", uri: meta.uri }), { mintSeed: seed.toString("base64") }),
  "The payment doesn't cover the creation.");
pay = await C.withdrawal({ asset: SOL_MINT, amount: cost, to: c.solVault, payer: relayer });
// a floor coin: buys start at 90% and are down to its own 1.5% in 40 s, the extra above Rings' 0.8% goes to its floor
const opening = { feeBps: 9_000, seconds: 40 };
const OWN = feeFor("floor");
const mintSeed = seed.toString("base64");
const coinWith = (o, rewards = "floor") => createIx(c, relayer, pay, { name: "Relay Test", symbol: "RLY", uri: meta.uri, opening: o, rewards });
const creation = await coinWith(opening);
await refused("an opening fee of 100%", await relay(await coinWith({ feeBps: 10_000, seconds: 40 }), { mintSeed }), "BadOpening");
await refused("an opening fee for over a day", await relay(await coinWith({ feeBps: 9_000, seconds: 86_401 }), { mintSeed }), "BadOpening");
await refused("an opening fee on a coin with no fee mode", await relay(await coinWith(opening, null), { mintSeed }), "OpeningNeedsPayee");
await refused("a creation with more after its opening fee", await relay({ ...creation, data: Buffer.concat([creation.data, Buffer.from([0])]) }, { mintSeed }), "No payment in the instruction.");
let t0 = Date.now();
let r = await must(creation, { mintSeed });
C.settle(pay.spends, pay.rest);
await C.refreshAssets();
const board = await api("/api/curve/coins");
const row = board.coins?.find((x) => x.mint === mint);
const metaJson = await api(`/api/curve/meta/${mint}.json`);
const img = await fetch(`${ORIGIN}/api/curve/image/${mint}`);
log("coin made through the relay in", secs(t0), "s:", short(mint), "| on the board:", !!row, row?.name, row?.symbol, "| market cap", sol(BigInt(row?.marketCap ?? 0)),
  "| picture", img.status, img.headers.get("content-type"), "| metadata file names it:", metaJson.name === "Relay Test" && metaJson.image?.endsWith(`/api/curve/image/${mint}`),
  "| carol's wallet in it:", (await rpc.getTransaction(r.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send())
    .transaction.message.accountKeys.includes(carol.address));

// ---- two buys while the opening fee falls; the rest of the suite runs once it's down to the coin's own fee
const madeAt = Number(createdEvent(r.logs).time);
const clock = async () => Number(await rpc.getBlockTime(await rpc.getSlot({ commitment: "confirmed" }).send()).send());
for (const at of [0, 15]) {
  while ((await clock()) < madeAt + at) await new Promise((done) => setTimeout(done, 400));
  const [p] = await C.buyInPieces({ c, curve: tradingAt(await curveOf(c), (await clock()) - 2), amount: 2_000_000n, relayer });
  const logs = await confirmedLogs(await must(p.ix));
  C.bought(p, logs, mint);
  const ev = tradeEvent(logs);
  const into = Number(ev.time) - madeAt, feeBps = openingFee(opening, into, OWN);
  const right = ev.fee === (ev.sol * BigInt(feeBps) + 9_999n) / 10_000n;
  // Rings keeps its 0.8% of the trade (rounding up a lamport or two), the floor all the rest
  const over = ev.fee - ev.reward - (ev.sol * BigInt(FEE_BPS)) / 10_000n;
  const split = ev.reward === rewardsPart(ev.fee, feeBps) && over >= 0n && over <= 2n;
  log(`a buy ${into} s after the creation paid ${(feeBps / 100).toFixed(2)}%:`, right, "|", sol(ev.fee), "of", sol(ev.sol), "SOL:", sol(ev.reward), "to its floor,",
    sol(ev.fee - ev.reward), "to Rings:", split, "| above its minimum:", ev.tokens >= p.minTokensOut);
  if (!right || !split || feeBps <= OWN) throw new Error("the opening fee isn't what the formula says");
}
const told = (await api(`/api/curve/coins/${mint}`)).coin?.opening;
log("the coin's page is told its opening fee:", told?.feeBps === opening.feeBps && told?.seconds === opening.seconds);
if (told?.feeBps !== opening.feeBps) process.exitCode = 1;

// ---- a coin made w/ its creator's first buy in the same tx: its own fee whatever the opening, before anyone else's
const seed2 = randomBytes(32);
const mint2 = (await createKeyPairSignerFromPrivateKeyBytes(seed2)).address;
const meta2 = await api("/api/curve/meta", { mint: mint2, name: "First Buy", symbol: "FST", description: "Made with its creator's first buy on devnet.", image: { type: "png", data: png.toString("base64") } });
if (meta2.status !== 200) throw new Error(`meta: ${meta2.status} ${meta2.error}`);
const c2 = await curveAccounts(mint2);
const FIRST = 5_000_000n;
// a stakers coin, its pot takes the opening's extra
const opening2 = { feeBps: 9_000, seconds: 300 };
const OWN2 = feeFor("holders");
const fields2 = { name: "First Buy", symbol: "FST", uri: meta2.uri, opening: opening2, rewards: "holders" };
const mintSeed2 = seed2.toString("base64");
// creation and buy in one payment: an entry of its own, proved once the indexer has it
await enter(C, 25_000_000n);
const firstPay = (amount) =>
  settled(() => C.withdrawal({ asset: SOL_MINT, amount, to: c2.solVault, payer: relayer, trade: { side: "create-buy", mint: mint2, relayFee: FIRST } }));
pay = await firstPay(cost + FIRST - 1n);
await refused("a first buy its payment doesn't cover", await relay(await createAndBuyIx(c2, relayer, client.tree, pay, fields2), { mintSeed: mintSeed2 }), "The payment doesn't cover the creation.");
pay = await firstPay(cost + FIRST);
// simulated first: a program w/o the check would pay the tokens out elsewhere and spend pay
const elsewhere = await createAndBuyIx(c2, relayer, client.tree, pay, { ...fields2, to: C.recipientBytes(C.take()) });
const tried = await simulate(elsewhere);
if (tried.some((l) => l.includes("TermsNotSigned"))) await refused("a first buy sent on with its tokens to another key", await relay(elsewhere, { mintSeed: mintSeed2 }), "TermsNotSigned");
else {
  log("NOT REFUSED: a first buy sent on with its tokens to another key; the program on devnet says:", tried.at(-1));
  process.exitCode = 1;
}
const moreBought = await simulate(await createAndBuyIx(c2, relayer, client.tree, pay, { ...fields2, buy: FIRST + 1n }));
log("a first buy of more than its payment signed, simulated:", moreBought.some((l) => l.includes("TermsNotSigned")) ? "TermsNotSigned" : `NOT REFUSED: ${moreBought.at(-1)}`);
if (!moreBought.some((l) => l.includes("TermsNotSigned"))) process.exitCode = 1;
// the same payment sent as a creation w/o its buy: simulated first, a program w/o the check pays the buy to the relayer
const noBuy = await createIx(c2, relayer, pay, fields2);
const triedNoBuy = await simulate(noBuy);
if (triedNoBuy.some((l) => l.includes("BadPayment"))) await refused("a first buy's payment sent as a creation without the buy", await relay(noBuy, { mintSeed: mintSeed2 }), "BadPayment");
else {
  log("NOT REFUSED: a first buy's payment sent as a creation without the buy; the program on devnet says:", triedNoBuy.at(-1));
  process.exitCode = 1;
}
t0 = Date.now();
const withBuy = await createAndBuyIx(c2, relayer, client.tree, pay, fields2);
r = await must(withBuy, { mintSeed: mintSeed2 });
const firstPiece = { pay, relayFee: 0n, spend: FIRST, to: C.payKey("out", pay.spends), refund: C.payKey("refund", pay.spends), minTokensOut: 0n, ix: withBuy };
const firstEv = C.bought(firstPiece, r.logs, mint2);
await C.refreshAssets();
const made2 = createdEvent(r.logs);
const onePct = firstEv.fee === (firstEv.sol * BigInt(OWN2) + 9_999n) / 10_000n && firstEv.reward === rewardsPart(firstEv.fee, OWN2);
const madeTx = await rpc.getTransaction(r.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
log("coin made with a first buy in", secs(t0), "s:", short(mint2), "| one transaction made it and bought:", !!made2 && firstEv.mint === mint2,
  "| the buy spent", sol(firstEv.sol), "SOL, all of it:", firstEv.sol === FIRST, "| its fee", sol(firstEv.fee), `= ${OWN2 / 100}%:`, onePct, "(the opening's 90% not charged)",
  "| tokens", firstEv.tokens, "in her ring:", C.balance(mint2) === firstEv.tokens, "| compute units", madeTx.meta.computeUnitsConsumed,
  "| carol's wallet in it:", madeTx.transaction.message.accountKeys.includes(carol.address));
if (!made2 || firstEv.sol !== FIRST || !onePct || C.balance(mint2) !== firstEv.tokens || firstEv.tokens <= 0n) throw new Error("the first buy isn't what it should be");
// the next buy (anyone's, hers too) pays the opening fee
const madeAt2 = Number(made2.time);
const [next] = await C.buyInPieces({ c: c2, curve: tradingAt(await curveOf(c2), (await clock()) - 2), amount: 2_000_000n, relayer });
const nextEv = C.bought(next, await confirmedLogs(await must(next.ix)), mint2);
const nextBps = openingFee(opening2, Number(nextEv.time) - madeAt2, OWN2);
const nextRight = nextEv.fee === (nextEv.sol * BigInt(nextBps) + 9_999n) / 10_000n && nextEv.reward === rewardsPart(nextEv.fee, nextBps);
log(`the next buy, ${Number(nextEv.time) - madeAt2} s after, paid the opening fee of ${(nextBps / 100).toFixed(2)}%:`, nextRight, "|", sol(nextEv.fee), "of", sol(nextEv.sol), "SOL,",
  sol(nextEv.reward), "of it to the stakers");
if (!nextRight || nextBps <= OWN2) throw new Error("the buy after the first didn't pay the opening fee");
let page2;
for (let i = 0; i < 30; i++) {
  if (i) await new Promise((done) => setTimeout(done, 1_000));
  page2 = await api(`/api/curve/coins/${mint2}`);
  if (page2.trades?.length >= 2) break;
}
const feed = (page2.trades ?? []).map((x) => BigInt(x.sol ?? 0)).sort((a, b) => (a < b ? -1 : 1));
log("its page: opening told", page2.coin?.opening?.feeBps === opening2.feeBps, "| trades", page2.trades?.length, "| SOL of each:", feed.map(sol).join(", "),
  "| feed keys:", Object.keys(page2.trades?.[0] ?? {}).join(","));
if (page2.trades?.length !== 2 || !feed.includes(FIRST)) process.exitCode = 1;

// sales pay it too, the creator's tokens included: one w/ its limit at 1% is refused, one quoted at the fee of 2 s before
// lands
const part = C.balance(mint2) / 3n;
const cheap = await C.sellInPieces({ c: c2, curve: await curveOf(c2), amount: part, relayer });
const slipped = (await Promise.all(cheap.map((p) => simulate(p.ix)))).every((logs) => logs.some((l) => l.includes("Slippage")));
log("a sale with its limit at 1% while the opening fee falls:", slipped ? "refused, Slippage" : "NOT REFUSED");
if (!slipped) process.exitCode = 1;
for (const p of await C.sellInPieces({ c: c2, curve: tradingAt(await curveOf(c2), (await clock()) - 2), amount: part, relayer })) {
  if (!cut(p)) throw new Error("a sale of a third isn't cut");
  const ev = C.sold(p, await confirmedLogs(await must(p.ix)));
  const into = Number(ev.time) - madeAt2, bps = openingFee(opening2, into, OWN2);
  const right = !ev.buy && ev.fee === ((ev.sol + ev.fee) * BigInt(bps) + 9_999n) / 10_000n && ev.reward === rewardsPart(ev.fee, bps);
  log(`a sale ${into} s after the creation paid ${(bps / 100).toFixed(2)}%:`, right, "|", sol(ev.fee), "of", sol(ev.sol + ev.fee), "SOL | above its minimum:", ev.sol - ev.relayFee >= p.minSolOut);
  if (!right || bps <= OWN2) throw new Error("a sale while the opening fee falls didn't pay it");
}

while ((await clock()) < madeAt + opening.seconds) await new Promise((done) => setTimeout(done, 400));

// ---- the relay's refusals, none of them sent; each one is built on a real buy
const fee = await C.tradeFee();
const small = { asset: SOL_MINT, amount: 2_000_000n, to: c.solVault, payer: relayer, trade: { side: "buy", mint, relayFee: fee } };
pay = await C.withdrawal(small);
const good = buyIx(c, client.tree, pay, { relayer });
// proved again after failing on chain, a payment shows the same notes: other decoys would give the real ones away as
// the only notes both show
const shown = (p) => readRingTransfer(Buffer.from(p.data)).nullifiers.map((n) => Buffer.from(n).toString("hex"));
const alike = shown(pay).join() === shown(await C.withdrawal({ ...small, spends: pay.spends })).join();
log("a payment proved twice shows the same", shown(pay).length, "notes:", alike, "| real ones among them:", pay.spends.length);
if (!alike || shown(pay).length !== SPENDS) process.exitCode = 1;
const tweak = (f) => { const ix = { ...good, data: Buffer.from(good.data), accounts: good.accounts.map((a) => ({ ...a })) }; f(ix); return ix; };
const payAt = (data) => { for (let at = 8; ; at++) if (data.readUInt32LE(at) === data.length - at - 4 && data[at + 4] === RING_TRANSACT) return at; };
await refused("an instruction that isn't a creation, trade or exit", await relay(tweak((ix) => disc("set_relayer").forEach((b, i) => (ix.data[i] = b)))), "Not a curve creation, trade or exit.");
await refused("another signer", await relay(tweak((ix) => (ix.accounts[1].role = AccountRole.READONLY_SIGNER))), "Only the relayer signs.");
await refused("the relayer out of its place", await relay(tweak((ix) => (ix.accounts[12] = { address: carol.address, role: AccountRole.WRITABLE_SIGNER }))), "The relayer isn't where it signs.");
// w/ no proof fee configured this one would land and spend pay
if (C.proofFee > 0n) {
  const short = await relay(buyIx(c, client.tree, pay, { relayer, relayFee: fee - C.proofFee }));
  await refused("a relay fee of the network fees alone", short, "The relay fee doesn't cover the network and proof fees.");
  const named = short.code === "ProofFee" && short.proofFee === cfg.proofFee;
  log("  the refusal names the fee:", named);
  if (!named) process.exitCode = 1;
} else log("a trade pays the network cost alone: no proof fee");
await refused("a relay fee a lamport short", await relay(buyIx(c, client.tree, pay, { relayer, relayFee: fee - 1n })), `The relay fee doesn't cover the network ${C.proofFee > 0n ? "and proof " : ""}fees.`);
await refused("a payment with a deposit (from the relayer)", await relay(tweak((ix) => (ix.data[payAt(ix.data) + 4 + 1 + 8 + 49 + 1] = 0))), "A relayed payment only makes one withdrawal from the pool.");
// the program reads an ix's fields in order and nothing after them, so a payment made up past them isn't the one to check
const unpaid = await exitIx(carol.address, await C.withdrawal({ asset: SOL_MINT, amount: 2_000_000n, to: await exitVault(carol.address), payer: relayer }), { relayer });
await refused("an exit that pays the relayer nothing", await relay(unpaid), "The relay fee doesn't cover the network fees.");
const madeUp = Buffer.concat([Buffer.from([RING_TRANSACT]), Buffer.alloc(57), Buffer.from([1, 1]), u64(10n * SOL), Buffer.alloc(36), Buffer.from([2]), Buffer.alloc(198)]);
if (readRingTransfer(madeUp).transfers[0].amount !== 10n * SOL) throw new Error("the made-up payment doesn't read as one");
await refused("the same with a made-up payment and fee after its own", await relay({ ...unpaid, data: Buffer.concat([unpaid.data, u64(1_000_000n), vec(madeUp)]) }), "No payment in the instruction.");
await refused("a buy over its price", await relay(buyIx(c, client.tree, pay, { minTokensOut: 10n ** 15n, relayer })), "Slippage");
// its tokens sent elsewhere than the payment signed. simulated first: a program w/o the check would pay them out and
// spend pay
const turned = buyIx(c, client.tree, pay, { to: C.recipientBytes(C.take()), relayer });
const trial = await simulate(turned);
if (trial.some((l) => l.includes("TermsNotSigned"))) await refused("a buy sent on with its tokens to another key", await relay(turned), "TermsNotSigned");
else {
  log("NOT REFUSED: a buy sent on with its tokens to another key; the program on devnet says:", trial.at(-1));
  process.exitCode = 1;
}

// ---- a buy bigger than one payment can make: a buy per piece, all through the relay at once
t0 = Date.now();
let pieces = await C.buyInPieces({ c, curve: await curveOf(c), amount: C.holdings(SOL_MINT)[0].total + 2_000_000n, relayer });
let sent = await relayPieces(pieces);
const took = secs(t0);
const landed = await Promise.all(sent.results.map(confirmedLogs));
let evs = pieces.map((p, i) => C.bought(p, landed[i], mint));
log("buy in pieces through the relay:", pieces.length, "pieces in", took, "s | tokens", sum(evs.map((x) => x.tokens)), "| each above its minimum:",
  evs.every((x, i) => x.tokens >= pieces[i].minTokensOut), "| sent again:", sent.again);
if (pieces.length < 2) throw new Error("that buy went out in one piece");

// ---- what one payment can't spend gets moved in w/ the rest (the page does that by itself), then one buy w/ all of it
t0 = Date.now();
const heldBefore = C.balance(SOL_MINT);
const moveFee = await relayCost(client);
const strays = C.strays(moveFee);
log("notes before:", setsOf(C, SOL_MINT), "| to move in:", strays.length);
for (const set of strays) {
  const p = await C.moveIn(set, { relayer });
  await must(p.ix);
  C.exited(p);
}
const [joined, ...apart] = C.holdings(SOL_MINT);
log("moved in", strays.length, "through the relay in", secs(t0), "s, each for", moveFee, "lamports:", C.balance(SOL_MINT) === heldBefore - moveFee * BigInt(strays.length), "| notes now:", setsOf(C, SOL_MINT));
if (!strays.length || apart.length) throw new Error("the ring's SOL isn't in one set");
const several = joined.list.length;
pieces = await C.buyInPieces({ c, curve: await curveOf(c), amount: C.balance(SOL_MINT), relayer });
evs = [C.bought(pieces[0], (await must(pieces[0].ix)).logs, mint)];
log("a buy with everything:", pieces.length, "payment of", several, "notes | left behind", sol(C.balance(SOL_MINT)), "SOL, under a hundredth:", C.balance(SOL_MINT) > 0n && C.balance(SOL_MINT) * 100n <= joined.total);
if (pieces.length !== 1 || pieces[0].pay.spends.length !== several) throw new Error("that buy didn't spend the set at once");

// ---- sell all: the first piece asks a minimum no price gives, the relay refuses it w/o sending, then it goes again
t0 = Date.now();
// the buy's tokens can be proved once the indexer has them
pieces = await settled(async () => C.sellInPieces({ c, curve: await curveOf(c), amount: C.balance(mint), relayer }));
const first = pieces[0];
first.ix = sellIx(c, client.tree, first.pay, { minSolOut: 10n ** 18n, relayer });
const results = await Promise.all(pieces.map((p) => relay(p.ix)));
for (const [i, x] of results.entries()) if (i > 0 && x.status !== 200) throw Object.assign(new Error("a sell piece was refused"), { body: x });
results.slice(1).forEach((x, i) => { relayed.push(x.sig); C.sold(pieces[i + 1], x.logs); });
log("sell all through the relay:", results.length, "payment of", first.pay.spends.length, "notes,", results.length - 1, "landed in", secs(t0), "s | whole:", pieces.every(emptied),
  "| the first refused before sending:", results[0].code, "landed:", results[0].landed, "| its notes still unspent:", first.pay.spends.every((u) => !u.spent));
pieces = await C.sellInPieces({ c, curve: await curveOf(c), amount: sum(first.pay.spends.map((u) => u.amount)), relayer });
const twice = await Promise.all([relay(pieces[0].ix), relay(pieces[0].ix)]);
const ok = twice.find((x) => x.status === 200);
await refused("the same piece sent twice at once", twice.find((x) => x !== ok) ?? {}, "This payment is already being sent.");
relayed.push(ok.sig);
C.sold(pieces[0], ok.logs);
log("retry:", pieces.length, "piece, whole:", pieces.every(emptied), "| tokens left", C.balance(mint), "| ring SOL", sol(C.balance(SOL_MINT)));
if (!pieces.every(emptied) || C.balance(mint) !== 0n) throw new Error("a sell of everything left tokens");

// ---- a top-up from carol's Rings balance through the relay: `exit` w/ the relayer as `to`
const carolKey = ShieldedKeypair.generate();
const topUpFee = await relayCost(client);
const TOP_UP = 10_000_000n;
const dep = await submit(await signTransaction([carol.keyPair], await buildDepositTransaction({
  client, feePayer: carol.address, depositor: carol.address, recipient: carolKey.shieldedAddress(), asset: SOL_MINT, amount: TOP_UP + topUpFee,
})));
const notes = await mainPoolSol(client, carolKey, dep.slot);
const top = await C.topUp({ owner: carolKey, notes, relayer, relayFee: topUpFee });
r = await must(await exitIx(relayer, top, { relayer }));
C.add(top.utxo);
log("top-up through the relay: ring note", sol(top.utxo.amount), "| ring SOL", sol(C.balance(SOL_MINT)));

// ---- the board and the trade feed: sizes and prices, never who
const coin = await api(`/api/curve/coins/${mint}`);
const book = await curveOf(c);
log("trade feed:", coin.trades?.length, "trades (buys", coin.trades?.filter((x) => x.buy).length, ") | market cap", sol(BigInt(coin.coin.marketCap)),
  "| progress", (coin.coin.progressBps / 100).toFixed(2), "% | feed keys:", Object.keys(coin.trades?.[0] ?? {}).join(","), "| curve's trade count", book.trades);

// ---- recovery from the served history on a new device w/ only carol's signature
t0 = Date.now();
const history = await served();
const fetched = secs(t0);
const R = await RingWallet.fromSignature(client, signature);
t0 = Date.now();
const found = await R.scan(history);
const noteKey = (u) => [u.key, u.id, u.asset, u.amount, Buffer.from(u.blinding).toString("hex"), u.spent].join(":");
const same = JSON.stringify(C.utxos.map(noteKey).sort()) === JSON.stringify(R.utxos.map(noteKey).sort());
log("recovery from /api/curve/history:", history.length, "records in", fetched, "s, matched in", secs(t0), "s | notes", found.notes, `(${found.unspent} unspent)`,
  "| unreadable", found.unread, "| same as carol's own record:", same);
if (!same) throw new Error("the rebuilt record differs from carol's own");
// the trades the scan calls hers: all of this coin's, and they add up to what she holds
const own = R.trades.filter((t) => t.mint === mint);
const all = history.filter((x) => x.trade?.mint === mint).length;
const held = own.reduce((t, x) => t + (x.buy ? 1n : -1n) * BigInt(x.tokens), 0n);
log("her own trades, as the scan names them:", own.length, "of the coin's", all, "| they add up to what she holds:", held === R.balance(mint));
if (!own.length || own.length !== all || held !== R.balance(mint)) throw new Error("the scan's own trades are wrong");

// ---- her second device reads on, then both buy before knowing of the other's trade. one ring's notes go together so
// the second gets refused, reads on and buys from what the first left
const record = (w) => JSON.stringify(w.utxos.map(noteKey).sort());
await D.read(history.slice(opened.length));
log("the second device read on:", history.length - opened.length, "records | same record:", record(D) === record(R));
if (record(D) !== record(R)) throw new Error("the second device's record differs");
R.proofFee = C.proofFee;
const buyOn = async (w) => {
  const [p, ...more] = await w.buyInPieces({ c, curve: await curveOf(c), amount: 2_000_000n, relayer, slippageBps: 2_000n });
  if (more.length) throw new Error("that buy takes more than one payment");
  return p;
};
// the served history once it has the newest relayed tx (or after 40 tries)
const caughtUp = async () => {
  for (let i = 0; ; i++) {
    const all = await served();
    if (all.some((x) => x.sig === relayed.at(-1)) || i >= 40) return all;
    await new Promise((r) => setTimeout(r, 500));
  }
};
const [onR, onD] = await Promise.all([buyOn(R), buyOn(D)]);
R.bought(onR, (await must(onR.ix)).logs, mint);
const clash = await relay(onD.ix);
const known = await caughtUp();
await D.read(known.slice(history.length));
const behind = !D.current(onD.pay.spends);
const again = await buyOn(D);
D.bought(again, (await must(again.ix)).logs, mint);
const later = await caughtUp();
const stopped = [400, 409].includes(clash.status) && !clash.code;
log("two devices buying at once: the second refused before sending:", stopped, `(${clash.status}: ${clash.error})`, "| knows why once it reads on:", behind, "| then bought");
if (!stopped || !behind) throw new Error("the second device's buy was not refused as expected");
const tags = new Map();
for (const tx of later) {
  for (const { data, accounts } of tx.calls) {
    const d = Buffer.from(data, "base64");
    const on = d[0] === RING_TRANSACT ? readRingTransfer(d).outputs.flatMap((o) => (o.tag ? [o.tag] : [])) : d[0] === RING_DEPOSIT ? [readRingDeposit(d, accounts).viewTag] : [];
    for (const t of on.map((x) => Buffer.from(x).toString("hex"))) tags.set(t, (tags.get(t) ?? new Set()).add(tx.sig));
  }
}
const ours = new Set(relayed);
const shared = [...tags.values()].filter((sigs) => sigs.size > 1 && [...sigs].some((s) => ours.has(s))).length;
await R.read(later.slice(history.length));
await D.read(later.slice(known.length));
const whole = await RingWallet.fromSignature(client, signature);
await whole.scan(later);
// how many notes each payment of hers shows: all the same, the top-up's too
const shownBy = later.filter((x) => ours.has(x.sig)).map((x) => x.calls.map((y) => Buffer.from(y.data, "base64")).filter((d) => d[0] === RING_TRANSACT).map((d) => readRingTransfer(d).nullifiers.length).join());
log("both devices then hold what a rebuild gives:", record(R) === record(whole) && record(D) === record(whole), "| tags of hers in more than one transaction:", shared,
  "| notes her payments show:", [...new Set(shownBy)].map((n) => `${n} (x${shownBy.filter((y) => y === n).length})`).join(", "));
if (shared || record(R) !== record(whole) || record(D) !== record(whole)) throw new Error("the two devices got in each other's way");
if (shownBy.some((n) => n !== String(SPENDS))) throw new Error("a payment shows how many notes it spent");

// ---- a coin bonded while its opening fee is on: the buy that bonds pays it, every trade in its pool after that pays
// the coin's own fee
// at 3% the curve takes 0.913 SOL, the rest of the buy is refunded into her ring
const BOND_BUY = 925_000_000n;
const into3 = cost + BOND_BUY + 10_000_000n;
await send([transfer(deployer, carol.address, into3 + 5_000_000n)], [deployer]);
await enter(R, into3);
// if anything after this fails, her ring's SOL goes back to the deployer too
const sweepPublic = sweep;
sweep = async () => {
  const out = await settled(() => R.exitInPieces({ to: deployer.address, amount: R.balance(SOL_MINT), relayer })).catch(() => []);
  for (const p of out) await relay(p.ix).catch(() => {});
  await sweepPublic();
};
const seed3 = randomBytes(32);
const mint3 = (await createKeyPairSignerFromPrivateKeyBytes(seed3)).address;
const meta3 = await api("/api/curve/meta", { mint: mint3, name: "Bond Test", symbol: "BND", description: "Bonded while its opening fee was on, on devnet.", image: { type: "png", data: png.toString("base64") } });
if (meta3.status !== 200) throw new Error(`meta: ${meta3.status} ${meta3.error}`);
const c3 = await curveAccounts(mint3);
// a floor coin again
const opening3 = { feeBps: 300, seconds: 86_400 };
const OWN3 = feeFor("floor");
pay = await settled(() => R.withdrawal({ asset: SOL_MINT, amount: cost, to: c3.solVault, payer: relayer }));
r = await must(await createIx(c3, relayer, pay, { name: "Bond Test", symbol: "BND", uri: meta3.uri, opening: opening3, rewards: "floor" }), { mintSeed: seed3.toString("base64") });
R.settle(pay.spends, pay.rest);
await R.refreshAssets();
const madeAt3 = Number(createdEvent(r.logs).time);
const bonding = await settled(async () => R.buyInPieces({ c: c3, curve: tradingAt(await curveOf(c3), (await clock()) - 2), amount: BOND_BUY, relayer }));
if (bonding.length !== 1) throw new Error("the buy that bonds takes more than one payment");
r = await must(bonding[0].ix);
const bondEv = R.bought(bonding[0], r.logs, mint3);
const bondBps = openingFee(opening3, Number(bondEv.time) - madeAt3, OWN3);
const bondRight = bondEv.fee === (bondEv.sol * BigInt(bondBps) + 9_999n) / 10_000n && bondEv.reward === rewardsPart(bondEv.fee, bondBps) && !!bondedEvent(r.logs);
log(`the buy that bonds, ${Number(bondEv.time) - madeAt3} s in, paid the opening fee of ${(bondBps / 100).toFixed(2)}% and bonded:`, bondRight, "|", sol(bondEv.fee), "of",
  sol(bondEv.sol), "SOL | refunded into her ring", sol(bonding[0].spend - bondEv.sol), "SOL");
if (!bondRight || bondBps <= OWN3) throw new Error("the buy that bonds didn't pay the opening fee");
// the pool's trades after it (a buy and a sale) while the opening would still ask about 3%.
// quoted again when refused over its price, the node can answer from before the buy that bonded
let poolBuy, first3;
for (let i = 0; first3?.status !== 200; i++) {
  if (i) log("the pool's buy was refused,", first3.code, "- quoted again");
  if (i > 2 || (i && first3.code !== "Slippage")) throw Object.assign(new Error("the pool's buy is refused"), { body: first3 });
  [poolBuy] = await settled(async () => R.buyInPieces({ c: c3, curve: tradingAt(await curveOf(c3), await clock()), amount: 2_000_000n, relayer, slippageBps: 2_000n }));
  first3 = await relay(poolBuy.ix);
}
relayed.push(first3.sig);
const poolEvs = [R.bought(poolBuy, first3.logs, mint3)];
const poolSales = await settled(async () => R.sellInPieces({ c: c3, curve: tradingAt(await curveOf(c3), await clock()), amount: R.balance(mint3) / 3n, relayer, slippageBps: 2_000n }));
for (const p of poolSales) poolEvs.push(R.sold(p, (await must(p.ix)).logs));
const paysOnePct = (ev) => ev.pool && ev.fee === ((ev.buy ? ev.sol : ev.sol + ev.fee) * BigInt(OWN3) + 9_999n) / 10_000n;
const asked = openingFee(opening3, Number(poolEvs.at(-1).time) - madeAt3, OWN3);
log("its pool's trades after it:", poolEvs.map((ev) => `${ev.buy ? "a buy" : "a sale"} paid ${OWN3 / 100}%: ${paysOnePct(ev)}`).join(", "), `| the opening would ask ${(asked / 100).toFixed(2)}%`);
if (!poolEvs.every(paysOnePct) || asked <= OWN3) throw new Error("a pool trade didn't pay the coin's own fee");
let page3;
// the pool's boosts are feed rows too, as many as landed by now
const traded = () => (page3.trades ?? []).filter((x) => !x.boost).length;
for (let i = 0; i < 30; i++) {
  if (i) await new Promise((done) => setTimeout(done, 1_000));
  page3 = await api(`/api/curve/coins/${mint3}`);
  if (page3.coin?.bonded && traded() >= poolEvs.length + 1) break;
}
log("its page: bonded", page3.coin?.bonded, "| trades", traded(), "of", poolEvs.length + 1, "| boosts", page3.trades?.length - traded());
if (!page3.coin?.bonded || traded() !== poolEvs.length + 1) process.exitCode = 1;

// ---- out to a fresh wallet in pieces through the relay, from the rebuilt record
const fresh = await generateKeyPairSigner();
const total = R.balance(SOL_MINT);
t0 = Date.now();
const exits = await settled(() => R.exitInPieces({ to: fresh.address, amount: total, relayer }));
sent = await relayPieces(exits);
exits.forEach((p) => R.exited(p));
const got = await balance(fresh.address);
log("exit in pieces through the relay:", exits.length, "pieces in", secs(t0), "s | fresh wallet got", sol(got), "=", sol(total), "less relay fees:",
  got === total - sum(exits.map((p) => p.relayFee)), "| sent again:", sent.again, "| ring SOL left", sol(R.balance(SOL_MINT)));

// ---- the relayer's books: every relayed tx read back
let net = 0n;
for (const sig of relayed) {
  const t = await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
  net += BigInt(t.meta.postBalances[0]) - BigInt(t.meta.preBalances[0]);
}
for (const w of [fresh, carol]) {
  const left = await balance(w.address);
  if (left > 5_000n) await send([transfer(w, deployer.address, left - 5_000n)], [w]);
}
// ---- the coin ended for good (devnet build of the program): off the board once the service reads the close
const shut = await send([await closeCurveIx({ authority: deployer.address, mint, to: deployer.address })], [deployer]);
const shutTx = await rpc.getTransaction(shut.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
const closed = closedEvent(shutTx?.meta?.logMessages ?? []);
let onBoard = true;
for (let i = 0; i < 30 && onBoard; i++) {
  if (i) await new Promise((r) => setTimeout(r, 1_000));
  onBoard = (await api("/api/curve/coins")).coins.some((x) => x.mint === mint);
}
const closedPage = await api(`/api/curve/coins/${mint}`);
log("closed the coin:", short(mint), "| its accounts paid", sol(closed?.sol ?? 0n), "SOL | tokens burned", closed?.tokens, "| on the board:", onBoard,
  "| its page:", closedPage.status);
if (!closed || onBoard || closedPage.status !== 404) throw new Error("the closed coin is still served");
const shut2 = await send([await closeCurveIx({ authority: deployer.address, mint: mint2, to: deployer.address })], [deployer]);
log("closed the first-buy coin too:", short(mint2), "| its accounts paid", sol(closedEvent((await rpc.getTransaction(shut2.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send())?.meta?.logMessages ?? [])?.sol ?? 0n), "SOL");
const shut3 = await send([await closeCurveIx({ authority: deployer.address, mint: mint3, to: deployer.address })], [deployer]);
log("and the bonded one:", short(mint3), "| its accounts paid", sol(closedEvent((await rpc.getTransaction(shut3.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send())?.meta?.logMessages ?? [])?.sol ?? 0n), "SOL");

const end = await balance(deployer.address);
log("relayed", relayed.length, "transactions; the relayer's balance change across them:", net, "| devnet SOL spent:", sol(start - end), "| deployer has", sol(end));
process.exit(process.exitCode ?? 0);
