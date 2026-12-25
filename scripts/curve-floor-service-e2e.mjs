// rising floor and loans e2e against the service (src/server/curve.ts) on the devnet test copy, the way a member's
// browser uses it. a floor coin made, bought and sold, its tokens handed in through POST /api/curve/relay, the relay's
// refusals of hand ins, the board's floor / supply / market cap read back after each hand in. then a loans coin whose
// trades fill its pot: two loans (each one's SOL sent to its address first, its key signing the borrow), the relay's
// refusals of borrows and repays, a buy while both are open, both paid back, the board's pot read back after each.
// the record rebuilt from /api/curve/history w/ the hand ins and loans, the ring's SOL out, then both coins closed
// (devnet build of the program) so what they hold comes back.
//   with the test site up on 3101:
//   node scripts/curve-floor-service-e2e.mjs   [origin, default http://127.0.0.1:3101]   ~0.03 devnet SOL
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
  CURVE, FLOOR, KEY_MESSAGE, LOANS, RingWallet, closeCurveIx, closedEvent, createCost, createIx, curveAccounts, handInIx, loanAddress, loanRent, quoteHandIn,
  quoteLoan, readCurve, readLoan, relayCost, repaidEvent, rewardsPart, tradingAt,
} from "./curve-ring.mjs";
import { fund } from "./curve-fund.mjs";
import { historyOf, keyRelayer, onCrash, relayKit, serviceApi, serviceClient, settled, transfer } from "./curve-e2e.mjs";

const ORIGIN = process.argv[2] ?? "http://127.0.0.1:3101";
const ENTRY = 300_000_000n;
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
// a relay reply waited for at "confirmed": devnet can answer "processed" from a fork that loses, and the books go by
// the block that stays
async function landed(r) {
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
const sent = async (ix, extra) => landed(await relay(ix, extra));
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
// signed by its key (seed) first, then like sent()
const keyRelay = keyRelayer(rpc, relay, relayer);
const keySent = async (ix, seed) => landed(await keyRelay(ix, seed));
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
      return { s, supply, floor: { held: s.rewards?.held ?? 0n, supply } };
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

// a coin made through the relay, its details saved first. was = what its pot (a floor coin's floor) held when last
// checked
const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
let r;
async function makeCoin(name, symbol, rewards, description) {
  const seed = randomBytes(32);
  const mint = (await createKeyPairSignerFromPrivateKeyBytes(seed)).address;
  const meta = await api("/api/curve/meta", { mint, name, symbol, description });
  must(meta.status === 200, `meta: ${meta.status} ${meta.error}`);
  const c = await curveAccounts(mint);
  const pay = await C.withdrawal({ asset: SOL_MINT, amount: (await createCost(client)) + rent0, to: c.solVault, payer: relayer });
  r = await sent(await createIx(c, relayer, pay, { name, symbol, uri: meta.uri, rewards }), { mintSeed: seed.toString("base64") });
  C.settle(pay.spends, pay.rest);
  await C.refreshAssets();
  return { c, mint, was: 0n };
}

// ---- the floor coin
const F = await makeCoin("Floor Relay", "FLRR", "floor", "A rising floor coin made through the relay on devnet.");
const { c, mint } = F;
let { s } = await chain(c);
let row = await rowWhen(mint, (x) => x.rewards === "floor");
log("floor coin made through the relay:", short(mint), "| kind", s.rewards?.kind, "| fee", s.fee_bps, "bps | on the board as", row?.rewards, "| its floor there", JSON.stringify(row?.floor));
must(s.rewards?.kind === FLOOR && s.fee_bps === 150, "a floor coin on chain");
check(row?.rewards === "floor" && row?.floor?.held === "0" && row?.floor?.handIns === 0 && row?.feeBps === 150, "the board knows it as a floor coin");

// ---- trades through the relay feed the coin's pot
async function trade(x, label, pieces, book) {
  const evs = [];
  for (const p of pieces) {
    r = await sent(p.ix);
    evs.push(book(p, r.logs));
  }
  ({ s } = await chain(x.c));
  const reward = sum(evs.map((ev) => ev.reward ?? 0n));
  log(`${label}: ${evs.length} piece(s) | fee`, sum(evs.map((ev) => ev.fee)), "| to the pot", reward, "| pot now", sol(s.rewards.held));
  check(evs.every((ev) => ev.reward === rewardsPart(ev.fee, 150)) && s.rewards.held - x.was === reward, `${label}'s 0.7% in the pot`);
  x.was = s.rewards.held;
}
const buy = async (x, label, amount) =>
  trade(x, label, await C.buyInPieces({ c: x.c, curve: tradingAt((await chain(x.c)).s, (await clock()) - 2), amount, relayer }), (p, logs) => C.bought(p, logs, x.mint));
const sell = async (x, label, amount) =>
  trade(x, label, await C.sellInPieces({ c: x.c, curve: tradingAt((await chain(x.c)).s, await clock()), amount, relayer }), (p, logs) => C.sold(p, logs));
await buy(F, "buy", BUY);
await sell(F, "sell of all of it", C.balance(mint));
await buy(F, "buy again", (BUY * 4n) / 5n);
await sell(F, "sell of half", C.balance(mint) / 2n);
row = await rowWhen(mint, (x) => x.floor?.held === String(F.was));
log("the board's floor:", row?.floor?.held, "| the chain's:", F.was);
check(row?.floor?.held === String(F.was), "the board adds up the trades' floor");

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
  F.was = after.floor.held;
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
await buy(F, "buy after the hand in", BUY / 2n);
await handIn("hand in of all the rest", C.balance(mint));
must(C.balance(mint) === 0n, "nothing of the coin left in her ring");

// ---- a loans coin: its 0.7% fills a pot that lends 98% of a holder's share of it, their coins locked till it's paid
// back
const L = await makeCoin("Loans Relay", "LNSR", "loans", "A loans coin made through the relay on devnet.");
({ s } = await chain(L.c));
row = await rowWhen(L.mint, (x) => x.rewards === "loans");
log("loans coin made through the relay:", short(L.mint), "| kind", s.rewards?.kind, "| fee", s.fee_bps, "bps | on the board as", row?.rewards, "| its loans there", JSON.stringify(row?.loans));
must(s.rewards?.kind === LOANS && s.fee_bps === 150, "a loans coin on chain");
check(row?.rewards === "loans" && row?.loans?.pot === "0" && row?.loans?.made === 0 && row?.feeBps === 150, "the board knows it as a loans coin");
await buy(L, "buy", BUY);
await sell(L, "sell of all of it", C.balance(L.mint));
await buy(L, "buy again", BUY);

const [rent, send0] = await Promise.all([loanRent(client), relayCost(client)]);
const bytesOf = async (sig) => Buffer.from((await rpc.getTransaction(sig, { encoding: "base64", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send()).transaction[0], "base64").length;
// key's loan acct, null once it's closed
async function loanOf(key) {
  const v = (await rpc.getAccountInfo(await loanAddress(L.mint, key), { encoding: "base64", commitment: "confirmed" }).send()).value;
  return v && { ...readLoan(Buffer.from(v.data[0], "base64")), lamports: BigInt(v.lamports) };
}
const loansAre = (row, x) => row?.loans?.pot === String(x.held) && row.loans.lent === String(x.paid) && row.loans.locked === String(x.staked) && row.loans.open === x.stakes && row.loans.made === x.claims;
// a loan's plan on about `amount` of her coins once its address holds what it needs, what's short sent there in one
// exit like the app does
async function funded(amount) {
  const plan = await settled(() => C.loanPlan({ c: L.c, amount }));
  if (plan.short) {
    const out = await settled(() => C.exitInPieces({ to: plan.address, amount: plan.short + send0, relayer }));
    must(out.length === 1, "a loan's SOL goes out in one exit");
    await sent(out[0].ix);
    C.exited(out[0]);
  }
  const ready = await C.loanPlan({ c: L.c, amount });
  must(ready.key === plan.key && ready.short === 0n, "the loan's address holds what it needs");
  return ready;
}
// a loan through the relay, its key signing, checked against the chain and the board
async function borrow(label, plan) {
  const before = await chain(L.c);
  const quote = quoteLoan(before.s.rewards, before.supply, plan.tokens);
  const p = await settled(() => C.borrowPiece({ c: L.c, plan, relayer, minOut: quote }));
  r = await keySent(p.ix, p.seed);
  check(!r.tx.transaction.message.accountKeys.includes(carol.address), `${label}: carol's wallet isn't in it`);
  const ev = C.borrowed(p, r.logs);
  const [after, acct] = await Promise.all([chain(L.c), loanOf(p.key)]);
  const [a, b] = [after.s.rewards, before.s.rewards];
  log(`${label}: tokens`, ev.tokens, "locked | lent", sol(ev.amount), "| relay fee", ev.fee, "| pot", sol(b.held), "->", sol(a.held), "| lent", sol(a.paid), "| locked", a.staked,
    "| its acct keeps", sol(acct?.lamports ?? 0n), "| cu", r.tx.meta.computeUnitsConsumed, "| bytes", await bytesOf(r.sig));
  must(ev.tokens === plan.tokens && ev.amount === quote && ev.fee === plan.relayFee, `${label} lent its quote`);
  must(a.held === b.held - quote && a.paid === b.paid + quote && a.staked === b.staked + plan.tokens && a.stakes === b.stakes + 1 && a.claims === b.claims + 1, `${label}'s books`);
  must(ev.pot === a.held && ev.lent === a.paid && ev.locked === a.staked, `${label}'s event`);
  must(acct?.key === p.key && acct.tokens === plan.tokens && acct.owed === quote && acct.lamports === rent, `${label}'s acct`);
  L.was = a.held;
  check(loansAre(await rowWhen(L.mint, (x) => x.loans?.made === a.claims), a), `${label}: the board's loans`);
  return C.loans.get(p.key);
}
const repayIxOf = (loan, pay, relayFee = send0 + 5_000n) => C.repayIx(L.c, loan, pay, { relayer, relayFee });
// a loan paid back through the relay, its key signing: what it lent goes back in the pot, its coins and the acct's
// SOL back in the ring
async function repay(label, loan) {
  const [before, acct] = await Promise.all([chain(L.c), loanOf(loan.key)]);
  const pay = await settled(() => C.repayment(L.c, loan, relayer));
  r = await keySent(await repayIxOf(loan, pay), C.seedOf(loan));
  check(!r.tx.transaction.message.accountKeys.includes(carol.address), `${label}: carol's wallet isn't in it`);
  const ev = repaidEvent(r.logs);
  C.repaid(loan, pay, ev, r.sig);
  const after = await chain(L.c);
  const [a, b] = [after.s.rewards, before.s.rewards];
  log(`${label}: paid`, sol(ev.amount), "| tokens", ev.tokens, "back w/", sol(ev.back), "of its acct's SOL | relay fee", ev.fee, "| pot", sol(b.held), "->", sol(a.held), "| lent", sol(a.paid),
    "| cu", r.tx.meta.computeUnitsConsumed, "| bytes", await bytesOf(r.sig));
  must(ev.amount === loan.owed && ev.tokens === loan.tokens && ev.back === acct.lamports - ev.fee && !(await loanOf(loan.key)), `${label} paid what it owed, the loan's closed`);
  must(a.held === b.held + loan.owed && a.paid === b.paid - loan.owed && a.staked === b.staked - loan.tokens && a.stakes === b.stakes - 1 && a.claims === b.claims, `${label}'s books`);
  L.was = a.held;
  check(loansAre(await rowWhen(L.mint, (x) => x.loans?.open === a.stakes), a), `${label}: the board's loans`);
}

// ---- a loan on half her coins
const one = await borrow("loan on half", await funded(C.balance(L.mint) / 2n));

// ---- the relay's refusals on the next loan's address once it's funded, its own checks first, then the program's in
// the relay's words
const plan = await funded(C.balance(L.mint));
const now = await chain(L.c);
const q2 = quoteLoan(now.s.rewards, now.supply, plan.tokens);
const piece = (o = {}) => settled(() => C.borrowPiece({ c: L.c, plan: { ...plan, ...o.plan }, relayer, minOut: o.minOut ?? q2 }));
let b = await piece({ minOut: q2 + 1n });
const slipL = await refused("a borrow asking more than the pot lends", await keyRelay(b.ix, b.seed), "Slippage");
log("  its words:", slipL.error);
b = await piece({ plan: { tokens: 1n }, minOut: 0n });
const dustL = await refused("a borrow on dust", await keyRelay(b.ix, b.seed), "TooSmall");
log("  its words:", dustL.error);
b = await piece({ plan: { relayFee: plan.relayFee - 1n } });
await refused("a borrow whose relay fee is short", await keyRelay(b.ix, b.seed), "The relay fee doesn't cover the network fees.");
b = await piece();
await refused("a borrow its key didn't sign", await relay(b.ix), "Bad signature.");
await refused("a borrow signed by another key", await keyRelay(b.ix, randomBytes(32)), "The key's signature doesn't match.");
const thief = randomBytes(32);
const thiefKey = (await createKeyPairSignerFromPrivateKeyBytes(thief)).address;
const stolen = { ...b.ix, accounts: b.ix.accounts.map((a, i) => (i === 5 ? { ...a, address: thiefKey } : a)) };
await refused("someone else's key on her loan's address", await keyRelay(stolen, thief), "ConstraintSeeds");
let pay = await settled(() => C.withdrawal({ asset: SOL_MINT, amount: one.owed - 1n, to: L.c.solVault, payer: relayer, trade: { side: "repay", mint: L.mint, key: one.key } }));
const under = await refused("a repay of less than the loan", await keyRelay(await repayIxOf(one, pay), C.seedOf(one)), "BadPayment");
log("  its words:", under.error);
pay = await settled(() => C.repayment(L.c, one, relayer));
await refused("a repay signed by another key", await keyRelay(await repayIxOf(one, pay), randomBytes(32)), "The key's signature doesn't match.");
await refused("a repay whose relay fee is short", await keyRelay(await repayIxOf(one, pay, send0 + 4_999n), C.seedOf(one)), "The relay fee doesn't cover the network fees.");

// ---- the second loan, a buy while both are open (what a coin borrows only goes up), both paid back, her coins sold
const two = await borrow("loan on the rest", plan);
const was = await chain(L.c);
await buy(L, "buy with both loans open", BUY / 2n);
const lends = (x) => quoteLoan(x.s.rewards, x.supply, x.supply / 100n);
check(lends(await chain(L.c)) >= lends(was), "what a coin borrows went up with the buy");
const kept = C.balance(L.mint);
await repay("first loan paid back", one);
await repay("second loan paid back", two);
must(C.balance(L.mint) === kept + one.tokens + two.tokens, "all her coins are back in her ring");
await sell(L, "sell of all of it", C.balance(L.mint));

// ---- her record rebuilt on another device from the served history: same notes, the hand ins among her trades, both
// loans paid back
const loansOn = (w) => [...w.loans.values()].filter((l) => l.mint === L.mint);
let R;
for (let i = 0; i < 30; i++) {
  if (i) await pause(1_000);
  R = await RingWallet.fromSignature(client, signature);
  await R.scan(await served());
  if (R.trades.filter((t) => t.mint === mint && t.handIn).length >= handIns && loansOn(R).filter((l) => l.ended).length >= 2) break;
}
const noteKey = (u) => [u.key, u.id, u.asset, u.amount, Buffer.from(u.blinding).toString("hex"), u.spent].join(":");
const same = JSON.stringify(C.utxos.map(noteKey).sort()) === JSON.stringify(R.utxos.map(noteKey).sort());
const mine = R.trades.filter((t) => t.mint === mint);
log("rebuilt from the served history | same as her own record:", same, "| her trades:", mine.map((t) => (t.handIn ? "hand in" : t.buy ? "buy" : "sell")).join(", "),
  "| her loans:", loansOn(R).map((l) => `${sol(l.owed)} ${l.ended ? "paid back" : "open"}`).join(", "));
check(same, "the rebuilt record is hers");
check(mine.filter((t) => t.handIn).length === handIns && mine.filter((t) => t.handIn).every((t) => !t.buy && t.fee === "0"), "her hand ins are in her served trades");
check(loansOn(R).length === 2 && loansOn(R).every((l) => l.ended && C.loans.get(l.key)?.owed === l.owed), "her loans and their repays are in her served record");

// ---- her SOL out, the relayer's books, both coins closed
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
const closed = [];
for (const x of [F, L]) {
  const shut = await send([await closeCurveIx({ authority: deployer.address, mint: x.mint, to: deployer.address })], [deployer]);
  closed.push(closedEvent((await rpc.getTransaction(shut.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send())?.meta?.logMessages ?? []));
}
let onBoard = true;
for (let i = 0; i < 30 && onBoard; i++) {
  if (i) await pause(1_000);
  onBoard = (await api("/api/curve/coins")).coins.some((x) => x.mint === F.mint || x.mint === L.mint);
}
const end = await balance(deployer.address);
log("closed both coins: their accounts paid", sol(sum(closed.map((e) => e?.sol ?? 0n))), "SOL | on the board:", onBoard);
log("relayed", relayed.length, "transactions; the relayer's balance change across them:", net, "| devnet SOL spent:", sol(start - end), "| deployer has", sol(end));
check(closed.every(Boolean) && !onBoard, "the closed coins are off the board");
check(net >= 0n, "the relayer never paid for anyone");
process.exit(failed ? 1 : 0);
