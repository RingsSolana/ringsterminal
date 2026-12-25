// fee redirect e2e against the service (src/server/curveRedirect.ts) on devnet, the way a member's browser does it. two
// coins whose creator share goes to someone else: claim keys asked of POST /api/curve/redirect, coins made through
// /api/curve/relay. one pays an empty wallet by the service's own round, the other a GitHub account that claims after a
// sign-in at the stand-ins (scripts/.curve-mock-social.mjs). also: the member who made them can't claim them, a key asked
// for another pairing doesn't make a coin pay it, and the relayer comes out even. coins get closed after and the SOL
// goes back to the devnet deployer that funded it.
//   node scripts/.curve-mock-social.mjs 3131, and the service on 3101 with RINGS_CURVE_REDIRECT_KEY,
//   RINGS_CURVE_REDIRECT_MIN=1000000, RINGS_CURVE_REDIRECT_EVERY=5 and the stand-in settings (RINGS_GITHUB_*, RINGS_X_*),
//   then: node scripts/curve-redirect-e2e.mjs [origin] [stand-ins]   (defaults http://127.0.0.1:3101 and :3131)
//   ~15 min, ~0.08 devnet SOL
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
  CREATOR, CURVE, KEY_MESSAGE, RingWallet, closeCurveIx, createCost, createIx, curveAccounts, rewardsEvent, tradingAt,
} from "./curve-ring.mjs";
import { fund } from "./curve-fund.mjs";
import { historyOf, keyRelayer, relayKit, serviceClient, serviceConfig, transfer } from "./curve-e2e.mjs";

const ORIGIN = process.argv[2] ?? "http://127.0.0.1:3101";
const STAND = process.argv[3] ?? "http://127.0.0.1:3131";
const KEY_SEND = 10_000n;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sol = (l) => (Number(l) / 1e9).toFixed(9);
const short = (a) => `${String(a).slice(0, 4)}…${String(a).slice(-4)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (what) => {
  console.error("FAILED:", what);
  process.exitCode = 1;
};
const check = (label, ok, ...more) => {
  log(`${ok ? "ok  " : "FAIL"} ${label}`, ...more);
  if (!ok) process.exitCode = 1;
};
// on a crash: SOL back to the deployer and the coins closed (a failed sweep gets logged, unlike the other suites)
let sweep = async () => {};
for (const ev of ["uncaughtException", "unhandledRejection"]) {
  process.on(ev, async (e) => {
    console.error(e?.stack ?? e);
    if (e?.body) console.error(JSON.stringify(e.body).slice(0, 1500));
    await sweep().catch((x) => console.error("sweep:", x?.message ?? x));
    process.exit(1);
  });
}

const jar = new Map();
const keep = (res) => {
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [kv] = c.split(";");
    const at = kv.indexOf("=");
    const [k, v] = [kv.slice(0, at), kv.slice(at + 1)];
    if (/Max-Age=0/i.test(c) || v === "") jar.delete(k);
    else jar.set(k, v);
  }
};
const cookies = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
const api = async (path, body, { cookie = false } = {}) => {
  const headers = { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie && jar.size ? { cookie: cookies() } : {}) };
  const r = await fetch(`${ORIGIN}${path}`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
  if (cookie) keep(r);
  const type = r.headers.get("content-type") ?? "";
  return { status: r.status, type, ...(type.includes("json") ? await r.json() : {}) };
};
const refused = (label, r, want) => check(`refused ${label}`, r.status >= 400 && (r.error === want || r.code === want || String(r.error ?? "").includes(want)), `${r.status} ${r.code ?? ""} ${r.error ?? ""}`);

const cfg = await serviceConfig(api);
const relayer = cfg.relayer;
const kinds = await api("/api/curve/redirect");
check("the service sends shares to wallets, GitHub and X accounts", ["wallet", "github", "x"].every((k) => kinds.kinds?.includes(k)), JSON.stringify(kinds.kinds));
if (!kinds.kinds?.length) throw new Error("the fee redirect is off on this service");
const client = await serviceClient(ORIGIN);
const rpc = client.solanaRpc;
const { relay, send, submit, curveOf } = relayKit(rpc, api);
// relay or throw, the reply rides along as e.body
async function must(ix, extra) {
  const r = await relay(ix, extra);
  if (r.status !== 200) throw Object.assign(new Error(`relay refused: ${r.status} ${r.error} ${r.code ?? ""}`), { body: r });
  return r;
}
const deployer = await createKeyPairSignerFromBytes(
  Uint8Array.from(JSON.parse(readFileSync(new URL("../../onchain/.keys/devnet-deployer.json", import.meta.url), "utf8"))),
);
const balance = async (a) => BigInt((await rpc.getBalance(a, { commitment: "confirmed" }).send()).value);
const start = await balance(deployer.address);
log("service at", ORIGIN, "| relayer", short(relayer), "| deployer has", sol(start), "SOL");

const clock = async () => Number(await rpc.getBlockTime(await rpc.getSlot({ commitment: "confirmed" }).send()).send());
// who's lamport change in tx sig, null if who isn't in it
async function netOf(sig, who) {
  const tx = await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
  const i = tx.transaction.message.accountKeys.indexOf(who);
  return i < 0 ? null : BigInt(tx.meta.postBalances[i]) - BigInt(tx.meta.preBalances[i]);
}
const settled = async (make) => {
  for (let i = 0; ; i++) {
    try {
      return await make();
    } catch (e) {
      // "Too small to cover": the curve was read a moment before the buy showed up there
      if (!(e?.settling || /Too small to cover/.test(e?.message ?? "")) || i >= 5) throw e;
      await sleep(1_000);
    }
  }
};
const served = historyOf(api);
// ix signed by its key, sent by the relayer; once more on a new blockhash if the server's node didn't know the first
const keyRelay = keyRelayer(rpc, relay, relayer);

// ---- who the shares go to: an empty wallet, and GitHub's octocat (583231 at the stand-in)
const dave = await generateKeyPairSigner();
const eve = await generateKeyPairSigner();
const daveLook = await api(`/api/curve/redirect?kind=wallet&name=${dave.address}`);
check("an empty wallet can be paid", daveLook.status === 200 && daveLook.id === dave.address);
refused("the relayer as the wallet", await api(`/api/curve/redirect?kind=wallet&name=${relayer}`), "one of Rings' own");
refused("a program's address", await api(`/api/curve/redirect?kind=wallet&name=${CURVE}`), "a program's");
const octo = await api("/api/curve/redirect?kind=github&name=https://github.com/octocat");
check("a GitHub handle, pasted as a link, finds its account", octo.status === 200 && octo.id === "583231" && octo.name === "octocat", octo.display);
refused("a GitHub organization", await api("/api/curve/redirect?kind=github&name=test-community"), "an organization");
refused("a handle nobody has", await api("/api/curve/redirect?kind=x&name=nobody_has_this"), "There is no X account");

// ---- carol: a public wallet that enters once, her ring keys from one signature of KEY_MESSAGE
const carol = await generateKeyPairSigner();
await send([transfer(deployer, carol.address, 620_000_000n)], [deployer]);
const signature = await signBytes(carol.keyPair.privateKey, new TextEncoder().encode(KEY_MESSAGE));
const C = await RingWallet.fromSignature(client, signature);
C.proofFee = BigInt(cfg.proofFee);
await C.scan(await served());
await fund(C, { wallet: carol.address, amount: 600_000_000n, relayer, deposit: async (tx) => submit(await signTransaction([carol.keyPair], tx)), relay: must });
const coins = [];
sweep = async () => {
  for (const x of coins) {
    const held = C.balance(x.mint);
    if (held > 0n) await sell(x, held).catch(() => {});
  }
  const out = await settled(() => C.exitInPieces({ to: deployer.address, amount: C.balance(SOL_MINT), relayer })).catch(() => []);
  for (const p of out) await relay(p.ix).catch(() => {});
  for (const x of coins) await send([await closeCurveIx({ authority: deployer.address, mint: x.mint, to: deployer.address })], [deployer]).catch((e) => log(`close ${short(x.mint)}: ${String(e?.message ?? e).slice(0, 200)}`));
  for (const w of [carol, dave, eve]) {
    const left = await balance(w.address);
    if (left > 5_000n) await send([transfer(w, deployer.address, left - 5_000n)], [w]).catch(() => {});
  }
};
log("carol entered 0.6 SOL | ring SOL", sol(C.balance(SOL_MINT)));

// ---- two coins, made with the claim keys the service hands out for them
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const rent0 = BigInt(await rpc.getMinimumBalanceForRentExemption(0n).send());
async function makeCoin(name, symbol, to) {
  const seed = randomBytes(32);
  const mint = (await createKeyPairSignerFromPrivateKeyBytes(seed)).address;
  const meta = await api("/api/curve/meta", { mint, name, symbol, description: "Its rewards go to someone else, on devnet.", image: { type: "png", data: png.toString("base64") } });
  if (meta.status !== 200) throw new Error(`meta: ${meta.status} ${meta.error}`);
  const asked = await api("/api/curve/redirect", { mint, to });
  if (asked.status !== 200) throw Object.assign(new Error(`redirect: ${asked.status} ${asked.error}`), { body: asked });
  // a second pairing asked for the same coin: the coin names one key and only that one gets paid
  const other = await api("/api/curve/redirect", { mint, to: { kind: "wallet", id: eve.address } });
  check(`a second pairing for ${symbol} gets a key of its own`, other.status === 200 && other.key !== asked.key);
  const c = await curveAccounts(mint);
  const cost = (await createCost(client)) + rent0;
  const pay = await settled(() => C.withdrawal({ asset: SOL_MINT, amount: cost, to: c.solVault, payer: relayer, trade: { side: "create", mint, creator: true, key: asked.key } }));
  const r = await must(await createIx(c, relayer, pay, { name, symbol, uri: meta.uri, opening: null, rewards: "creator" }), { mintSeed: seed.toString("base64") });
  C.settle(pay.spends, pay.rest);
  await C.refreshAssets();
  const x = { mint, c, r, key: asked.key, to: asked.to, own: C.signKey(C.payKey("creator", pay.spends)), ownId: C.payKey("creator", pay.spends) };
  coins.push(x);
  const set = rewardsEvent(r.logs);
  check(`${symbol} names the service's key for ${to.kind === "wallet" ? "the wallet" : `@${to.name}`}`, set?.kind === CREATOR && set?.key === asked.key && (await curveOf(c)).rewards?.key === asked.key);
  refused(`a key for ${symbol} once it's made`, await api("/api/curve/redirect", { mint, to }), "made already");
  // its page knows right away who it pays, a coin just asked for doesn't wait on the 20 s read
  const t0 = Date.now();
  let named;
  while (!(named = (await api(`/api/curve/coins/${mint}`)).coin?.redirect) && Date.now() - t0 < 15_000) await sleep(500);
  check(`${symbol}'s page names who it pays ${((Date.now() - t0) / 1000).toFixed(1)} s after it's made`, named?.id === asked.to.id && Date.now() - t0 < 8_000, JSON.stringify(named));
  return x;
}
const W = await makeCoin("Redirect Wallet", "RDW", { kind: "wallet", id: dave.address });
const G = await makeCoin("Redirect GitHub", "RDG", { kind: "github", id: octo.id, name: octo.name });
refused("a GitHub account named under another number", await api("/api/curve/redirect", { mint: (await generateKeyPairSigner()).address, to: { kind: "github", id: "1", name: "octocat" } }), "has changed");

// the board and the coin page say who each one pays
const findRow = async (mint) => {
  for (let i = 0; ; i++) {
    const row = (await api("/api/curve/coins")).coins?.find((x) => x.mint === mint);
    if (row?.redirect || i >= 15) return row;
    await sleep(2_000);
  }
};
const rowW = await findRow(W.mint), rowG = await findRow(G.mint);
check("the board names the wallet", rowW?.redirect?.kind === "wallet" && rowW.redirect.id === dave.address && rowW.feeBps === 150, JSON.stringify(rowW?.redirect));
check("the board names the GitHub account", rowG?.redirect?.kind === "github" && rowG.redirect.id === "583231" && rowG.redirect.name === "octocat", JSON.stringify(rowG?.redirect));
const pictured = rowG?.redirect?.avatar ?? "";
const picture = pictured ? await fetch(ORIGIN + pictured) : null;
check("with its picture, from the service", /^\/api\/curve\/account\/github\/583231\?v=[0-9a-f]{12}$/.test(pictured) && picture?.status === 200 && picture.headers.get("content-type") === "image/png" && (await picture.arrayBuffer()).byteLength > 100, pictured);
check("a wallet has none, and an account no coin pays isn't found", rowW?.redirect?.avatar === null && (await fetch(`${ORIGIN}/api/curve/account/github/1`)).status === 404);

// ---- trades: 0.7% of each goes into the share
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
for (const x of [W, G]) {
  await buy(x, 120_000_000n);
  await sell(x, C.balance(x.mint));
}
const heldW = (await curveOf(W.c)).rewards.held, heldG = (await curveOf(G.c)).rewards.held;
log("shares held: RDW", sol(heldW), "| RDG", sol(heldG));
if (heldW < 1_000_000n || heldG < 1_000_000n) fail("too little was traded for a payout");

// the member who made them can't claim: the coins name the service's keys, not hers
const mine = C.claimIx(W.c, { mint: W.mint, key: W.own.address, id: W.ownId, claims: new Map() }, { relayer, relayFee: KEY_SEND, index: 0 });
refused("the creator's own key claiming", await keyRelay(mine, W.own.seed), "NotCreator");

// ---- the wallet: paid by the service's round (every 5 min here), claim and payout both sent by its relayer
log("waiting for the service's round to pay", short(dave.address), "...");
let paidW;
for (const until = Date.now() + 12 * 60_000; Date.now() < until; ) {
  const page = await api(`/api/curve/coins/${W.mint}`);
  paidW = page.payouts?.find((p) => p.state === "sent");
  if (paidW) break;
  await sleep(10_000);
}
check("the wallet's share went out by itself", !!paidW, JSON.stringify(paidW));
if (paidW) {
  const got = await balance(dave.address);
  const after = (await curveOf(W.c)).rewards;
  check("the wallet got the share less the claim's and the payout's network fees", got === heldW - KEY_SEND - 10_000n && BigInt(paidW.amount) === got, sol(got), "of", sol(heldW));
  check("the coin holds nothing more for it, and counts it paid", after.held === 0n && after.paid === heldW - KEY_SEND && after.claims === 1);
  check("the relayer came out even on the payout", (await netOf(paidW.sig, relayer)) === 0n);
  // the board's totals are read again every 20 s, so it may take that long
  let row;
  for (const t0 = Date.now(); Date.now() - t0 < 30_000; await sleep(2_000)) {
    row = (await api("/api/curve/coins")).coins?.find((x) => x.mint === W.mint);
    if (row?.redirect?.paid === paidW.amount) break;
  }
  check("the board counts it paid", row?.redirect?.paid === paidW.amount, row?.redirect?.paid);
}

// ---- the GitHub account: signs in at the stand-in, then claims to a wallet of its choice
await fetch(`${STAND}/as`, { method: "POST", body: JSON.stringify({ github: "octocat" }) });
let res = await fetch(`${ORIGIN}/api/curve/claim/login?kind=github`, { redirect: "manual" });
keep(res);
res = await fetch(res.headers.get("location"), { redirect: "manual" });
res = await fetch(res.headers.get("location"), { redirect: "manual", headers: { cookie: cookies() } });
keep(res);
check("the sign-in comes back to the claim page", res.status === 302 && /\/claim$/.test(res.headers.get("location") ?? ""), res.headers.get("location"));
const me = await api("/api/curve/claim", undefined, { cookie: true });
const mineG = me.coins?.find((x) => x.mint === G.mint);
check("signed in as octocat, the account sees what RDG holds for it", me.account?.name === "octocat" && BigInt(mineG?.held ?? 0) === heldG, JSON.stringify(me.account?.name), mineG?.held);
check("and nothing of RDW's", !me.coins?.some((x) => x.mint === W.mint));
refused("a claim to a program's address", await api("/api/curve/claim", { action: "claim", wallet: CURVE }, { cookie: true }), "a program's");
const asked = await api("/api/curve/claim", { action: "claim", wallet: eve.address }, { cookie: true });
check("the claim is taken", asked.status === 200 && asked.claims === 1, JSON.stringify(asked));
let paidG;
for (const until = Date.now() + 5 * 60_000; Date.now() < until; ) {
  const now = await api("/api/curve/claim", undefined, { cookie: true });
  paidG = now.payments?.find((p) => p.mint === G.mint && p.state === "sent");
  if (paidG) break;
  await sleep(5_000);
}
check("the account's share went out to its wallet", !!paidG, JSON.stringify(paidG));
if (paidG) {
  const got = await balance(eve.address);
  check("its wallet got the share less the two network fees", got === heldG - KEY_SEND - 10_000n && BigInt(paidG.amount) === got, sol(got), "of", sol(heldG));
  check("the relayer came out even", (await netOf(paidG.sig, relayer)) === 0n);
}
refused("a second claim with nothing left", await api("/api/curve/claim", { action: "claim", wallet: eve.address }, { cookie: true }), "Nothing is ready");
const out = await api("/api/curve/claim", { action: "signout" }, { cookie: true });
check("signed out", out.status === 200 && (await api("/api/curve/claim", undefined, { cookie: true })).account === null);
refused("a claim once signed out", await api("/api/curve/claim", { action: "claim", wallet: eve.address }, { cookie: true }), "sign-in has ended");

// ---- the end: everything sold and out, coins closed, wallets emptied back to the deployer
await sweep();
sweep = async () => {};
for (const x of coins) {
  const v = (await rpc.getAccountInfo(x.c.curve, { encoding: "base64", commitment: "confirmed" }).send()).value;
  check(`${short(x.mint)} closed`, v === null);
}
const end = await balance(deployer.address);
log("devnet SOL spent:", sol(start - end));
log(process.exitCode ? "SOME CHECKS FAILED" : "ALL PASSED");
