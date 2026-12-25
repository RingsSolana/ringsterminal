// local end-to-end run of the curve as a ring, against Helius's local stack (zolana dev start). fresh keys every run,
// nothing here touches devnet or mainent. the relayer gets paid back by the creation, every trade and the exits. alice
// also buys and sells in pieces w/ notes of older keys (one sell piece fails on purpose, then gets retried) and moves
// those notes in, a stranger sends the pool's boost for its five minutes, then alice rebuilds her record from chain and
// exits out of it.
//   with the stack up and the program loaded at CURVE (eg node scripts/curve-local-deploy.mjs <program id> <.so path>):
//   node scripts/curve-ring-local-e2e.mjs   (CURVE_ID=<program id> when it isn't the live id)
import { createHash, randomBytes } from "node:crypto";
import {
  AccountRole,
  address,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  lamports,
  signBytes,
  signTransaction,
} from "@solana/kit";
import { SHIELDED_POOL_PROGRAM_ID, SOL_MINT, ShieldedKeypair, buildDepositTransaction, createSprClient } from "@heliuslabs/spr";
import { compileUnsignedTransaction } from "@heliuslabs/spr/internal";
import { getCreateSplInterfaceInstructionAsync } from "@heliuslabs/spr/instructions";
import {
  BOOST_SECONDS, BOOST_SOL, CURVE, KEY_MESSAGE, OWNER, POOL_TOKENS, RING_CONFIG, RingWallet, TOTAL_SUPPLY,
  afterBoost, boostEvents, boostIx, buyIx, closeCurveIx, createCost, createIx, createdEvent, curveAccounts, curveHistory, disc, exitIx, mainPoolSol, marketCap, quoteBoost, quoteBuy,
  readCurve, relayCost, sellIx, setRelayerIx, tradeEvent, u64, u8,
} from "./curve-ring.mjs";
import { fund } from "./curve-fund.mjs";
import { olderWallet } from "./curve-older-notes.mjs";

const SYSTEM = address("11111111111111111111111111111111");
const LOADER = address("BPFLoaderUpgradeab1e11111111111111111111111");
const CLOCK = address("SysvarC1ock11111111111111111111111111111111");
const PROTOCOL_CONFIG = address("EienwBSpsbAetT3RAAMzVA9rB5RHgCF7yTH7FFST6AK5");
const CU = 1_400_000;
const SOL = 1_000_000_000n;
const enc = getAddressEncoder();

const log = (...a) => console.log(...a);
const sol = (l) => (Number(l) / 1e9).toFixed(9);
// refused() hushes the failure logs of its own sends. a QUIET set in the shell hushes them too, untill the first
// refusal is over
let hushed = !!process.env.QUIET;

const client = await createSprClient({ proverUrl: "http://localhost:3001" });
const rpc = client.solanaRpc;
const raw = async (method, params) => {
  const r = await fetch("http://127.0.0.1:8899", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
};

async function send(instructions, signers, opts) {
  const lifetime = (await rpc.getLatestBlockhash().send()).value;
  const tx = compileUnsignedTransaction({ feePayer: signers[0].address, lifetime, instructions, setupInstructions: [], computeUnitLimit: CU });
  return submit(await signTransaction(signers.map((s) => s.keyPair), tx), opts);
}

// a tx the SDK built, signed and sent like the rest
async function sendBuilt(tx, signers) {
  return submit(await signTransaction(signers.map((s) => s.keyPair), tx));
}

async function submit(signed, { quiet = false } = {}) {
  const sig = getSignatureFromTransaction(signed);
  await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", skipPreflight: true }).send();
  for (let i = 0; i < 60; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
      const t = await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
      const keys = t?.transaction?.message?.accountKeys ?? [];
      if (st.err) {
        const e = new Error(`failed: ${JSON.stringify(st.err, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
        e.sig = sig;
        e.logs = t?.meta?.logMessages ?? [];
        e.payer = BigInt(t?.meta?.postBalances?.[0] ?? 0) - BigInt(t?.meta?.preBalances?.[0] ?? 0);
        if (!hushed && !quiet) log(e.logs.slice(-25).join("\n"));
        throw e;
      }
      await client.confirmTransaction(sig);
      const payer = BigInt(t?.meta?.postBalances?.[0] ?? 0) - BigInt(t?.meta?.preBalances?.[0] ?? 0);
      return { sig, slot: st.slot, cu: t?.meta?.computeUnitsConsumed, size: signed.messageBytes.length, logs: t?.meta?.logMessages ?? [], keys, signers: Number(t?.transaction?.message?.header?.numRequiredSignatures ?? 0), payer };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`not confirmed: ${sig}`);
}

async function airdrop(to, amount) {
  const sig = await rpc.requestAirdrop(to, lamports(BigInt(amount) * SOL)).send();
  for (let i = 0; i < 40; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.confirmationStatus) return;
    await new Promise((r) => setTimeout(r, 300));
  }
}

// the local loader leaves the program w/o an upgrade authority, so give it one (surfpool cheat code, local only).
// program acct: u32 tag + programdata address at bytes 4..36. programdata: u32 tag, u64 slot, then the authority as
// an Option (tag at byte 12, pubkey from 13)
async function setUpgradeAuthority(program, authority) {
  const p = await raw("getAccountInfo", [program, { encoding: "base64" }]);
  const programData = getBase58Decoder().decode(Buffer.from(p.value.data[0], "base64").subarray(4, 36));
  const pd = await raw("getAccountInfo", [programData, { encoding: "base64" }]);
  const d = Buffer.from(pd.value.data[0], "base64");
  d[12] = 1;
  Buffer.from(enc.encode(authority)).copy(d, 13);
  await raw("surfnet_setAccount", [programData, { lamports: pd.value.lamports, data: d.toString("hex"), owner: LOADER, executable: false }]);
  return programData;
}

let burned = 0n; // by the boosts below

async function books(c) {
  const s = readCurve(Buffer.from((await rpc.getAccountInfo(c.curve, { encoding: "base64" }).send()).value.data[0], "base64"));
  const vault = BigInt((await rpc.getBalance(c.solVault).send()).value);
  const rent = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
  const tv = BigInt((await rpc.getTokenAccountBalance(c.tokenVault).send()).value.amount);
  const supply = BigInt((await rpc.getTokenSupply(c.mint).send()).value.amount);
  const ok = vault === rent + s.sol_reserve + s.fees_owed
    && tv === (s.bonded ? s.pool_tokens : POOL_TOKENS + s.tokens_for_sale)
    && supply === TOTAL_SUPPLY - burned;
  return { ok, s, vault, tokens: tv, supply };
}

// ---- setup: a relayer pays every tx; the authority is the program's upgrade authority
const relayer = await generateKeyPairSigner();
const authority = await generateKeyPairSigner();
await airdrop(relayer.address, 300);
const programData = await setUpgradeAuthority(CURVE, authority.address);
log("relayer funded; upgrade authority set");

let r;
const existing = (await rpc.getAccountInfo(RING_CONFIG, { encoding: "base64" }).send()).value;
if (!existing) r = await send(
  [{
    programAddress: CURVE,
    accounts: [
      { address: relayer.address, role: AccountRole.WRITABLE_SIGNER },
      { address: authority.address, role: AccountRole.READONLY_SIGNER },
      { address: CURVE, role: AccountRole.READONLY },
      { address: programData, role: AccountRole.READONLY },
      { address: PROTOCOL_CONFIG, role: AccountRole.READONLY },
      { address: RING_CONFIG, role: AccountRole.WRITABLE },
      { address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
    ],
    data: disc("init_ring"),
  }],
  [relayer, authority],
);
const ring = Buffer.from((await rpc.getAccountInfo(RING_CONFIG, { encoding: "base64" }).send()).value.data[0], "base64");
log(existing ? "ring already there" : `ring created, cu ${r.cu}`, "| config", ring.length, "bytes, activated", ring.at(-2), "paused", ring.at(-3));
r = await send([await setRelayerIx({ payer: relayer.address, authority: authority.address, relayer: relayer.address })], [relayer, authority]);
log("relayer named in the config");

// amount from wallet into w's ring, the way the site does it
const into = (w, wallet, amount) =>
  fund(w, { wallet: wallet.address, amount, relayer: relayer.address, deposit: (tx) => sendBuilt(tx, [wallet]), relay: (ix) => send([ix], [relayer]) });

// ---- entry: alice's wallet puts 3 SOL in the ring. the deposit into the pool is the one step that shows her wallet
const alice = await generateKeyPairSigner();
await airdrop(alice.address, 5);
const aliceSignature = () => signBytes(alice.keyPair.privateKey, new TextEncoder().encode(KEY_MESSAGE));
const A = await RingWallet.fromSignature(client, await aliceSignature());
const opened = await curveHistory(rpc);
await A.scan(opened); // scanned before first use, as the app does on open
r = await into(A, alice, 3n * SOL);
log("alice put 3 SOL in: cu", r.cu, "| ring balance", sol(A.balance(SOL_MINT)), "| relayer's balance change", r.payer, "| her wallet in the top-up:", r.keys.includes(alice.address));

// ---- a coin paid for out of alice's ring SOL: the relayer opens and signs everything and gets paid back
const mintKey = await generateKeyPairSigner();
const c = await curveAccounts(mintKey.address);
const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
const cost = await createCost(client);
let pay = await A.withdrawal({ asset: SOL_MINT, amount: cost + rent0, to: c.solVault, payer: relayer.address });
r = await send(
  [
    await createIx(c, relayer.address, pay, { name: "Ring Test", symbol: "RTEST", uri: "https://rings.run/t.json" }),
    await getCreateSplInterfaceInstructionAsync({ authority: relayer, mint: c.mint }),
  ],
  [relayer, mintKey],
);
A.settle(pay.spends, pay.rest);
await A.refreshAssets();
log("anonymous creation: cu", r.cu, "| relayer's balance change", r.payer, "| alice's wallet in it:", r.keys.includes(alice.address));
const made = createdEvent(r.logs);
const startCap = marketCap((await books(c)).s);
if (made?.marketCap !== startCap) throw new Error(`the creation logged ${made?.marketCap} as its start, the curve is at ${startCap}`);
log("  starts at a", sol(made.marketCap), "SOL market cap, as logged");

// w's payment for a buy of amount lamports or a sell of amount tokens, w/ its terms signed
const buyPay = async (w, amount) =>
  w.withdrawal({ asset: SOL_MINT, amount, to: c.solVault, payer: relayer.address, trade: { side: "buy", mint: c.mint, relayFee: await relayCost(client) } });
const sellPay = async (w, amount) =>
  w.withdrawal({ asset: c.mint, amount, to: c.tokenVault, payer: relayer.address, mint: c.mint, trade: { side: "sell", mint: c.mint, relayFee: await relayCost(client) } });
// what a trade gave w besides its change: a note of its ring's key, named by the payment
const outOf = (w, pay, what, asset, amount) => ({ key: pay.rest.key, id: w.payKey(what, pay.spends), asset, amount, blinding: w.blinding(w.payKey(what, pay.spends)) });

// ---- anonymous buy: 1 SOL from alice's ring balance, only the relayer signs
let before = await books(c);
pay = await buyPay(A, SOL);
log("buy payment proved:", pay.data.length, "bytes,", pay.accounts.length, "accounts");
let relayFee = pay.terms.relayFee;
const quoted = quoteBuy(before.s, SOL - relayFee).tokensOut;
r = await send([buyIx(c, client.tree, pay, { relayer: relayer.address })], [relayer]);
let ev = tradeEvent(r.logs);
A.settle(pay.spends, pay.rest, outOf(A, pay, "out", c.mint, ev.tokens));
let after = await books(c);
log("anonymous buy ok: cu", r.cu, "tx bytes", r.size, "signers", r.signers, "| tokens", ev.tokens, "| paid", sol(ev.sol), "| relay fee", ev.relayFee,
  "| relayer's balance change", r.payer, "| books ok", after.ok, "| quote matches:", ev.tokens === quoted);
log("  alice's wallet in the trade:", r.keys.includes(alice.address), "| ring SOL", sol(A.balance(SOL_MINT)), "| ring tokens", A.balance(c.mint));

// ---- anonymous sell: half the tokens back
before = after;
const half = A.balance(c.mint) / 2n;
pay = await sellPay(A, half);
r = await send([sellIx(c, client.tree, pay, { relayer: relayer.address })], [relayer]);
ev = tradeEvent(r.logs);
A.settle(pay.spends, pay.rest, outOf(A, pay, "out", SOL_MINT, ev.sol - ev.relayFee));
after = await books(c);
log("anonymous sell ok: cu", r.cu, "signers", r.signers, "| tokens in", ev.tokens, "| SOL out", sol(ev.sol - ev.relayFee), "| relayer's balance change", r.payer,
  "| books ok", after.ok);
log("  ring SOL", sol(A.balance(SOL_MINT)), "| ring tokens", A.balance(c.mint));

// ---- a top-up from the main pool: bob's Rings balance pays into the ring; the pool shows his account, not the amount
const bob = await generateKeyPairSigner();
const bobKey = ShieldedKeypair.generate();
await airdrop(bob.address, 2);
const topUpFee = await relayCost(client);
r = await sendBuilt(
  await buildDepositTransaction({ client, feePayer: bob.address, depositor: bob.address, recipient: bobKey.shieldedAddress(), asset: SOL_MINT, amount: SOL + topUpFee }),
  [bob],
);
const notes = await mainPoolSol(client, bobKey, r.slot);
if (notes.length !== 1) throw new Error(`bob's main-pool notes: ${notes.length}`);
const B = await RingWallet.create(client, randomBytes(32));
const top = await B.topUp({ owner: bobKey, notes, relayer: relayer.address, relayFee: topUpFee });
r = await send([await exitIx(relayer.address, top, { relayer: relayer.address })], [relayer]);
B.add(top.utxo);
const bobOwner = Buffer.from(bobKey.signingPublicKey().ed25519());
log("top-up from the main pool ok: cu", r.cu, "| ring note", sol(top.utxo.amount), "| relayer's balance change", r.payer,
  "| names bob's Rings account:", Buffer.from(top.data).includes(bobOwner), "| amount in it:", Buffer.from(top.data).includes(u64(top.utxo.amount)),
  "| bob's wallet in it:", r.keys.includes(bob.address));
pay = await buyPay(B, B.balance(SOL_MINT));
r = await send([buyIx(c, client.tree, pay, { relayer: relayer.address })], [relayer]);
ev = tradeEvent(r.logs);
B.settle(pay.spends, pay.rest, outOf(B, pay, "out", c.mint, ev.tokens));
log("bob's buy out of it ok: cu", r.cu, "| tokens", ev.tokens, "| relayer's balance change", r.payer, "| books ok", (await books(c)).ok,
  "| names bob's Rings account:", Buffer.from(pay.data).includes(bobOwner), "| bob's wallet in it:", r.keys.includes(bob.address));

// ---- refused: each has to fail w/ its error or the run stops.
// nb: "curve unchanged" (vault + tokens) is printed, not asserted
async function refused(label, build, want) {
  const pre = await books(c);
  hushed = true;
  try {
    await build();
    throw new Error(`${label}: went through`);
  } catch (err) {
    if (!err.logs) throw err;
    const hit = err.logs.find((l) => l.includes(want));
    const post = await books(c);
    log(`refused ${label}: ${hit ? (want.includes(" ") ? hit : want) : "OTHER: " + err.logs.slice(-3).join(" | ")} | curve unchanged ${post.vault === pre.vault && post.tokens === pre.tokens}`);
    if (!hit) throw new Error(`${label}: refused for another reason`);
  } finally {
    hushed = false;
  }
}
const tenth = { asset: SOL_MINT, amount: SOL / 10n, payer: relayer.address };
const terms = (side, mint = c.mint) => ({ side, mint, relayFee: 10_000n });
await refused("payment to someone else", async () => {
  const p = await A.withdrawal({ ...tenth, to: relayer.address, trade: terms("buy") });
  await send([buyIx(c, client.tree, p, { relayer: relayer.address })], [relayer]);
}, "BadPayment");
await refused("buy under its minimum", async () => {
  await send([buyIx(c, client.tree, await buyPay(A, SOL / 10n), { minTokensOut: 10n ** 15n, relayer: relayer.address })], [relayer]);
}, "Slippage");
await refused("tokens paid into a buy", async () => {
  const p = await A.withdrawal({ asset: c.mint, amount: 1_000_000n, to: c.tokenVault, payer: relayer.address, mint: c.mint, trade: terms("buy") });
  await send([buyIx(c, client.tree, p, { relayer: relayer.address })], [relayer]);
}, "TokensStayInRing");
await refused("SOL paid into a sell", async () => {
  const p = await A.withdrawal({ ...tenth, to: c.solVault, trade: terms("sell") });
  await send([sellIx(c, client.tree, p, { relayer: relayer.address })], [relayer]);
}, "BadPayment");

// ---- the relayer turns on alice: other terms than her payment signed, then the hash in it changed to match them
const thief = await RingWallet.create(client, randomBytes(32));
const hashOf = (side, t) =>
  createHash("sha256")
    .update(Buffer.concat([`rings-curve/${side}`, enc.encode(c.mint), enc.encode(client.tree), u64(t.relayFee), t.to, ...(t.refund ? [u8(1), t.refund] : [u8(0)])].map((b) => Buffer.from(b))))
    .digest();
for (const [side, ix, payment] of [["buy", buyIx, () => buyPay(A, SOL / 10n)], ["sell", sellIx, () => sellPay(A, 1_000_000_000n)]]) {
  const p = await payment();
  const mine = () => thief.recipientBytes(thief.take());
  for (const [what, changed] of [
    [side === "buy" ? "the tokens" : "the SOL", { to: mine() }],
    ...(side === "buy" ? [["the refund", { refund: mine() }]] : []),
    ["a bigger relay fee", { relayFee: p.terms.relayFee + 1n }],
  ]) {
    await refused(`a ${side} sent with ${what} to the relayer`, () => send([ix(c, client.tree, p, { relayer: relayer.address, ...changed })], [relayer]), "TermsNotSigned");
    const data = Buffer.from(p.data);
    const at = data.indexOf(hashOf(side, p.terms));
    if (at < 0) throw new Error("the payment doesn't hold the hash of its terms");
    hashOf(side, { ...p.terms, ...changed }).copy(data, at);
    await refused("  and the signed hash changed to match", () => send([ix(c, client.tree, { ...p, data }, { relayer: relayer.address, ...changed })], [relayer]), `${SHIELDED_POOL_PROGRAM_ID} failed`);
  }
}
await refused("a buy whose payment signs nothing", async () => {
  const p = await A.withdrawal({ ...tenth, to: c.solVault });
  const [to, refund] = [A.recipientBytes(A.payKey("out", p.spends)), A.recipientBytes(A.payKey("refund", p.spends))];
  await send([buyIx(c, client.tree, p, { relayer: relayer.address, relayFee: 10_000n, to, refund })], [relayer]);
}, "TermsNotSigned");
await refused("the old call for a wallet's own deposit", async () => {
  await send([{ programAddress: CURVE, accounts: [{ address: SHIELDED_POOL_PROGRAM_ID, role: AccountRole.READONLY }], data: Buffer.concat([disc("enter"), Buffer.from([1, 0, 0, 0, 18])]) }], [relayer]);
}, "InstructionFallbackNotFound");
log("  ring SOL still", sol(A.balance(SOL_MINT)), "| ring tokens still", A.balance(c.mint));

const sendAll = (pieces) => Promise.all(pieces.map((p) => send([p.ix], [relayer])));
const secs = (t) => ((Date.now() - t) / 1000).toFixed(1);
const sum = (xs) => xs.reduce((s, x) => s + x, 0n);
// a sell of everything empties its notes; a smaller piece leaves change and gets cut to 3 significant figures (sellPlan)
const emptied = (p) => p.pay.rest.amount === 0n;
const cut = (p) => p.pay.rest.amount > 0n && String(p.tokens).replace(/0+$/, "").length <= 3;

// ---- what a ring may hold from the site's first page: SOL and tokens in notes of older keys
const O = olderWallet(A);
for (const amount of [SOL / 2n, SOL / 4n]) await into(O, alice, amount);
for (const p of await O.buyInPieces({ c, curve: (await books(c)).s, amount: SOL / 10n, relayer: relayer.address })) O.bought(p, (await send([p.ix], [relayer])).logs, c.mint);
for (const x of O.utxos) if (!x.spent) A.add(x);
const sets = (w, asset) => w.holdings(asset).map((h) => `${h.list[0].key === OWNER ? "own" : "older"} ${h.list.length} x ${asset === SOL_MINT ? sol(h.total) : h.total}`).join(", ");
log("alice's ring with notes of older keys: SOL", sets(A, SOL_MINT), "| tokens", sets(A, c.mint));

// ---- a buy bigger than one payment can make: a buy per piece, proved and sent together
let t0 = Date.now();
let pieces = await A.buyInPieces({ c, curve: (await books(c)).s, amount: A.holdings(SOL_MINT)[0].total + SOL / 5n, relayer: relayer.address });
let landed = await sendAll(pieces);
let took = secs(t0);
let evs = pieces.map((p, i) => A.bought(p, landed[i].logs, c.mint));
log("buy in pieces ok:", pieces.map((p) => sol(p.spend + p.relayFee)).join(" + "), "SOL in", took, "s | tokens", sum(evs.map((x) => x.tokens)),
  "| each above its minimum:", evs.every((x, i) => x.tokens >= pieces[i].minTokensOut), "| relayer's balance change", sum(landed.map((x) => x.payer)),
  "| books ok", (await books(c)).ok, "| alice's wallet in them:", landed.some((x) => x.keys.includes(alice.address)));

if (pieces.length < 2) throw new Error("that buy went out in one piece");

// ---- the SOL one payment can't reach gets moved in, each move paying its own fee; then one payment can spend it all
const strays = A.strays(await relayCost(client));
const unmoved = A.balance(SOL_MINT);
for (const set of strays) {
  const p = await A.moveIn(set, { relayer: relayer.address });
  r = await send([p.ix], [relayer]);
  A.exited(p);
}
const moved = { one: A.holdings(SOL_MINT).length === 1, cost: unmoved - A.balance(SOL_MINT) === (await relayCost(client)) * BigInt(strays.length) };
log("moved in ok:", strays.length, "| SOL now", sets(A, SOL_MINT), "| cost a relay fee each:", moved.cost, "| the last one's cu", r.cu, "| relayer's balance change", r.payer);
if (!strays.length || !moved.one || !moved.cost) throw new Error("the ring's SOL isn't in one set");

// ---- the buy that bonds: more SOL than the curve needs, the rest comes back into the ring
const whale = await generateKeyPairSigner();
await airdrop(whale.address, 120);
const W = await RingWallet.create(client, randomBytes(32));
await into(W, whale, 100n * SOL);
before = await books(c);
pay = await buyPay(W, 95n * SOL);
relayFee = pay.terms.relayFee;
r = await send([buyIx(c, client.tree, pay, { relayer: relayer.address })], [relayer]);
ev = tradeEvent(r.logs);
const refund = 95n * SOL - relayFee - ev.sol;
const given = [outOf(W, pay, "out", c.mint, ev.tokens), outOf(W, pay, "refund", SOL_MINT, refund)];
W.settle(pay.spends, pay.rest, ...given);
after = await books(c);
log("bonding buy ok: cu", r.cu, "| bonded", after.s.bonded, "| tokens", ev.tokens, "= all left", ev.tokens === before.s.tokens_for_sale,
  "| charged", sol(ev.sol), "| refund", sol(refund), "| 95 SOL accounted", after.vault - before.vault + refund + relayFee === 95n * SOL,
  "| relayer's balance change", r.payer, "| books ok", after.ok);
log("  market cap", sol(ev.marketCap), "SOL | whale ring SOL", sol(W.balance(SOL_MINT)));
log("  indexed: tokens", await W.indexed(given[0]), "| refund", await W.indexed(given[1]));

// ---- the boost: a stranger sends it, the clock decides what it buys and burns, no SOL moves
const stranger = await generateKeyPairSigner();
await airdrop(stranger.address, 1);
const boosts = [];
async function boost() {
  const pre = await books(c);
  const b = await send([boostIx(c)], [stranger]);
  const [bev] = boostEvents(b.logs);
  burned += bev.burned;
  const post = await books(c);
  const due = quoteBoost(pre.s, pre.supply, Number(bev.time - pre.s.bonded_at));
  const left = afterBoost(pre.s, due);
  if (!post.ok || due.sol !== bev.sol || due.burned !== bev.burned || due.rest !== bev.rest || bev.supply !== post.supply || post.vault !== pre.vault
    || ["base_sol", "sol_reserve", "pool_tokens"].some((f) => post.s[f] !== left[f]) || bev.baseSol !== post.s.base_sol || bev.marketCap !== marketCap(post.s, post.supply)
    || post.s.fees_owed !== pre.s.fees_owed + bev.rest) throw new Error(`a boost not as the client has it: ${JSON.stringify(bev, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  boosts.push({ ...bev, cu: b.cu, at: Number(bev.time - pre.s.bonded_at) });
  return bev;
}
// waits till secs after bonding by the chain's clock (Clock sysvar: unix_timestamp is the i64 at byte 32)
async function until(secs) {
  const from = (await books(c)).s.bonded_at;
  for (;;) {
    const clock = Buffer.from((await rpc.getAccountInfo(CLOCK, { encoding: "base64" }).send()).value.data[0], "base64");
    if (Number(clock.readBigInt64LE(32) - from) >= secs) return;
    await new Promise((done) => setTimeout(done, 1_000));
  }
}
await until(8);
let bev = await boost();
log("boost sent by a stranger ok: cu", boosts[0].cu, "|", boosts[0].at, "s after bonding |", sol(bev.sol), "SOL of it spent, tokens burned", bev.burned, "| market cap", sol(bev.marketCap));

// ---- pool trades, paid from deposits the curve made (the refund and alice's sell proceeds)
pay = await buyPay(W, refund);
r = await send([buyIx(c, client.tree, pay, { relayer: relayer.address })], [relayer]);
ev = tradeEvent(r.logs);
W.settle(pay.spends, pay.rest, outOf(W, pay, "out", c.mint, ev.tokens));
log("pool buy from the refund ok: cu", r.cu, "| tokens", ev.tokens, "| relayer's balance change", r.payer, "| books ok", (await books(c)).ok);
await until(boosts.at(-1).at + 6);
await boost();
// the first piece asks a minimum no price gives: it fails on chain, the rest land, and a retry sells its notes
t0 = Date.now();
pieces = await A.sellInPieces({ c, curve: (await books(c)).s, amount: A.balance(c.mint), relayer: relayer.address });
if (pieces.length < 2) throw new Error("that sell went out in one piece");
const failing = pieces[0];
failing.ix = sellIx(c, client.tree, failing.pay, { minSolOut: 10n ** 18n, relayer: relayer.address });
const results = await Promise.allSettled(pieces.map((p, i) => send([p.ix], [relayer], { quiet: i === 0 })));
took = secs(t0);
const failure = results[0].reason;
if (!failure || results.slice(1).some((x) => x.status !== "fulfilled")) throw new Error(`pieces: ${results.map((x) => x.status).join(", ")}`);
const others = pieces.slice(1);
landed = results.slice(1).map((x) => x.value);
evs = others.map((p, i) => A.sold(p, landed[i].logs));
log("pool sell of all alice's tokens in pieces, the first failing on purpose:", landed.length, "of", pieces.length, "landed in", took, "s | each whole:",
  pieces.every(emptied), "| the first refused:",
  failure.logs.some((l) => l.includes("Slippage")) ? "Slippage" : failure.message, "| its notes still unspent:", failing.pay.spends.every((u) => !u.spent),
  "| it cost the relayer", -failure.payer, "lamports | SOL", sol(sum(evs.map((x) => x.sol - x.relayFee))),
  "| each above its minimum:", evs.every((x, i) => x.sol - x.relayFee >= others[i].minSolOut), "| relayer's balance change", sum(landed.map((x) => x.payer)),
  "| books ok", (await books(c)).ok);
t0 = Date.now();
pieces = await A.sellInPieces({ c, curve: (await books(c)).s, amount: sum(failing.pay.spends.map((u) => u.amount)), relayer: relayer.address });
landed = await sendAll(pieces);
took = secs(t0);
evs = pieces.map((p, i) => A.sold(p, landed[i].logs));
const withThem = (p) => failing.pay.spends.every((u) => p.pay.spends.includes(u));
log("retry ok:", pieces.length, "piece in", took, "s | spent the failed piece's notes:", pieces.length === 1 && withThem(pieces[0]), "| whole:", pieces.every(emptied),
  "| tokens left", A.balance(c.mint), "| relayer's balance change", sum(landed.map((x) => x.payer)), "| books ok", (await books(c)).ok);
if (!pieces.every(emptied) || A.balance(c.mint) !== 0n) throw new Error("a sell of everything left tokens");

// ---- the rest of the boost, then the pool w/o it: over, its rest owed to the platform, everyone can still sell
while (boosts.at(-1).rest === 0n) {
  await until(Math.min(BOOST_SECONDS, boosts.at(-1).at + 20));
  bev = await boost();
}
const total = (f) => boosts.reduce((s, b) => s + b[f], 0n);
after = await books(c);
log("boost over:", boosts.length, "sent by", boosts.at(-1).at, "s | spent", sol(total("sol")), "of", sol(BOOST_SOL), "| burned", (Number((burned * 10_000n) / TOTAL_SUPPLY) / 100).toFixed(2) + "% of the supply",
  "| the platform's part", sol(bev.rest), "| market cap", sol(bev.marketCap), "| books ok", after.ok);
if (total("sol") !== BOOST_SOL) throw new Error("the boost didn't spend all of it");
await refused("a boost once it is over", () => send([boostIx(c)], [stranger]), "NothingToBoost");
evs = [];
for (const [part, right] of [[2n, cut], [1n, emptied]]) {
  pieces = await W.sellInPieces({ c, curve: (await books(c)).s, amount: W.balance(c.mint) / part, relayer: relayer.address });
  if (!pieces.every(right)) throw new Error(part === 1n ? "a sell of everything left tokens" : "a sell of half isn't cut");
  landed = await sendAll(pieces);
  evs.push(...pieces.map((p, i) => W.sold(p, landed[i].logs)));
}
before = after;
after = await books(c);
const held = after.supply - after.tokens;
log("the whale sells half, cut, then the rest, whole:", W.balance(c.mint) === 0n, "|", sol(sum(evs.map((x) => x.sol))), "SOL | tokens still out", held, "| SOL left in the pool", sol(after.s.sol_reserve), "| books ok", after.ok);

// ---- recovery: just alice's wallet signature and the curve's history
t0 = Date.now();
const history = await curveHistory(rpc);
const R = await RingWallet.fromSignature(client, await aliceSignature());
const found = await R.scan(history);
const noteKey = (u) => [u.key, u.id, u.asset, u.amount, Buffer.from(u.blinding).toString("hex"), u.spent].join(":");
// what the older wallet spent itself, A never held
const theirs = O.utxos.filter((u) => u.spent && !A.known(u));
const same = JSON.stringify([...A.utxos, ...theirs].map(noteKey).sort()) === JSON.stringify(R.utxos.map(noteKey).sort());
log("recovery ok:", history.length, "curve transactions read and matched in", secs(t0), "s | keys", found.keys, "| notes", found.notes, `(${found.unspent} unspent)`,
  "| unreadable pool calls", found.unread, "| same as alice's own record:", same);
if (!same) throw new Error("the rebuilt record differs from alice's own");

// ---- a device open since before her first entry reads on as the history grows, and ends at the same record
const L = await RingWallet.fromSignature(client, await aliceSignature());
await L.scan(history.slice(0, opened.length));
for (let i = opened.length; i < history.length; i += 3) await L.read(history.slice(i, i + 3));
const onward = JSON.stringify(L.utxos.map(noteKey).sort()) === JSON.stringify(R.utxos.map(noteKey).sort()) && L.next === R.next;
log("a device open all along read on:", history.length - opened.length, "transactions in threes | same as the rebuilt record:", onward);
if (!onward) throw new Error("reading on gives another record than the rebuild");

// ---- exit: all of alice's SOL out to a wallet that never touched the ring, from the rebuilt record
const fresh = await generateKeyPairSigner();
const out = R.balance(SOL_MINT);
pieces = await R.exitInPieces({ to: fresh.address, amount: out, relayer: relayer.address });
landed = await sendAll(pieces);
pieces.forEach((p) => R.exited(p));
const got = BigInt((await rpc.getBalance(fresh.address).send()).value);
log("exit ok:", pieces.length, "payment of", sum(pieces.map((p) => BigInt(p.pay.spends.length))), "notes | fresh wallet got", sol(got), "of", sol(out), "less relay fees:", got === out - sum(pieces.map((p) => p.relayFee)),
  "| relayer's balance change", sum(landed.map((x) => x.payer)), "| alice's wallet in them:", landed.some((x) => x.keys.includes(alice.address)),
  "| ring SOL left", sol(R.balance(SOL_MINT)));
log("final curve:", Object.fromEntries(Object.entries((await books(c)).s).map(([kk, v]) => [kk, String(v)])));

// ---- only the devnet build of the program can end a coin; this full-size build has no close_curve
const kept = await send([await closeCurveIx({ authority: authority.address, mint: c.mint, to: authority.address })], [relayer, authority], { quiet: true }).then(
  () => undefined,
  (e) => e,
);
const noClose = !!kept?.logs?.some((l) => l.includes("InstructionFallbackNotFound"));
log("a close refused by the full-size build:", noClose ? "InstructionFallbackNotFound" : `NOT AS EXPECTED: ${kept?.message ?? "it closed"}`);
if (!noClose) throw new Error("the full-size build closed a coin");
