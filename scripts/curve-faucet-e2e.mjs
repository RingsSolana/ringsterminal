// devnet faucet e2e (src/server/curveFaucet.ts) through POST /api/curve/faucet. a claim lands 0.1 SOL in a fresh wallet,
// paid by the faucet alone. the same wallet from another network, another wallet from the same network and the second
// of two wallets asking at once from one network get refused w/ when to ask again; a bad address, the faucet's own and
// a cross-site ask are refused too. claims go in faucet-devnet.jsonl w/o network addresses. its GET says what's left
// (the chain's balance less rent and a fee, down by a claim right away) and when a network may ask again. every wallet
// sends its SOL back, so a run only costs the faucet network fees.
//   with the devnet site up on 3101 (RINGS_CURVE=1 and RINGS_CURVE_FAUCET_KEY in .env.devnet.local):
//   node scripts/curve-faucet-e2e.mjs   [origin, default http://127.0.0.1:3101]   0.00003 devnet SOL of fees
// network addresses go in X-Real-IP, which nginx sets in production; the dev server takes the test's.
// it loads nothing of the curve client (a faucet run needs no program id), so the transfer back is spelled out below.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";

const ORIGIN = process.argv[2] ?? "http://127.0.0.1:3101";
const AMOUNT = 100_000_000n;
const DAY = 86_400_000;
const FEE = 5_000n;
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const SYSTEM = address("11111111111111111111111111111111");
const DATA = readFileSync(new URL("../.env.devnet.local", import.meta.url), "utf8").match(/^RINGS_CURVE_DATA=(.+)$/m)?.[1]?.trim() ?? ".devdata/curve";
const LOG = new URL(`../${DATA}/faucet-devnet.jsonl`, import.meta.url);
const log = (...a) => console.log(...a);
const sol = (l) => (Number(l) / 1e9).toFixed(9);
const short = (a) => `${String(a).slice(0, 4)}…${String(a).slice(-4)}`;
const secs = (t) => ((Date.now() - t) / 1000).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg, body) => {
  throw Object.assign(new Error(msg), { body });
};

const rpc = createSolanaRpc(`${ORIGIN}/api/helius/rpc`);
// the faucet's address: the public half (bytes 32..64) of its keypair file
const FAUCET = getAddressDecoder().decode(
  Uint8Array.from(JSON.parse(readFileSync(new URL("../../onchain/.keys/devnet-faucet.json", import.meta.url), "utf8"))).subarray(32),
);
const wallets = [];
const fresh = async () => {
  const w = await createKeyPairSignerFromPrivateKeyBytes(randomBytes(32));
  wallets.push(w);
  return w;
};
// a random 10.x.x.x address per call, so runs against the same server don't collide
const net = () => `10.${randomBytes(3).join(".")}`;
const balance = async (a) => BigInt((await rpc.getBalance(a, { commitment: "confirmed" }).send()).value);

async function claim(wallet, ip, headers = {}) {
  const r = await fetch(`${ORIGIN}/api/curve/faucet`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": ip, ...headers },
    body: JSON.stringify({ wallet }),
  });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}
async function left(ip) {
  const r = await fetch(`${ORIGIN}/api/curve/faucet`, { headers: { "x-real-ip": ip } });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}
// the server reads the balance at most every 10 s, so this waits (up to 15 s) for its figure to be want
async function leftIs(want, what) {
  let l;
  for (const t = Date.now(); Date.now() - t < 15_000; await sleep(500)) {
    l = await left(net());
    if (l.status === 200 && BigInt(l.left) === want) return l;
  }
  fail(`${what}: ${l?.left} left, the chain says ${want}`, l);
}
function expect(r, status, error) {
  if (r.status !== status || (error && r.error !== error)) fail(`expected ${status} ${error ?? ""}, got ${r.status} ${r.error ?? ""}`, r);
  return r;
}

async function confirmed(sig) {
  for (let i = 0; i < 120; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
      if (st.err) fail(`failed on chain: ${JSON.stringify(st.err)}`);
      return;
    }
    await sleep(500);
  }
  fail(`not confirmed: ${sig}`);
}

// sends all a test wallet holds, less its fee, back to the faucet (system Transfer: u32 2, then u64 lamports)
async function giveBack(w) {
  const held = await balance(w.address);
  if (held <= FEE) return 0n;
  const data = new Uint8Array(12);
  new DataView(data.buffer).setUint32(0, 2, true);
  new DataView(data.buffer).setBigUint64(4, held - FEE, true);
  const ix = {
    programAddress: SYSTEM,
    accounts: [
      { address: w.address, role: AccountRole.WRITABLE_SIGNER },
      { address: FAUCET, role: AccountRole.WRITABLE },
    ],
    data,
  };
  const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const signed = await signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(w, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstruction(ix, m),
    ),
  );
  await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64" }).send();
  await confirmed(getSignatureFromTransaction(signed));
  return held - FEE;
}
const giveAllBack = async () => {
  let back = 0n;
  for (const w of wallets) back += await giveBack(w);
  return back;
};

for (const ev of ["uncaughtException", "unhandledRejection"]) {
  process.on(ev, async (e) => {
    console.error(e?.stack ?? e);
    if (e?.body) console.error(JSON.stringify(e.body).slice(0, 1500));
    await giveAllBack().catch((err) => console.error("giving back failed:", err?.message));
    process.exit(1);
  });
}

const genesis = await rpc.getGenesisHash().send();
if (genesis !== DEVNET_GENESIS) fail(`not devnet: ${genesis}`);
const before = await balance(FAUCET);
const RENT = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
const l0 = await leftIs(before - RENT - FEE, "before");
if (l0.nextAt !== null || BigInt(l0.amount) !== AMOUNT) fail("a network that never claimed", l0);
log(`faucet ${short(FAUCET)} holds ${sol(before)} SOL; the page is told ${sol(BigInt(l0.left))} left`);

// a claim: 0.1 SOL lands, paid by the faucet alone
const A = await fresh();
const ipA = net();
const t0 = Date.now();
const a = expect(await claim(A.address, ipA), 200);
log(`claim: ${short(A.address)} got ${sol(BigInt(a.lamports))} SOL in ${secs(t0)} s, tx ${a.sig}`);
if (BigInt(a.lamports) !== AMOUNT) fail("not 0.1 SOL", a);
if (Math.abs(a.nextAt - (t0 + DAY)) > 120_000) fail("the next claim isn't a day on", a);
const l1 = await left(ipA);
if (BigInt(l1.left) !== before - AMOUNT - FEE - RENT - FEE) fail("what's left didn't fall by the claim at once", l1);
if (l1.nextAt !== a.nextAt || (await left(net())).nextAt !== null) fail("the next claim isn't told to this network alone", l1);
log(`  the page is told ${sol(BigInt(l1.left))} left at once, and this network when it may ask again`);
if ((await balance(A.address)) !== AMOUNT) fail("the wallet doesn't hold 0.1 SOL");
const tx = await rpc.getTransaction(a.sig, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
const keys = tx.transaction.message.accountKeys;
const at = keys.indexOf(A.address);
const got = BigInt(tx.meta.postBalances[at]) - BigInt(tx.meta.preBalances[at]);
const paid = BigInt(tx.meta.preBalances[0]) - BigInt(tx.meta.postBalances[0]);
log(`  on chain: fee payer ${short(keys[0])}, the wallet +${sol(got)}, the faucet -${sol(paid)} (fee ${tx.meta.fee}), ${keys.length} accounts`);
if (keys[0] !== FAUCET || got !== AMOUNT || paid !== AMOUNT + BigInt(tx.meta.fee) || keys.length !== 3) fail("the transfer isn't the faucet's 0.1 SOL", tx.meta);

// refusals, each w/ when to ask again
const ipB = net();
const again = expect(await claim(A.address, ipB), 429, "This wallet claimed today.");
if (again.nextAt !== a.nextAt) fail("the same wallet's next claim differs", again);
log(`the same wallet from another network: ${again.status} "${again.error}" next ${new Date(again.nextAt).toISOString()}`);
const B = await fresh();
const sameNet = expect(await claim(B.address, ipA), 429, "Your network claimed today.");
if (sameNet.nextAt !== a.nextAt) fail("the network's next claim differs", sameNet);
log(`another wallet from the same network: ${sameNet.status} "${sameNet.error}"`);
const b = expect(await claim(B.address, ipB), 200);
log(`that wallet from its own network: paid, tx ${short(b.sig)}`);

// two wallets at once from one network: one paid, the other refused
const [C, D] = [await fresh(), await fresh()];
const ipC = net();
const both = await Promise.all([claim(C.address, ipC), claim(D.address, ipC)]);
const won = both.filter((r) => r.status === 200);
const lost = both.filter((r) => r.status === 429 && r.error === "Your network claimed today.");
if (won.length !== 1 || lost.length !== 1) fail("two at once from one network weren't one paid and one refused", both);
log(`two wallets at once from one network: ${both.map((r) => r.status).join(" and ")}`);

// bad asks
const bad = expect(await claim("not-an-address", net()), 400);
const self = expect(await claim(FAUCET, net()), 400);
const cross = expect(await claim((await fresh()).address, net(), { origin: "https://example.com", "sec-fetch-site": "cross-site" }), 403);
log(`refused: a bad address (${bad.error}), the faucet's own (${self.error}), a cross-site ask (${cross.error})`);

// the log: every paid claim, no network addresses
const lines = readFileSync(LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
for (const sig of [a.sig, b.sig, won[0].sig]) if (!lines.some((l) => l.sig === sig)) fail(`no log line for ${sig}`);
if (lines.some((l) => Object.keys(l).some((k) => !["at", "wallet", "lamports", "sig"].includes(k)))) fail("a log line holds more than the claim");
log(`log: ${lines.length} lines, this run's 3 claims in it, fields at/wallet/lamports/sig only`);

// every wallet gives its SOL back
const back = await giveAllBack();
const after = await balance(FAUCET);
log(`given back ${sol(back)} SOL; the faucet ${sol(before)} -> ${sol(after)}, spent ${sol(before - after)} on fees`);
if (before - after !== 6n * FEE) fail(`the faucet spent ${before - after}, not 3 claims' and 3 returns' fees`);
for (const w of wallets) if ((await balance(w.address)) !== 0n) fail(`${w.address} still holds SOL`);
await leftIs(after - RENT - FEE, "after the returns");
log("what's left follows the returns");
log("ok");
process.exit(0);
