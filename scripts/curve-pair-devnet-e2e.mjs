// USDC pair coins on devnet's rings_curve (the copy .env.devnet.local names), straight against Helius's devnet pool,
// indexer and prover and the Raydium pool the pair's settings name (curve-pair-devnet.mjs sets those). the member
// only ever pays and gets SOL; rewards, hand ins and a bonding buy's leftover stay USDC, and USDC leaves the ring for
// a wallet as USDC. the relayer is the one the config names, its key from .env.devnet.local. four coins:
//   floor    made w/ a first buy, a buy, a sell, the buy that bonds (leftover back in USDC), a hand in, boosts, sold
//            off, the platform's fees claimed
//   creator  made w/o a buy, a buy, refusals, the creator's claim, sold off
//   holders  made w/o a buy, a buy, a stake, a payout refused (nothing earned this hour), the unstake, sold off
//   loans    made w/o a buy, a buy, a sell, a loan in USDC and its repay (each w/ a refusal), sold off
// then USDC out to a fresh wallet and the SOL left back to the deployer. refusals are simulated, a miss fails the run.
// pair coins can't be closed, so their accts stay. a site on the same program (3101) may boost the floor coin too
//   node scripts/curve-pair-devnet-e2e.mjs
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountRole,
  createKeyPairSignerFromBytes,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  signTransaction,
} from "@solana/kit";
import { SOL_MINT, createSprClient } from "@heliuslabs/spr";
import { SignedTeePolicy } from "@heliuslabs/spr/client";
import { compileUnsignedTransaction } from "@heliuslabs/spr/internal";
import { getCreateSplInterfaceInstructionAsync } from "@heliuslabs/spr/instructions";
import { setting } from "./curve-devnet-id.mjs";
import {
  CONFIG, CURVE, LOADER, MAX_RELAY_FEE, NATIVE_MINT, OWNER, RATE_ONE, ROUTE, RingWallet, TOKEN, TOTAL_SUPPLY, WSOL, boostEvents, boostIx, buyIx, buyPairIx,
  claimCreatorPairIx, claimEvent, claimFeesPairIx, createAndBuyPairIx, createCost, createPairIx, createdEvent, curveAccounts, exitPairIxs, exitVault,
  handInPairIx, handedInEvent, keySignature, keySignedTx, loanAddress, openTokenAccountIx, pairAddress, pairedEvent, payoutChain, payoutPairIx, pda, quoteBuy,
  quoteHandIn, quoteBoost, quoteLoan, quoteSell, readConfig, readCurve, readPair, relayCost, repaidEvent, ringFetch, sellPairIx, stakeAddress, swappedEvent,
  tokenAccount, tradeEvent, u64, u8, unstakeEvent, unstakePairIx,
} from "./curve-ring.mjs";
import { inPair, minRateOf, pairsOn, poolRoute, quotePool, readPool } from "../src/lib/curve/pairs.mjs";
import { fund } from "./curve-fund.mjs";
import { heliusKey, transfer } from "./curve-e2e.mjs";

const { KEY, hide } = heliusKey({ logs: true });

const HOST = "https://devnet.helius-rpc.com";
const CU = 1_400_000;
const ENTRY = 200_000_000n;
const FIRST = 4_000_000n;
const BUY = 4_000_000n;
const SMALL = 3_000_000n;
// a pair loan counts in USDC units: this buy makes it a hundred or so, not one
const LOAN_BUY = 40_000_000n;
// what a swap may give under its quote, and a curve under its own (bps)
const SLIP = 100n;
// a tx w/ two sigs, what the relayer pays to send a key signed one
const KEY_SEND = 10_000n;
const BOOST_SECONDS = 300;
// the most alice's ring puts in the buy that bonds
const BOND_MAX = 50_000_000n;

const log = (...a) => console.log(...a.map(hide));
const sol = (l) => (Number(l) / 1e9).toFixed(9);
const usd = (u) => (Number(u) / 1e6).toFixed(6);
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const less = (v, bps) => (v * (10_000n - bps)) / 10_000n;
const enc = getAddressEncoder();
let failed = 0;
const check = (what, ok) => {
  if (!ok) {
    failed++;
    log("FAILED:", what);
  }
  return ok;
};

const client = await createSprClient({
  solanaRpcUrl: `${HOST}/?api-key=${KEY}`,
  indexerUrl: `${HOST}/v1/spr?api-key=${KEY}`,
  proverUrl: `${HOST}/v1/spr?api-key=${KEY}`,
  proofDataSource: "prover",
  proverTee: SignedTeePolicy.forNetwork("devnet"),
  fetch: ringFetch(),
});
const rpc = client.solanaRpc;
const signerOf = async (file) => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(file, "utf8"))));
const deployer = await signerOf(new URL("../../onchain/.keys/devnet-deployer.json", import.meta.url));
const siteKey = setting("RINGS_CURVE_RELAYER_KEY") && resolve(fileURLToPath(new URL("..", import.meta.url)), setting("RINGS_CURVE_RELAYER_KEY"));
const siteRelayer = siteKey && existsSync(siteKey) ? await signerOf(siteKey) : undefined;

async function compile(instructions, feePayer) {
  const lifetime = (await rpc.getLatestBlockhash().send()).value;
  return compileUnsignedTransaction({ feePayer, lifetime, instructions, setupInstructions: [], computeUnitLimit: CU });
}

const send = async (instructions, signers) => submit(await signTransaction(signers.map((s) => s.keyPair), await compile(instructions, signers[0].address)));
const sendBuilt = async (tx, signers) => submit(await signTransaction(signers.map((s) => s.keyPair), tx));

async function submit(signed) {
  const sig = getSignatureFromTransaction(signed);
  await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", skipPreflight: true }).send();
  for (let i = 0; i < 120; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
      const t = await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
      const payer = BigInt(t?.meta?.postBalances?.[0] ?? 0) - BigInt(t?.meta?.preBalances?.[0] ?? 0);
      if (st.err) {
        const e = new Error(`${sig} failed: ${JSON.stringify(st.err, (_, v) => (typeof v === "bigint" ? String(v) : v))}\n${(t?.meta?.logMessages ?? []).slice(-12).join("\n")}`);
        e.sig = sig;
        e.payer = payer;
        throw e;
      }
      await client.confirmTransaction(sig);
      return { sig, slot: st.slot, cu: t?.meta?.computeUnitsConsumed, size: signed.messageBytes.length, logs: t?.meta?.logMessages ?? [], payer };
    }
    await sleep(500);
  }
  throw new Error(`not confirmed: ${sig}`);
}

const simulated = async (signed) => {
  const r = await rpc.simulateTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", sigVerify: true, commitment: "confirmed" }).send();
  return { err: r.value.err, logs: r.value.logs ?? [] };
};
const simulate = async (instructions, signers) => simulated(await signTransaction(signers.map((s) => s.keyPair), await compile(instructions, signers[0].address)));

// a tx the key (seed) signs first and the relayer sends, compiled the way the server compiles it
async function keySigned(ix, seed, key) {
  const lifetime = (await rpc.getLatestBlockhash().send()).value;
  const tx = keySignedTx(ix, relayer.address, lifetime);
  return signTransaction([relayer.keyPair], { ...tx, signatures: { ...tx.signatures, [key]: keySignature(tx, seed) } });
}

async function refused(label, build, want) {
  let { err, logs } = await build();
  for (let i = 0; err === "BlockhashNotFound" && i < 5; i++) {
    await sleep(1_000);
    ({ err, logs } = await build());
  }
  const hit = !!err && logs.some((l) => l.includes(want));
  check(`refused ${label}`, hit);
  log(`refused ${label}: ${hit ? want : `NOT AS EXPECTED: ${JSON.stringify(err, (_, v) => (typeof v === "bigint" ? Number(v) : v))} ${logs.slice(-3).join(" | ")}`}`);
}

const balance = async (a) => BigInt((await rpc.getBalance(a, { commitment: "confirmed" }).send()).value);
const account = async (a) => (await rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send()).value;
const data = (a) => Buffer.from(a.data[0], "base64");
// a token acct's amount, 0 if it isn't there
const held = async (a) => {
  const v = await account(a);
  return v ? data(v).readBigUInt64LE(64) : 0n;
};

const program = await account(CURVE);
if (!program?.executable) throw new Error("rings_curve isn't on devnet at CURVE_ID");
const pair = pairsOn("devnet")[0];
const USDC = pair.mint;
const pairAt = await account(await pairAddress(USDC));
if (!pairAt) throw new Error("no USDC pair on this program yet: run curve-pair-devnet.mjs first");
const P = readPair(data(pairAt));
if (P.swapProgram !== pair.swap) throw new Error(`the pair swaps through ${P.swapProgram}, the app's list says ${pair.swap}`);
const named = readConfig(data(await account(CONFIG)));
const relayer = [siteRelayer, deployer].find((x) => x && x.address === named);
if (!relayer) throw new Error(`the config names ${short(named)}, whose key isn't here`);
const relayerUsdc = await tokenAccount(relayer.address, USDC);
const routeUsdc = await tokenAccount(ROUTE, USDC);
if (!(await account(relayerUsdc))) throw new Error("the relayer has no USDC acct: run curve-pair-devnet.mjs");

const start = await balance(deployer.address);
const startUsdc = await held(relayerUsdc);
log("program", CURVE, "| pair", pair.symbol, short(USDC), "through", short(P.swapProgram), "| relayer", short(relayer.address), relayer === deployer ? "= the deployer" : "= the site's",
  "| deployer has", sol(start), "SOL");
let relayed = 0n;
const sent = (r) => {
  relayed += r.payer;
  return r;
};

// ---- the pool: what amountIn going in gets (SOL on a buy, USDC on a sell) and the route that must give that, less SLIP
async function routeFor(c, buy, amountIn) {
  const p = await readPool(rpc, pair);
  const out = quotePool(p, buy ? NATIVE_MINT : USDC, amountIn);
  return { p, out, route: poolRoute(p, c, buy, minRateOf(out, amountIn, SLIP)) };
}
// lamports that get about usdc out of p, its fee on top (swap_base_input backwards)
function solFor(p, usdc) {
  const i = p.mints.indexOf(NATIVE_MINT);
  const net = (usdc * p.reserves[i]) / (p.reserves[1 - i] - usdc) + 1n;
  return (net * 1_000_000n) / (1_000_000n - p.feeRate) + 1n;
}
let pool = await readPool(rpc, pair);
log("pool", short(pair.pool), "| fee", Number(pool.feeRate) / 1e4, "% | 1 SOL ≈", usd(quotePool(pool, NATIVE_MINT, 1_000_000_000n)), "USDC at its depth,",
  Number(pool.reserves[pool.mints.indexOf(NATIVE_MINT)]) / 1e9, "SOL in it");

// ---- books: the SOL vault holds rent only, the pair vault reserve + fees + rewards, tokens are in the vault or the
// ring and none but burned ones are gone (anyone can send a boost, so more may be)
const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
async function books(c) {
  const s = readCurve(data(await account(c.curve)));
  const [vault, pairHeld, tokens, inRing, supply, routeLeft, wsol] = await Promise.all([
    balance(c.solVault), held(c.pair.vault), held(c.tokenVault), held(c.poolTokens),
    rpc.getTokenSupply(c.mint, { commitment: "confirmed" }).send().then((x) => BigInt(x.value.amount)),
    held(routeUsdc), account(WSOL),
  ]);
  const rewards = s.rewards?.held ?? 0n;
  const staked = s.rewards?.staked ?? 0n;
  const ok = vault === rent0
    && pairHeld === s.sol_reserve + s.fees_owed + rewards
    && tokens === (s.bonded ? s.pool_tokens : TOTAL_SUPPLY - s.curve_tokens + s.tokens_for_sale) + staked
    && supply === tokens + inRing && supply <= TOTAL_SUPPLY - (c.burned ?? 0n)
    && routeLeft === 0n && !wsol
    && s.pair?.mint === USDC;
  check(`books of ${c.symbol}`, ok);
  return { ok, s, pairHeld, supply };
}

// ---- a fresh curve fills w/ about this much USDC and the buy that bonds gets it from the pool. a pool too thin for
// that leaves the buy that bonds and the boosts out of the run, its last line says so
const shape = { base_sol: P.base, tokens_end: P.tokensEnd, curve_tokens: P.curveTokens, sol_reserve: 0n, tokens_for_sale: P.curveTokens, pool_tokens: 0n, bonded: false };
const fill = (quoteBuy({ ...shape, fee_bps: 150 }, 10n ** 15n).solIn * 105n) / 100n;
const bondAt = fill < pool.reserves[1 - pool.mints.indexOf(NATIVE_MINT)] ? solFor(pool, fill) : 0n;
const bonds = !!bondAt && bondAt <= BOND_MAX;
if (!bonds) log("the pool can't fill a curve now:", bondAt ? `${sol(bondAt)} SOL` : "nothing", "gets", usd(fill), "USDC, alice has", sol(BOND_MAX), "for it | no buy that bonds, no boosts");

// ---- alice's ring, filled from her wallet the way the site does it. the deployer covers it
const alice = await generateKeyPairSigner();
const A = await RingWallet.create(client, randomBytes(32));
await send([transfer(deployer, alice.address, ENTRY + (await relayCost(client)) + 5_000n)], [deployer]);
let r = await fund(A, { wallet: alice.address, amount: ENTRY, relayer: relayer.address, deposit: (tx) => sendBuilt(tx, [alice]), relay: (ix) => send([ix], [relayer]).then(sent) });
log("alice put", sol(ENTRY), "SOL in her ring:", r.sig);

const note = (id, asset, amount) => ({ key: OWNER, id, asset, amount, blinding: A.blinding(id) });
const outOf = (pay, asset, amount) => note(A.payKey("out", pay.spends), asset, amount);
const usdcIn = () => A.balance(USDC);

// ---- a pair coin out of alice's ring SOL. first: lamports of a first buy, swapped into USDC before it buys
const cost = await createCost(client, true);
async function make(name, symbol, rewards, first = 0n) {
  const m = await generateKeyPairSigner();
  const c = { ...(await curveAccounts(m.address, USDC)), symbol, burned: 0n };
  const uri = "https://rings.run/t.json";
  const creator = rewards === "creator";
  let q, pay, ixs;
  if (first) {
    q = await routeFor(c, true, first);
    const trade = { side: "create-buy-pair", mint: c.mint, relayFee: first, minRate: q.route.minRate, creator };
    pay = await A.withdrawal({ asset: SOL_MINT, amount: cost + rent0 + first, to: c.solVault, payer: relayer.address, trade });
    ixs = [await createAndBuyPairIx(c, relayer.address, client.tree, pay, { name, symbol, uri, rewards, route: q.route })];
  } else {
    const trade = creator ? { side: "create-pair", mint: c.mint, pairMint: USDC, creator } : undefined;
    pay = await A.withdrawal({ asset: SOL_MINT, amount: cost + rent0, to: c.solVault, payer: relayer.address, trade });
    ixs = [await createPairIx(c, relayer.address, pay, { name, symbol, uri, rewards }), await getCreateSplInterfaceInstructionAsync({ authority: relayer, mint: c.mint })];
  }
  const r = sent(await send(ixs, [relayer, m]));
  const ev = first ? tradeEvent(r.logs) : undefined;
  A.settle(pay.spends, pay.rest, ...(ev ? [outOf(pay, c.mint, ev.tokens)] : []));
  if (creator) A.creators.set(c.mint, { mint: c.mint, key: pay.terms.key, id: A.payKey("creator", pay.spends), claims: new Map() });
  await A.refreshAssets();
  const b = await books(c);
  const made = createdEvent(r.logs);
  const at = (P.base * TOTAL_SUPPLY) / (P.tokensEnd + P.curveTokens);
  check(`${symbol}'s Paired event`, pairedEvent(r.logs)?.pair === USDC);
  check(`${symbol}'s start`, made?.marketCap === at);
  check(`${symbol}: the relayer paid back exactly`, r.payer === 0n);
  log(`made ${symbol} (${rewards}) for`, sol(cost + rent0), "SOL | starts at", usd(made?.marketCap ?? 0n), "USDC | fee", b.s.fee_bps, "bps | relayer's balance change", r.payer, "| books ok", b.ok,
    "| cu", r.cu, "| bytes", r.size);
  if (first) {
    const sw = swappedEvent(r.logs);
    const fair = quoteBuy({ ...shape, fee_bps: b.s.fee_bps }, sw.pair);
    check(`${symbol}'s first buy rate`, sw.sol === first && sw.pair * RATE_ONE >= first * q.route.minRate);
    check(`${symbol}'s first buy tokens`, ev.tokens === fair.tokensOut && ev.sol === sw.pair);
    log("  first buy:", sol(first), "SOL ->", usd(sw.pair), "USDC (pool quoted", usd(q.out) + ") ->", ev.tokens, "tokens, as quoted:", ev.tokens === fair.tokensOut);
  }
  log("  ", r.sig);
  return c;
}

// ---- trades: a buy of lamports (relay fee off first, the rest swapped), a sell of tokens for SOL
async function buy(c, lamports, label = "buy") {
  const relayFee = await relayCost(client);
  const q = await routeFor(c, true, lamports - relayFee);
  const pay = await A.withdrawal({ asset: SOL_MINT, amount: lamports, to: c.solVault, payer: relayer.address, trade: { side: "buy-pair", mint: c.mint, relayFee, minRate: q.route.minRate } });
  const before = (await books(c)).s;
  const want = quoteBuy(before, q.out);
  const r = sent(await send([buyPairIx(c, client.tree, pay, { relayer: relayer.address, route: q.route, minTokensOut: less(want.tokensOut, SLIP) })], [relayer]));
  const ev = tradeEvent(r.logs);
  const sw = swappedEvent(r.logs);
  const back = sw.pair - ev.sol;
  A.settle(pay.spends, pay.rest, outOf(pay, c.mint, ev.tokens), ...(back > 0n ? [note(A.payKey("refund", pay.spends), USDC, back)] : []));
  const b = await books(c);
  const fair = quoteBuy(before, sw.pair);
  check(`${c.symbol} ${label}: rate`, sw.sol === lamports - relayFee && sw.pair * RATE_ONE >= sw.sol * q.route.minRate);
  check(`${c.symbol} ${label}: tokens`, ev.tokens === fair.tokensOut && ev.sol === fair.solIn && ev.relayFee === relayFee);
  check(`${c.symbol} ${label}: the relayer paid back exactly`, r.payer === 0n);
  log(`${c.symbol} ${label}:`, sol(lamports), "SOL ->", usd(sw.pair), "USDC (quoted", usd(q.out) + ") ->", ev.tokens, "tokens | curve took", usd(ev.sol), "| fee", usd(ev.fee),
    ...(back > 0n ? ["| back in USDC", usd(back)] : []), "| bonded", b.s.bonded, "| relayer's balance change", r.payer, "| books ok", b.ok, "| cu", r.cu, "| bytes", r.size);
  log("  ", r.sig);
  return { ev, sw, back, b };
}

async function sell(c, amount, label = "sell") {
  const relayFee = await relayCost(client);
  const before = (await books(c)).s;
  const got = quoteSell(before, amount).solOut;
  const q = await routeFor(c, false, got);
  const trade = { side: "sell-pair", mint: c.mint, relayFee, minRate: q.route.minRate };
  const pay = await A.retryUnlisted(() => A.withdrawal({ asset: c.mint, amount, to: c.tokenVault, payer: relayer.address, mint: c.mint, trade }));
  const r = sent(await send([sellPairIx(c, client.tree, pay, { relayer: relayer.address, route: q.route, minSolOut: less(q.out, SLIP) - relayFee })], [relayer]));
  const ev = tradeEvent(r.logs);
  const sw = swappedEvent(r.logs);
  A.settle(pay.spends, pay.rest, outOf(pay, SOL_MINT, sw.sol - ev.relayFee));
  const b = await books(c);
  check(`${c.symbol} ${label}: USDC as quoted`, ev.sol === got && sw.pair === got && ev.tokens === amount);
  check(`${c.symbol} ${label}: rate`, sw.sol * RATE_ONE >= got * q.route.minRate);
  check(`${c.symbol} ${label}: the relayer paid back exactly`, r.payer === 0n);
  log(`${c.symbol} ${label}:`, amount, "tokens ->", usd(got), "USDC ->", sol(sw.sol), "SOL (quoted", sol(q.out) + "), to alice", sol(sw.sol - ev.relayFee), "| relayer's balance change", r.payer,
    "| books ok", b.ok, "| cu", r.cu, "| bytes", r.size);
  log("  ", r.sig);
  return { ev, sw, b };
}

// ---- the floor coin: a first buy, a buy, a sell of half, then the buy that bonds if the pool can take it
const F = await make("Pair Floor", "PFLR", "floor", FIRST);
await buy(F, BUY);
await sell(F, A.balance(F.mint) / 2n, "sell of half");
let fb = await books(F);
let bondedAt = 0;
if (bonds) {
  pool = await readPool(rpc, pair);
  const toBond = quoteBuy(fb.s, 10n ** 15n).solIn;
  const bonding = await buy(F, solFor(pool, (toBond * 105n) / 100n) + (await relayCost(client)), "buy that bonds");
  check("the floor coin bonded, its leftover back in USDC", bonding.b.s.bonded && bonding.back > 0n);
  bondedAt = Number(bonding.b.s.bonded_at);
}

// ---- a hand in of a third of alice's floor coins: the floor pays USDC, the relay fee too
async function handIn(c, tokens) {
  const b = await books(c);
  const pays = quoteHandIn(b.s.rewards.held, b.supply, tokens);
  pool = await readPool(rpc, pair);
  const need = inPair(pool, USDC, await relayCost(client));
  const relayFee = need < pays / 2n ? need : pays / 10n;
  const pay = await A.retryUnlisted(() =>
    A.withdrawal({ asset: c.mint, amount: tokens, to: c.tokenVault, payer: relayer.address, mint: c.mint, trade: { side: "hand-in", mint: c.mint, relayFee } }));
  const usdcBefore = await held(relayerUsdc);
  const r = sent(await send([handInPairIx(c, client.tree, pay, { relayer: relayer.address, relayerPair: relayerUsdc, minOut: pays - relayFee })], [relayer]));
  const ev = handedInEvent(r.logs);
  c.burned += tokens;
  A.settle(pay.spends, pay.rest, outOf(pay, USDC, ev.sol));
  const after = await books(c);
  const gotFee = (await held(relayerUsdc)) - usdcBefore;
  // a boost landing first burns some supply, so the floor can pay a bit over the quote
  check(`${c.symbol} hand in: what the floor pays`, ev.sol >= pays - relayFee && ev.tokens === tokens && ev.fee === relayFee && gotFee === relayFee);
  check(`${c.symbol} hand in: the floor per token didn't drop`, after.s.rewards.held * b.supply >= b.s.rewards.held * after.supply);
  log(`${c.symbol} hand in:`, tokens, "tokens ->", usd(ev.sol), "USDC to alice + relay fee", usd(relayFee), need === relayFee ? "USDC (its SOL cost)" : "USDC (a tenth: the cost is more than half of it)",
    "| floor", usd(after.s.rewards.held), "USDC on", after.supply, "tokens | relayer's SOL change", r.payer, "| books ok", after.ok, "| cu", r.cu, "| bytes", r.size);
  log("  ", r.sig);
}
await handIn(F, A.balance(F.mint) / 3n);

const now = async () => Number((await rpc.getBlockTime(await rpc.getSlot({ commitment: "confirmed" }).send()).send()) ?? Math.floor(Date.now() / 1000));
// whatever boost is due now (sent by the deployer, anyone can), undefined if none is
async function boost(c) {
  const b = await books(c);
  if (!quoteBoost(b.s, b.supply, (await now()) - Number(b.s.bonded_at), b.s.pair.boost)) {
    log(`${c.symbol} boost: none due yet`);
    return undefined;
  }
  let r;
  try {
    r = await send([boostIx(c)], [deployer]);
  } catch (e) {
    if (!String(e.message).includes("NothingToBoost")) throw e;
    log(`${c.symbol} boost: someone else sent it first`);
    return undefined;
  }
  const ev = boostEvents(r.logs)[0];
  c.burned += ev.burned;
  const after = await books(c);
  log(`${c.symbol} boost:`, usd(ev.sol), "USDC of the reserve no sale takes out bought and burned", ev.burned, "tokens | rest to the fees", usd(ev.rest), "| market cap", usd(ev.marketCap),
    "| books ok", after.ok, "| cu", r.cu);
  log("  ", r.sig);
  return ev;
}
if (bonds) await boost(F);

// ---- the creator's coin, made w/o a buy, and the holders' one
const C = await make("Pair Creator", "PCRT", "creator");
await buy(C, SMALL);
const H = await make("Pair Holders", "PHLD", "holders");
await buy(H, SMALL);

// ---- refusals, simulated
const withPay = async (c, trade, amount = SMALL) => A.withdrawal({ asset: SOL_MINT, amount, to: c.solVault, payer: relayer.address, trade: { mint: c.mint, ...trade } });
let q = await routeFor(C, true, SMALL - (await relayCost(client)));
const fee = await relayCost(client);
let p = await withPay(C, { side: "buy-pair", relayFee: fee, minRate: q.route.minRate });
await refused("a pair buy sent w/ a lower rate than its payment signed", () =>
  simulate([buyPairIx(C, client.tree, p, { relayer: relayer.address, route: { ...q.route, minRate: q.route.minRate - 1n } })], [relayer]), "TermsNotSigned");
await refused("a pair buy routed through another program", () =>
  simulate([buyPairIx(C, client.tree, p, { relayer: relayer.address, route: { ...q.route, program: TOKEN } })], [relayer]), "BadRoute");
p = await withPay(C, { side: "buy-pair", relayFee: fee, minRate: q.route.minRate * 2n });
await refused("a pair buy whose swap gives under the rate it signed", () =>
  simulate([buyPairIx(C, client.tree, p, { relayer: relayer.address, route: { ...q.route, minRate: q.route.minRate * 2n } })], [relayer]), "BadRate");
p = await withPay(C, { side: "buy", relayFee: fee });
await refused("a SOL buy of a pair coin", () => simulate([buyIx(C, client.tree, p, { relayer: relayer.address })], [relayer]), "PairCoin");
const some = A.balance(C.mint) / 4n;
q = await routeFor(C, false, quoteSell((await books(C)).s, some).solOut);
p = await A.withdrawal({ asset: C.mint, amount: some, to: C.tokenVault, payer: relayer.address, mint: C.mint, trade: { side: "sell-pair", mint: C.mint, relayFee: MAX_RELAY_FEE + 1n, minRate: q.route.minRate } });
await refused("a pair sell w/ a relay fee over the cap", () => simulate([sellPairIx(C, client.tree, p, { relayer: relayer.address, route: q.route })], [relayer]), "BadRelayFee");

// ---- the creator claims what its coin's trades left it, in USDC, relay fee too. the creator key signs
const cr = A.creators.get(C.mint);
let cb = await books(C);
pool = await readPool(rpc, pair);
const claimFee = inPair(pool, USDC, KEY_SEND);
const claimId = `claim:${cr.key}:${cb.s.rewards.claims}`;
const claimIx = (relayFee) => claimCreatorPairIx(C, { key: cr.key, tree: client.tree, relayer: relayer.address, to: A.recipientBytes(claimId), relayFee, relayerPair: relayerUsdc });
await refused("a claim w/ a relay fee over the pair's cap", async () => simulated(await keySigned(claimIx(P.maxRelayFee + 1n), A.seedOf(cr), cr.key)), "BadRelayFee");
let usdcBefore = await held(relayerUsdc);
r = sent(await submit(await keySigned(claimIx(claimFee), A.seedOf(cr), cr.key)));
const claim = claimEvent(r.logs);
A.settle([], note(claimId, USDC, claim.amount));
const claimed = await books(C);
check("the creator's claim", claim.amount === cb.s.rewards.held - claimFee && claimed.s.rewards.held === 0n && (await held(relayerUsdc)) - usdcBefore === claimFee);
log("creator's claim on PCRT:", usd(claim.amount), "USDC into the ring + relay fee", usd(claimFee), "| relayer's SOL change", r.payer, "| books ok", claimed.ok, "| cu", r.cu, "| bytes", r.size);
log("  ", r.sig);

// a stake's or loan's SOL: what its address lacks goes there first
async function fundAt(plan) {
  if (plan.short <= 0n) return;
  for (const x of await A.exitInPieces({ to: plan.address, amount: plan.short + (await relayCost(client)), relayer: relayer.address })) {
    sent(await send([x.ix], [relayer]));
    A.exited(x);
  }
}

// ---- a stake of all alice's holders coins: its SOL goes to the stake's address first, then the stake
const plan = await A.stakePlan({ c: H, amount: A.balance(H.mint) });
await fundAt(plan);
const sp = await A.stakePiece({ c: H, plan, relayer: relayer.address });
r = sent(await submit(await keySigned(sp.ix, sp.seed, sp.key)));
A.staked(sp, r, H.mint);
let hb = await books(H);
check("the stake", hb.s.rewards.staked === plan.tokens && hb.s.rewards.stakes === 1 && r.payer === 0n);
log("stake on PHLD:", plan.tokens, "tokens | staked now", hb.s.rewards.staked, "| relayer's balance change", r.payer, "| books ok", hb.ok, "| cu", r.cu, "| bytes", r.size);
log("  ", r.sig);
const records = sp.pay.terms.records;
await refused("a payout w/ nothing earned yet this hour", async () =>
  simulate([await payoutPairIx(H, sp.key, { tree: client.tree, relayer: relayer.address, record: records[0], next: payoutChain(records)[1], fee: 10_000n, relayerPair: relayerUsdc })], [relayer]),
"TooLittle");

// ---- the unstake: tokens back, earnings in USDC (none this hour), the stake's SOL less the relay fee. the key signs
const stake = A.stakes.get(sp.key);
const parked = await balance(await stakeAddress(H.mint, stake.key));
const ids = ["tokens", "pair", "sol"].map((k) => `unstake-${k}:${stake.key}`);
const [tokensTo, pairTo, solTo] = ids.map((id) => A.recipientBytes(id));
r = sent(await submit(await keySigned(await unstakePairIx(H, { key: stake.key, tree: client.tree, relayer: relayer.address, dueTo: named, tokensTo, pairTo, solTo, relayFee: KEY_SEND }), A.seedOf(stake), stake.key)));
const un = unstakeEvent(r.logs);
A.settle([], note(ids[0], H.mint, un.tokens), note(ids[1], USDC, un.amount), note(ids[2], SOL_MINT, parked - un.fee));
stake.ended = { sig: r.sig };
hb = await books(H);
check("the unstake", un.tokens === plan.tokens && hb.s.rewards.staked === 0n && !(await account(await stakeAddress(H.mint, stake.key))));
log("unstake on PHLD:", un.tokens, "tokens back | earned", usd(un.amount), "USDC | SOL back", sol(parked - un.fee), "of", sol(parked), "| relayer's balance change", r.payer, "| books ok", hb.ok, "| cu", r.cu);
log("  ", r.sig);

// ---- the loans coin: a loan in USDC on half alice's coins, its key signs and its SOL went to its address first
const Ln = await make("Pair Loans", "PLNS", "loans");
await buy(Ln, LOAN_BUY);
await sell(Ln, A.balance(Ln.mint) / 2n, "sell of half");
let lb = await books(Ln);
const loanPlan = await A.loanPlan({ c: Ln, amount: A.balance(Ln.mint) / 2n });
await fundAt(loanPlan);
const quote = quoteLoan(lb.s.rewards, lb.supply, loanPlan.tokens);
const greedy = await A.borrowPiece({ c: Ln, plan: loanPlan, relayer: relayer.address, minOut: quote + 1n });
await refused("a pair loan asking more than the pot lends", async () => simulated(await keySigned(greedy.ix, greedy.seed, greedy.key)), "Slippage");
const lp = await A.borrowPiece({ c: Ln, plan: loanPlan, relayer: relayer.address, minOut: quote });
r = sent(await submit(await keySigned(lp.ix, lp.seed, lp.key)));
const lent = A.borrowed(lp, r.logs, USDC);
lb = await books(Ln);
check("the pair loan", lent.tokens === loanPlan.tokens && lent.amount === quote && quote > 1n && lb.s.rewards.paid === quote && lb.s.rewards.staked === loanPlan.tokens && lb.s.rewards.stakes === 1);
check("the pair loan: the relayer paid back exactly", r.payer === 0n);
log("loan on PLNS:", lent.tokens, "tokens locked ->", usd(lent.amount), "USDC into the ring | relay fee", lent.fee, "lamports | pot", usd(lb.s.rewards.held), "USDC, lent", usd(lb.s.rewards.paid),
  "| relayer's balance change", r.payer, "| books ok", lb.ok, "| cu", r.cu, "| bytes", r.size);
log("  ", r.sig);

// ---- paid back out of that USDC: the coins and the loan acct's SOL come back into the ring
const loan = A.loans.get(lp.key);
const loanAt = await loanAddress(Ln.mint, loan.key);
const parkedLoan = await balance(loanAt);
const repayFee = (await relayCost(client)) + 5_000n;
const repayOf = async (pay) => keySigned(await A.repayIx(Ln, loan, pay, { relayer: relayer.address, relayFee: repayFee }), A.seedOf(loan), loan.key);
p = await A.withdrawal({ asset: USDC, amount: loan.owed - 1n, to: Ln.pair.vault, payer: relayer.address, mint: USDC, trade: { side: "repay", mint: Ln.mint, key: loan.key } });
await refused("a pair repay short of what it lent", async () => simulated(await repayOf(p)), "BadPayment");
p = await A.repayment(Ln, loan, relayer.address);
r = sent(await submit(await repayOf(p)));
const repaid = repaidEvent(r.logs);
A.repaid(loan, p, repaid, r.sig);
lb = await books(Ln);
check("the pair repay", repaid.amount === loan.owed && repaid.tokens === loan.tokens && repaid.back === parkedLoan - repaid.fee && lb.s.rewards.paid === 0n && lb.s.rewards.staked === 0n
  && lb.s.rewards.stakes === 0 && !(await account(loanAt)));
check("the pair repay: the relayer paid back exactly", r.payer === 0n);
log("repay on PLNS:", usd(repaid.amount), "USDC back in the pot ->", repaid.tokens, "tokens and", sol(repaid.back), "SOL back in the ring | relay fee", repaid.fee, "| pot", usd(lb.s.rewards.held),
  "USDC | relayer's balance change", r.payer, "| books ok", lb.ok, "| cu", r.cu, "| bytes", r.size);
log("  ", r.sig);

// ---- the three small coins sold off
await sell(C, A.balance(C.mint), "sell of all");
await sell(H, A.balance(H.mint), "sell of all");
await sell(Ln, A.balance(Ln.mint), "sell of all");

// ---- the floor coin's last boost (the rest of that reserve to the fees), then sold off and its fees claimed
if (bonds) {
  const wait = bondedAt + BOOST_SECONDS + 2 - (await now());
  if (wait > 0) {
    log("waiting", wait, "s for the floor coin's last boost");
    await sleep(wait * 1_000);
  }
  await boost(F);
  fb = await books(F);
  check("the boost ran its course, the rest of that reserve in the fees", fb.s.base_sol >= fb.s.pair.boost);
}
await sell(F, A.balance(F.mint), "sell of all");
fb = await books(F);
const programData = await pda([enc.encode(CURVE)], LOADER);
const deployerUsdc = await tokenAccount(deployer.address, USDC);
const deployerHad = await held(deployerUsdc);
r = await send([await openTokenAccountIx(deployer.address, deployer.address, USDC), claimFeesPairIx(F, { authority: deployer.address, to: deployerUsdc, programData })], [deployer]);
const feesTaken = (await held(deployerUsdc)) - deployerHad;
const afterFees = await books(F);
check("the platform's fees", feesTaken === fb.s.fees_owed && afterFees.s.fees_owed === 0n);
log("PFLR's platform fees:", usd(feesTaken), "USDC to the deployer's acct | books ok", afterFees.ok);
log("  ", r.sig);

// ---- USDC out of the ring to a fresh wallet, whose USDC acct the relayer opens (its rent in the relay fee)
const fresh = await generateKeyPairSigner();
const out = usdcIn();
const exitTo = await tokenAccount(await exitVault(fresh.address), USDC);
pool = await readPool(rpc, pair);
const ataRent = BigInt(await rpc.getMinimumBalanceForRentExemption(165n).send());
const exitCost = inPair(pool, USDC, (await relayCost(client)) + ataRent);
const exitFee = exitCost < out / 2n ? exitCost : out / 10n;
p = await A.withdrawal({ asset: USDC, amount: out, to: exitTo, payer: relayer.address, mint: USDC });
const exitOf = async (relayFee) => exitPairIxs(fresh.address, p, { relayer: relayer.address, relayFee, mint: USDC, relayerTokens: relayerUsdc, openTo: true });
await refused("USDC out w/ a relay fee over the pair's cap", async () => simulate(await exitOf(P.maxRelayFee + 1n), [relayer]), "BadRelayFee");
usdcBefore = await held(relayerUsdc);
r = sent(await send(await exitOf(exitFee), [relayer]));
A.settle(p.spends, p.rest);
const freshUsdc = await tokenAccount(fresh.address, USDC);
const landed = await held(freshUsdc);
check("USDC out", landed === out - exitFee && (await held(relayerUsdc)) - usdcBefore === exitFee && !(await account(exitTo)));
log("USDC out:", usd(out), "USDC from", p.spends.length, "notes | the wallet got", usd(landed), "| relay fee", usd(exitFee), "USDC for its", sol((await relayCost(client)) + ataRent),
  "SOL | relayer's SOL change", r.payer, "| exit acct closed:", !(await account(exitTo)), "| cu", r.cu, "| bytes", r.size);
log("  ", r.sig);

// ---- the SOL left: out to the same wallet, then back to the deployer w/ its USDC. the USDC acct's rent goes back
// to the relayer, who paid it
const left = A.balance(SOL_MINT);
for (const x of await A.exitInPieces({ to: fresh.address, amount: left, relayer: relayer.address })) {
  sent(await send([x.ix], [relayer]));
  A.exited(x);
}
const w = (address) => ({ address, role: AccountRole.WRITABLE });
const tokenIx = (bytes, accounts) => ({ programAddress: TOKEN, accounts: [...accounts, { address: fresh.address, role: AccountRole.READONLY_SIGNER }], data: bytes });
await send([tokenIx(Buffer.concat([u8(3), u64(landed)]), [w(freshUsdc), w(deployerUsdc)]), tokenIx(u8(9), [w(freshUsdc), w(relayer.address)])], [deployer, fresh]);
relayed += ataRent;
const got = await balance(fresh.address);
if (got > 0n) await send([transfer(fresh, deployer.address, got)], [deployer, fresh]);
log("SOL out:", sol(left), "| the wallet got", sol(got), "| all back w/ the deployer, its USDC too");

const end = await balance(deployer.address);
log("relayer: SOL", relayed, "lamports net over the run (the wallet's USDC acct rent came back), USDC fees", usd((await held(relayerUsdc)) - startUsdc));
log("devnet SOL spent", sol(start - end), "(4 coins' rent stays: pair coins don't close) | deployer has", sol(end), "| alice's ring: SOL", A.balance(SOL_MINT), "USDC", usdcIn(),
  "| coins", [F, C, H, Ln].map((c) => `${c.symbol} ${c.mint}`).join(", "));
if (failed) {
  log(failed, "check(s) FAILED");
  process.exit(1);
}
log("all checks passed", bonds ? "" : "| left out: the buy that bonds and the boosts, the pool was too thin");
process.exit(0);
