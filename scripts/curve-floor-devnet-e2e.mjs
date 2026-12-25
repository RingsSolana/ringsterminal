// floor coin (the rising floor vow) on the devnet test copy of rings_curve, straight against Helius's devnet pool,
// indexer and prover. made out of a ring, bought and sold so its 0.7% builds a floor, a third of the tokens handed in,
// refusals (simulated), a buy after the burn, the rest handed in through the pieces the app sends, the ring's record
// rebuilt from chain w/ its hand ins and the ring's SOL back to the devnet deployer out of that record. the coin
// stays, floor and all. the Helius key comes from .env.devnet.local and is never printed (hide() masks it).
//   node scripts/curve-floor-devnet-e2e.mjs   a few min, ~0.03 devnet SOL net (0.25 goes in and comes back)
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createKeyPairSignerFromBytes,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  signBytes,
  signTransaction,
} from "@solana/kit";
import { SOL_MINT, createSprClient } from "@heliuslabs/spr";
import { SignedTeePolicy } from "@heliuslabs/spr/client";
import { compileUnsignedTransaction } from "@heliuslabs/spr/internal";
import { getCreateSplInterfaceInstructionAsync } from "@heliuslabs/spr/instructions";
import { setting } from "./curve-devnet-id.mjs";
import {
  CONFIG, CURVE, FLOOR, KEY_MESSAGE, POOL_TOKENS, RingWallet, SPENDS, TOTAL_SUPPLY, buyIx, createCost, createIx, curveAccounts, curveHistory, handInIx,
  handedInEvent, quoteHandIn, readConfig, readCurve, readRingTransfer, relayCost, rewardsEvent, rewardsPart, ringFetch, sellIx, tradeEvent,
} from "./curve-ring.mjs";
import { fund } from "./curve-fund.mjs";
import { heliusKey, transfer } from "./curve-e2e.mjs";

const { KEY, hide } = heliusKey({ logs: true });
// only the test copy has hand ins
if (String(CURVE) !== setting("NEXT_PUBLIC_RINGS_CURVE_ID")) throw new Error(`${CURVE} is not the test copy .env.devnet.local names`);

const HOST = "https://devnet.helius-rpc.com";
const CU = 1_400_000;
const ENTRY = 250_000_000n;
const BUY = 100_000_000n;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a.map(hide));
const sol = (l) => (Number(l) / 1e9).toFixed(9);
const short = (a) => `${String(a).slice(0, 4)}…${String(a).slice(-4)}`;
const sum = (xs) => xs.reduce((s, x) => s + x, 0n);
const must = (ok, what) => {
  if (!ok) throw new Error(`failed: ${what}`);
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
      if (st.err) {
        const e = new Error(`${sig} failed: ${JSON.stringify(st.err, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
        e.logs = t?.meta?.logMessages ?? [];
        throw e;
      }
      await client.confirmTransaction(sig);
      return {
        sig,
        slot: st.slot,
        cu: t?.meta?.computeUnitsConsumed,
        size: signed.messageBytes.length,
        logs: t?.meta?.logMessages ?? [],
        keys: t?.transaction?.message?.accountKeys ?? [],
        payer: BigInt(t?.meta?.postBalances?.[0] ?? 0) - BigInt(t?.meta?.preBalances?.[0] ?? 0),
      };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`not confirmed: ${sig}`);
}

// signed and simulated, never sent
async function simulate(instructions, signers) {
  const signed = await signTransaction(signers.map((s) => s.keyPair), await compile(instructions, signers[0].address));
  const r = await rpc.simulateTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", sigVerify: true, commitment: "confirmed" }).send();
  return { err: r.value.err, logs: r.value.logs ?? [] };
}

async function refused(label, build, want) {
  let { err, logs } = await build();
  for (let i = 0; err === "BlockhashNotFound" && i < 5; i++) {
    await new Promise((r) => setTimeout(r, 1_000));
    ({ err, logs } = await build());
  }
  const hit = !!err && logs.some((l) => l.includes(want));
  log(`refused ${label}:`, hit ? want : `NOT AS EXPECTED ${JSON.stringify(err, (_, v) => (typeof v === "bigint" ? Number(v) : v))} ${logs.slice(-3).join(" | ")}`);
  must(hit, `${label} refused with ${want}`);
}

const balance = async (a) => BigInt((await rpc.getBalance(a, { commitment: "confirmed" }).send()).value);
const account = async (a) => (await rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send()).value;

// books: every vault lamport is rent, reserve, an owed fee or the floor; tokens are in the vault or the ring, less what
// got burned
async function books(c, burned) {
  const s = readCurve(Buffer.from((await account(c.curve)).data[0], "base64"));
  const vault = await balance(c.solVault);
  const rent = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
  const tokens = BigInt((await rpc.getTokenAccountBalance(c.tokenVault, { commitment: "confirmed" }).send()).value.amount);
  const supply = BigInt((await rpc.getTokenSupply(c.mint, { commitment: "confirmed" }).send()).value.amount);
  const held = s.rewards?.held ?? 0n;
  const ok = vault === rent + s.sol_reserve + s.fees_owed + held && tokens === (s.bonded ? s.pool_tokens : POOL_TOKENS + s.tokens_for_sale) && supply === TOTAL_SUPPLY - burned;
  return { ok, s, vault, supply, floor: { held, supply } };
}
// floor per token at b at least what it was at a (cross-multiplied, no division)
const noLower = (a, b) => b.held * a.supply >= a.held * b.supply;
const perToken = (f) => (Number(f.held) / Number(f.supply)) * 1e6;

const named = readConfig(Buffer.from((await account(CONFIG)).data[0], "base64"));
const relayer = [siteRelayer, deployer].find((x) => x && x.address === named);
if (!relayer) throw new Error(`the copy's config names ${short(named)}, whose key isn't here`);
const start = await balance(deployer.address);
log("program", short(CURVE), "| relayer", short(relayer.address), relayer === deployer ? "(the deployer)" : "(the site's)", "| relay fee", await relayCost(client),
  "| deployer has", sol(start), "SOL");

// ---- alice's SOL into her ring the way the site does it; the deployer pays the deposit's costs
const alice = await generateKeyPairSigner();
const aliceSignature = () => signBytes(alice.keyPair.privateKey, new TextEncoder().encode(KEY_MESSAGE));
const A = await RingWallet.fromSignature(client, await aliceSignature());
await A.scan(await curveHistory(rpc, { since: await rpc.getSlot({ commitment: "confirmed" }).send() }));
await send([transfer(deployer, alice.address, ENTRY + (await relayCost(client)) + 5_000n)], [deployer]);
let r = await fund(A, { wallet: alice.address, amount: ENTRY, relayer: relayer.address, deposit: (tx) => sendBuilt(tx, [alice]), relay: (ix) => send([ix], [relayer]) });
const since = r.slot;
log("alice put", sol(ENTRY), "SOL in her ring:", r.sig);

// ---- the coin, a floor coin, paid for from the ring
const mintKey = await generateKeyPairSigner();
const c = await curveAccounts(mintKey.address);
const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
let pay = await A.withdrawal({ asset: SOL_MINT, amount: (await createCost(client)) + rent0, to: c.solVault, payer: relayer.address });
r = await send(
  [
    await createIx(c, relayer.address, pay, { name: "Floor Test", symbol: "FLR", uri: "https://rings.run/t.json", rewards: "floor" }),
    await getCreateSplInterfaceInstructionAsync({ authority: relayer, mint: c.mint }),
  ],
  [relayer, mintKey],
);
A.settle(pay.spends, pay.rest);
await A.refreshAssets();
let burned = 0n;
let b = await books(c, burned);
const set = rewardsEvent(r.logs);
log("floor coin made:", c.mint, "| kind", b.s.rewards?.kind, "| fee", b.s.fee_bps, "bps | RewardsSet kind", set?.kind, "| books ok", b.ok, "| cu", r.cu);
must(b.ok && b.s.rewards?.kind === FLOOR && b.s.fee_bps === 150 && set?.kind === FLOOR && b.floor.held === 0n, "a floor coin with an empty floor");

const fee = await relayCost(client);
const outOf = (w, pay, asset, amount) => ({ key: pay.rest.key, id: w.payKey("out", pay.spends), asset, amount, blinding: w.blinding(w.payKey("out", pay.spends)) });
const buyPay = (w, amount) => w.withdrawal({ asset: SOL_MINT, amount, to: c.solVault, payer: relayer.address, trade: { side: "buy", mint: c.mint, relayFee: fee } });
const tokenPay = (w, amount, side, relayFee = fee) =>
  w.withdrawal({ asset: c.mint, amount, to: c.tokenVault, payer: relayer.address, mint: c.mint, trade: { side, mint: c.mint, relayFee } });
const relayerNet = [];

// a trade that has to land w/ its 0.7% in the floor
async function traded(label, ix, settle) {
  const before = b;
  r = await send([ix], [relayer]);
  relayerNet.push(r.payer);
  const ev = tradeEvent(r.logs);
  settle(ev);
  b = await books(c, burned);
  log(`${label}: tokens`, ev.tokens, "| sol", sol(ev.sol), "| fee", ev.fee, "| to the floor", ev.reward, "| floor now", sol(b.floor.held), "| books ok", b.ok,
    "| relayer", r.payer, "| alice in it:", r.keys.includes(alice.address));
  must(b.ok && ev.reward === rewardsPart(ev.fee, 150) && b.floor.held - before.floor.held === ev.reward && r.payer >= 0n, `${label}'s 0.7% in the floor`);
  must(noLower(before.floor, b.floor), `${label} left the floor per token as high`);
  return ev;
}

// ---- trades feed the floor: a buy sold back whole, then a buy and a sell of half
const buy = async (label, amount) => {
  const p = await buyPay(A, amount);
  return traded(label, buyIx(c, client.tree, p, { relayer: relayer.address }), (ev) => A.settle(p.spends, p.rest, outOf(A, p, c.mint, ev.tokens)));
};
const sell = async (label, amount) => {
  const p = await tokenPay(A, amount, "sell");
  return traded(label, sellIx(c, client.tree, p, { relayer: relayer.address }), (ev) => A.settle(p.spends, p.rest, outOf(A, p, SOL_MINT, ev.sol - ev.relayFee)));
};
await buy("buy", BUY);
await sell("sell of all of it", A.balance(c.mint));
await buy("buy again", BUY);
await sell("sell of half", A.balance(c.mint) / 2n);

// a hand in has to pay exactly its quote, burn its tokens and leave the floor per token at least as high
async function handIn(label, ix, tokens) {
  const before = b;
  const quoted = quoteHandIn(before.floor.held, before.floor.supply, tokens);
  r = await send([ix], [relayer]);
  relayerNet.push(r.payer);
  const h = handedInEvent(r.logs);
  burned += h.tokens;
  b = await books(c, burned);
  log(`${label}: tokens`, h.tokens, "burned | SOL to the ring", sol(h.sol), "| relay fee", h.fee, "| floor", sol(before.floor.held), "->", sol(b.floor.held),
    `| per token ${perToken(before.floor).toFixed(9)} -> ${perToken(b.floor).toFixed(9)} lamports`, "| supply", b.supply, "| books ok", b.ok,
    "| relayer", r.payer, "| cu", r.cu, "| bytes", r.size, "| alice in it:", r.keys.includes(alice.address));
  log("  ", r.sig);
  must(h.tokens === tokens && h.sol + h.fee === quoted && h.floor === b.floor.held && h.supply === b.supply, `${label} paid its quote`);
  must(b.ok && b.floor.held === before.floor.held - quoted && b.s.rewards.claims === before.s.rewards.claims + 1, `${label}'s books`);
  must(b.s.sol_reserve === before.s.sol_reserve && b.s.fees_owed === before.s.fees_owed && b.s.tokens_for_sale === before.s.tokens_for_sale, `${label} left the curve as it was`);
  must(noLower(before.floor, b.floor) && r.payer >= 0n && !r.keys.includes(alice.address), `${label}: floor per token, relayer, privacy`);
  return h;
}

// ---- a third of her tokens handed in, in one payment
const third = A.balance(c.mint) / 3n;
pay = await tokenPay(A, third, "hand-in");
must(readRingTransfer(Buffer.from(pay.data)).nullifiers.length === SPENDS, "the hand in's payment shows as many notes as any other");
const q3 = quoteHandIn(b.floor.held, b.floor.supply, third);
const h3 = await handIn("hand in of a third", handInIx(c, client.tree, pay, { minSolOut: q3 - fee, relayer: relayer.address }), third);
A.settle(pay.spends, pay.rest, outOf(A, pay, SOL_MINT, h3.sol));

// ---- refusals, simulated (a miss throws through must)
const sellOne = await tokenPay(A, 10n ** 9n, "sell");
await refused("a sell's payment sent as a hand in", () => simulate([handInIx(c, client.tree, sellOne, { relayer: relayer.address })], [relayer]), "TermsNotSigned");
const handOne = await tokenPay(A, A.balance(c.mint) / 4n, "hand-in");
const q4 = quoteHandIn(b.floor.held, b.floor.supply, A.balance(c.mint) / 4n);
await refused("a hand in asking more than the floor pays", () => simulate([handInIx(c, client.tree, handOne, { minSolOut: q4 - fee + 1n, relayer: relayer.address })], [relayer]), "Slippage");
await refused("a hand in sent as a sell", () => simulate([sellIx(c, client.tree, handOne, { relayer: relayer.address })], [relayer]), "TermsNotSigned");
const dust = await tokenPay(A, 1n, "hand-in");
await refused("a hand in of dust", () => simulate([handInIx(c, client.tree, dust, { relayer: relayer.address })], [relayer]), "TooSmall");
// some, but not past its relay fee
const small = ((fee / 2n) * b.floor.supply * 10_000n) / (b.floor.held * 9_800n);
must(quoteHandIn(b.floor.held, b.floor.supply, small) > 0n && quoteHandIn(b.floor.held, b.floor.supply, small) < fee && small < A.balance(c.mint), "a part worth less than its relay fee");
const under = await tokenPay(A, small, "hand-in");
await refused("a hand in worth less than its relay fee", () => simulate([handInIx(c, client.tree, under, { relayer: relayer.address })], [relayer]), "BadRelayFee");

// ---- a buy after the burn: the curve trades on as before
await buy("buy after the hand in", BUY / 2n);

// ---- all she holds handed in, in the pieces the app sends
const all = A.balance(c.mint);
const pieces = await A.handInInPieces({ c, floor: b.floor, amount: all, relayer: relayer.address });
must(sum(pieces.map((p) => p.tokens)) === all, "the pieces hand in all of it");
for (const [i, p] of pieces.entries()) {
  await handIn(`hand in of the rest, piece ${i + 1}/${pieces.length}`, p.ix, p.tokens);
  A.handedIn(p, r.logs);
}
must(A.balance(c.mint) === 0n, "nothing of the coin left in her ring");

// ---- a new device rebuilds her record from chain: same notes, the hand ins among her trades
const history = await curveHistory(rpc, { since });
const R = await RingWallet.fromSignature(client, await aliceSignature());
const found = await R.scan(history);
const noteKey = (u) => [u.key, u.id, u.asset, u.amount, Buffer.from(u.blinding).toString("hex"), u.spent].join(":");
const same = JSON.stringify(A.utxos.map(noteKey).sort()) === JSON.stringify(R.utxos.map(noteKey).sort());
const handIns = R.trades.filter((t) => t.mint === c.mint && t.handIn);
log("rebuilt from", history.length, "transactions | notes", found.notes, `(${found.unspent} unspent) | same as her own record:`, same,
  "| her trades:", R.trades.filter((t) => t.mint === c.mint).map((t) => (t.handIn ? "hand in" : t.buy ? "buy" : "sell")).join(", "));
must(same, "the rebuilt record is hers");
must(handIns.length === 1 + pieces.length && handIns.every((t) => !t.buy && t.fee === "0"), "her hand ins are in her trades");

// ---- her SOL back to the deployer from the rebuilt record
const out = await R.exitInPieces({ to: deployer.address, amount: R.balance(SOL_MINT), relayer: relayer.address });
const before = await balance(deployer.address);
for (const p of out) {
  r = await send([p.ix], [relayer]);
  relayerNet.push(r.payer);
  R.exited(p);
}
const back = (await balance(deployer.address)) - before;
const end = await balance(deployer.address);
log("her SOL back to the deployer:", sol(back), "in", out.length, "exit(s) | the relayer's net over the run", sum(relayerNet), "lamports | devnet SOL spent", sol(start - end),
  "| deployer has", sol(end));
log("the coin stays:", c.mint, "| floor", sol(b.floor.held), "SOL under", b.supply, "tokens, paid out", sol(b.s.rewards.paid), "in", b.s.rewards.claims, "hand ins");
must(relayerNet.every((x) => x >= 0n), "the relayer never paid for anyone");
process.exit(0);
