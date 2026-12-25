// rising floor e2e against the service (src/server/curve.ts) on the devnet test copy, the way a member's browser uses
// it. a floor coin made, bought and sold, its tokens handed in through POST /api/curve/relay, the relay's refusals of
// hand ins, the board's floor / supply / market cap read back after each hand in, the record rebuilt from
// /api/curve/history w/ its hand ins, the ring's SOL out, then the coin closed (devnet build of the program) so what
// it holds comes back.
//   with the test site up on 3101:
//   node scripts/curve-floor-service-e2e.mjs   [origin, default http://127.0.0.1:3101]   ~0.01 devnet SOL
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AccountRole,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  generateKeyPairSigner,
  signBytes,
  signTransaction,
} from "@solana/kit";
import { SOL_MINT } from "@heliuslabs/spr";
import "./curve-devnet-id.mjs";
import {
  CURVE, FLOOR, KEY_MESSAGE, RingWallet, closeCurveIx, closedEvent, createCost, createIx, curveAccounts, handInIx, quoteHandIn, readCurve, rewardsPart, tradingAt,
} from "./curve-ring.mjs";
import { fund } from "./curve-fund.mjs";
import { historyOf, onCrash, relayKit, serviceApi, serviceClient, transfer } from "./curve-e2e.mjs";

const ORIGIN = process.argv[2] ?? "http://127.0.0.1:3101";
const ENTRY = 200_000_000n;
const BUY = 100_000_000n;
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
// on a crash the member's SOL goes back to the deployer
let sweep = async () => {};
onCrash(() => sweep());

const api = serviceApi(ORIGIN);
const wire = (ix) => ({ data: Buffer.from(ix.data).toString("base64"), accounts: ix.accounts.map((a) => ({ address: a.address, role: a.role })) });
let lastSlot = 0;
const relay = (ix, extra = {}) => api("/api/curve/relay", { ix: wire(ix), ...extra });
const relayed = [];
// relayed, then waited for at "confirmed": devnet can answer "processed" from a fork that loses, and the books go by
// the block that stays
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
const client = await serviceClient(ORIGIN);
const rpc = client.solanaRpc;
// send/submit from the kit; sent() keeps its own wait for "confirmed"
const { send, submit } = relayKit(rpc, api);
const deployer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(new URL("../../onchain/.keys/devnet-deployer.json", import.meta.url), "utf8"))));
const balance = async (a) => BigInt((await rpc.getBalance(a, { commitment: "confirmed" }).send()).value);
const start = await balance(deployer.address);
log("service at", ORIGIN, "| program", short(CURVE), "| relayer", short(relayer), "| proof fee", cfg.proofFee, "| deployer has", sol(start), "SOL");

// the curve and its mint's supply in one confirmed read, from the last relayed tx's block on.
// supply is the u64 at byte 36 of the SPL mint account
async function chain(c) {
  for (let tries = 0; ; tries++) {
    try {
      const { value } = await rpc.getMultipleAccounts([c.curve, c.mint], { encoding: "base64", commitment: "confirmed", ...(lastSlot ? { minContextSlot: BigInt(lastSlot) } : {}) }).send();
      const s = readCurve(Buffer.from(value[0].data[0], "base64"));
      const supply = Buffer.from(value[1].data[0], "base64").readBigUInt64LE(36);
      return { s, floor: { held: s.rewards?.held ?? 0n, supply } };
    } catch (e) {
      if (tries >= 60) throw e;
      await pause(250);
    }
  }
}
const clock = async () => Number(await rpc.getBlockTime(await rpc.getSlot({ commitment: "confirmed" }).send()).send());
// the coin's board row once ok() says it caught up, else the last one read (~40 s)
async function rowWhen(mint, ok) {
  let row;
  for (let i = 0; i < 40; i++) {
    if (i) await pause(1_000);
    row = (await api("/api/curve/coins")).coins?.find((x) => x.mint === mint);
    if (row && ok(row)) return row;
  }
  return row;
}
const served = historyOf(api);

// ---- carol's SOL into her ring, the way the site puts it there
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

// ---- the floor coin: details saved first, then made through the relay
const seed = randomBytes(32);
const mint = (await createKeyPairSignerFromPrivateKeyBytes(seed)).address;
const meta = await api("/api/curve/meta", { mint, name: "Floor Relay", symbol: "FLRR", description: "A rising floor coin made through the relay on devnet." });
must(meta.status === 200, `meta: ${meta.status} ${meta.error}`);
const c = await curveAccounts(mint);
const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
let pay = await C.withdrawal({ asset: SOL_MINT, amount: (await createCost(client)) + rent0, to: c.solVault, payer: relayer });
let r = await sent(await createIx(c, relayer, pay, { name: "Floor Relay", symbol: "FLRR", uri: meta.uri, rewards: "floor" }), { mintSeed: seed.toString("base64") });
C.settle(pay.spends, pay.rest);
await C.refreshAssets();
let { s } = await chain(c);
let row = await rowWhen(mint, (x) => x.rewards === "floor");
log("floor coin made through the relay:", short(mint), "| kind", s.rewards?.kind, "| fee", s.fee_bps, "bps | on the board as", row?.rewards, "| its floor there", JSON.stringify(row?.floor));
must(s.rewards?.kind === FLOOR && s.fee_bps === 150, "a floor coin on chain");
check(row?.rewards === "floor" && row?.floor?.held === "0" && row?.floor?.handIns === 0 && row?.feeBps === 150, "the board knows it as a floor coin");

// ---- trades through the relay feed the floor
let floorWas = 0n;
async function trade(label, pieces, book) {
  const evs = [];
  for (const p of pieces) {
    r = await sent(p.ix);
    evs.push(book(p, r.logs));
  }
  ({ s } = await chain(c));
  const reward = sum(evs.map((ev) => ev.reward ?? 0n));
  log(`${label}: ${evs.length} piece(s) | fee`, sum(evs.map((ev) => ev.fee)), "| to the floor", reward, "| floor now", sol(s.rewards.held));
  check(evs.every((ev) => ev.reward === rewardsPart(ev.fee, 150)) && s.rewards.held - floorWas === reward, `${label}'s 0.7% in the floor`);
  floorWas = s.rewards.held;
}
const buy = async (label, amount) =>
  trade(label, await C.buyInPieces({ c, curve: tradingAt((await chain(c)).s, (await clock()) - 2), amount, relayer }), (p, logs) => C.bought(p, logs, mint));
const sell = async (label, amount) =>
  trade(label, await C.sellInPieces({ c, curve: tradingAt((await chain(c)).s, await clock()), amount, relayer }), (p, logs) => C.sold(p, logs));
await buy("buy", BUY);
await sell("sell of all of it", C.balance(mint));
await buy("buy again", (BUY * 4n) / 5n);
await sell("sell of half", C.balance(mint) / 2n);
row = await rowWhen(mint, (x) => x.floor?.held === String(floorWas));
log("the board's floor:", row?.floor?.held, "| the chain's:", floorWas);
check(row?.floor?.held === String(floorWas), "the board adds up the trades' floor");

let handIns = 0;
let paidOut = 0n;
// a hand in through the relay, its pieces sent one by one, checked against the chain and the board
async function handIn(label, amount) {
  const before = await chain(c);
  const prev = await rowWhen(mint, (x) => x.floor?.held === String(before.floor.held) && x.supply === String(before.floor.supply));
  const pieces = await C.handInInPieces({ c, floor: before.floor, amount, relayer });
  const evs = [];
  for (const p of pieces) {
    r = await sent(p.ix);
    check(!r.tx.transaction.message.accountKeys.includes(carol.address), `${label}: carol's wallet isn't in it`);
    evs.push(C.handedIn(p, r.logs));
  }
  const after = await chain(c);
  const got = sum(evs.map((h) => h.sol));
  const tokens = sum(evs.map((h) => h.tokens));
  const quoted = quoteHandIn(before.floor.held, before.floor.supply, tokens);
  handIns += evs.length;
  paidOut += got;
  const last = evs.at(-1);
  log(`${label}: ${evs.length} piece(s) | tokens`, tokens, "burned | SOL to her ring", sol(got), "| relay fees", sum(evs.map((h) => h.fee)), "| floor", sol(before.floor.held), "->", sol(after.floor.held),
    "| supply", before.floor.supply, "->", after.floor.supply);
  must(tokens === sum(pieces.map((p) => p.tokens)) && after.floor.supply === before.floor.supply - tokens, `${label} burned its tokens`);
  // one piece is paid its quote exactly; later pieces of one hand in find the floor per token higher
  must(evs.length > 1 ? got + sum(evs.map((h) => h.fee)) >= quoted : got + last.fee === quoted, `${label} paid at least its quote`);
  must(after.s.rewards.claims === before.s.rewards.claims + evs.length && after.floor.held === last.floor, `${label}'s books`);
  must(after.floor.held * before.floor.supply >= before.floor.held * after.floor.supply, `${label} left the floor per token as high`);
  floorWas = after.floor.held;
  row = await rowWhen(mint, (x) => x.floor?.handIns === handIns);
  // scaled once a piece, each rounded down
  const cap = prev && (BigInt(prev.marketCap) * after.floor.supply) / BigInt(prev.supply);
  const off = cap === undefined || !row ? null : BigInt(row.marketCap) - cap;
  log("  the board:", JSON.stringify(row?.floor), "| supply", row?.supply, "| market cap", prev?.marketCap, "->", row?.marketCap, "| off the whole burn's scale by", off);
  check(row?.floor?.held === String(after.floor.held) && row?.floor?.paid === String(paidOut) && row?.supply === String(after.floor.supply), `${label}: the board's floor and supply`);
  check(off !== null && off <= 0n && -off <= BigInt(evs.length), `${label}: the board's market cap down by the burn`);
}

// ---- a third of her tokens handed in through the relay
await handIn("hand in of a third", C.balance(mint) / 3n);

// ---- the relay's refusals: its own checks first, then the program's in the relay's words
const cost = await C.tradeFee();
const tokenPay = (amount, relayFee = cost) => C.withdrawal({ asset: mint, amount, to: c.tokenVault, payer: relayer, mint, trade: { side: "hand-in", mint, relayFee } });
const { floor } = await chain(c);
const part = C.balance(mint) / 4n;
const q = quoteHandIn(floor.held, floor.supply, part);
let p = await tokenPay(part);
const slip = await refused("a hand in asking more than the floor pays", await relay(handInIx(c, client.tree, p, { minSolOut: q - cost + 1n, relayer })), "Slippage");
log("  its words:", slip.error);
p = await tokenPay(1n);
const dust = await refused("a hand in of dust", await relay(handInIx(c, client.tree, p, { relayer })), "TooSmall");
log("  its words:", dust.error);
p = await tokenPay(part, cost - 1n);
await refused("a hand in whose relay fee is short", await relay(handInIx(c, client.tree, p, { minSolOut: 1n, relayer })), BigInt(cfg.proofFee) ? "ProofFee" : "The relay fee doesn't cover the network fees.");
const wrong = handInIx(c, client.tree, await tokenPay(part), { minSolOut: 1n, relayer });
wrong.accounts[12] = { address: deployer.address, role: AccountRole.WRITABLE_SIGNER };
await refused("a hand in with someone else as its relayer", await relay(wrong), "The relayer isn't where it signs.");

// ---- a buy after the burn, then all she holds handed in, in the pieces the app sends
await buy("buy after the hand in", BUY / 2n);
await handIn("hand in of all the rest", C.balance(mint));
must(C.balance(mint) === 0n, "nothing of the coin left in her ring");

// ---- her record rebuilt on another device from the served history: same notes, the hand ins among her trades
let R;
for (let i = 0; i < 30; i++) {
  if (i) await pause(1_000);
  R = await RingWallet.fromSignature(client, signature);
  await R.scan(await served());
  if (R.trades.filter((t) => t.mint === mint && t.handIn).length >= handIns) break;
}
const noteKey = (u) => [u.key, u.id, u.asset, u.amount, Buffer.from(u.blinding).toString("hex"), u.spent].join(":");
const same = JSON.stringify(C.utxos.map(noteKey).sort()) === JSON.stringify(R.utxos.map(noteKey).sort());
const mine = R.trades.filter((t) => t.mint === mint);
log("rebuilt from the served history | same as her own record:", same, "| her trades:", mine.map((t) => (t.handIn ? "hand in" : t.buy ? "buy" : "sell")).join(", "));
check(same, "the rebuilt record is hers");
check(mine.filter((t) => t.handIn).length === handIns && mine.filter((t) => t.handIn).every((t) => !t.buy && t.fee === "0"), "her hand ins are in her served trades");

// ---- her SOL out, the relayer's books, the coin closed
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
const shut = await send([await closeCurveIx({ authority: deployer.address, mint, to: deployer.address })], [deployer]);
const closed = closedEvent((await rpc.getTransaction(shut.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send())?.meta?.logMessages ?? []);
let onBoard = true;
for (let i = 0; i < 30 && onBoard; i++) {
  if (i) await pause(1_000);
  onBoard = (await api("/api/curve/coins")).coins.some((x) => x.mint === mint);
}
const end = await balance(deployer.address);
log("closed the coin: its accounts paid", sol(closed?.sol ?? 0n), "SOL | on the board:", onBoard);
log("relayed", relayed.length, "transactions; the relayer's balance change across them:", net, "| devnet SOL spent:", sol(start - end), "| deployer has", sol(end));
check(!!closed && !onBoard, "the closed coin is off the board");
check(net >= 0n, "the relayer never paid for anyone");
process.exit(failed ? 1 : 0);
