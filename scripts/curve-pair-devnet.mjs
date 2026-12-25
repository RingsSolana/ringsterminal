// the USDC pair on devnet's rings_curve: its settings (set_pair, signed by the deployer, the upgrade authority), which
// open the route's USDC acct too, and the relayer's USDC acct that relay fees paid in USDC go into.
// relay fee cap: an exit into a wallet w/o a USDC acct pays its rent too, ~0.00075 devnet SOL, about $1.93 at
// the devnet pool's price. that's what the 2.5 USDC cap is for
//   node scripts/curve-pair-devnet.mjs --check   what's set, the pool and the accts: sends nothing
//   node scripts/curve-pair-devnet.mjs           sets it, if anything differs
import { readFileSync } from "node:fs";
import {
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { splInterfaceWithBump } from "@heliuslabs/spr/internal";
import "./curve-devnet-id.mjs";
import { CONFIG, CURVE, ROUTE, openTokenAccountIx, pairAddress, readConfig, readPair, setPairIx, tokenAccount } from "./curve-ring.mjs";
import { pairShape, pairsOn, quotePool, readPool } from "../src/lib/curve/pairs.mjs";
import { devnetRpc, heliusKey } from "./curve-e2e.mjs";

const { KEY } = heliusKey();
const rpc = await devnetRpc(KEY);
const keys = (name) => new URL(`../../onchain/.keys/${name}`, import.meta.url);
const deployer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(keys("devnet-deployer.json"), "utf8"))));
const account = async (a) => (await rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send()).value;
const data = (a) => Buffer.from(a.data[0], "base64");

const pair = pairsOn("devnet")[0];
const want = {
  ...pairShape(100n),
  swapProgram: pair.swap,
  poolBump: (await splInterfaceWithBump(pair.mint))[1],
  maxRelayFee: 2_500_000n,
  maxPayoutFee: 50_000n,
  payoutMin: 100_000n,
};
const relayer = readConfig(data(await account(CONFIG)));
const [poolVault] = await splInterfaceWithBump(pair.mint);
const routeUsdc = await tokenAccount(ROUTE, pair.mint);
const relayerUsdc = await tokenAccount(relayer, pair.mint);
const at = await account(await pairAddress(pair.mint));
const set = at && readPair(data(at));
const same = set && Object.entries(want).every(([k, v]) => set[k] === v);

const p = await readPool(rpc, pair);
const sol = p.mints.indexOf(pair.mint) === 0 ? 1 : 0;
const tenth = quotePool(p, p.mints[sol], 100_000_000n);
console.log("program", CURVE, "| pair", pair.symbol, pair.mint);
console.log("pool", pair.pool, "| fee", Number(p.feeRate) / 1e4, "% | holds", Number(p.reserves[sol]) / 1e9, "SOL and", Number(p.reserves[1 - sol]) / 1e6, pair.symbol,
  "| 0.1 SOL in gets", Number(tenth) / 1e6, pair.symbol);
console.log("helius pool's vault for it", poolVault, (await account(poolVault)) ? "open" : "MISSING");
console.log("route's acct", routeUsdc, (await account(routeUsdc)) ? "open" : "not yet", "| relayer", relayer, "its acct", relayerUsdc, (await account(relayerUsdc)) ? "open" : "not yet");
console.log("set now:", set ? Object.fromEntries(Object.entries(set).map(([k, v]) => [k, String(v)])) : "nothing", "| wanted:", same ? "the same" : Object.fromEntries(Object.entries(want).map(([k, v]) => [k, String(v)])));
if (process.argv.includes("--check")) process.exit(0);

const ixs = [];
if (!same) ixs.push(await setPairIx({ payer: deployer.address, authority: deployer.address, mint: pair.mint, ...want }));
if (!(await account(relayerUsdc))) ixs.push(await openTokenAccountIx(deployer.address, relayer, pair.mint));
if (!ixs.length) {
  console.log("nothing to send");
  process.exit(0);
}
const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
const tx = await signTransactionMessageWithSigners(
  pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(deployer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  ),
);
const sig = getSignatureFromTransaction(tx);
await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
for (let i = 0; ; i++) {
  const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
  if (st?.err) throw new Error(`${sig} failed: ${JSON.stringify(st.err)}`);
  if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") break;
  if (i > 120) throw new Error(`not confirmed: ${sig}`);
  await new Promise((r) => setTimeout(r, 500));
}
const now = readPair(data(await account(await pairAddress(pair.mint))));
console.log("sent", sig, "| set now:", Object.fromEntries(Object.entries(now).map(([k, v]) => [k, String(v)])));
console.log("route's acct", (await account(routeUsdc)) ? "open" : "MISSING", "| relayer's", (await account(relayerUsdc)) ? "open" : "MISSING");
