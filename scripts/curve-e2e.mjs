// bits the devnet scripts share word for word. the service suites': SDK client, api and config check, history pages,
// board rows, crash handler, relay transport and clock, the wait for a relayed tx at "confirmed", the relayer's net
// over its txs, the throw on a refused reply, key-signed relay and settling retry. the ones that go to devnet straight:
// the Helius key, the SDK on Helius, their transport, the retry of a simulated refusal and the site's relayer key. the
// ops tools: the devnet rpc and a deployer-signed tx, sent and polled. for all of them the deployer key and the system
// transfer. the plain ones (sum, sleep, secs, sol, short, must, note and piece checks, outOf, a 1x1 png) are in
// curve-bits.mjs. whatever differs per suite (check, fail, refused, mustRelay, the service suite's simulate, redirect's
// cookie api) stays in that suite.
// nb: it loads ./curve-devnet-id.mjs before ring.mjs (which reads CURVE_ID once), so it runs on the test copy that
// .env.devnet.local names unless CURVE_ID is set. a script still imports curve-devnet-id.mjs before curve-ring.mjs.
// that's also why ring-local and the faucet suite dont import this file: ring-local takes curve-bits.mjs, the faucet
// keeps copies of its own
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { createSprClient } from "@heliuslabs/spr";
import { SignedTeePolicy } from "@heliuslabs/spr/client";
import { setting } from "./curve-devnet-id.mjs";
import { CURVE, SYSTEM, compileTx, keySignature, keySignedTx, readCurve, ringFetch, u64 } from "./curve-ring.mjs";
import { sleep } from "./curve-bits.mjs";

const CU = 400_000;
// a tx's ceiling, for what goes to devnet straight
const MAX_CU = 1_400_000;
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const HELIUS = "https://devnet.helius-rpc.com";
const b64 = (b) => Buffer.from(b).toString("base64");
const signerOf = async (file) => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(file, "utf8"))));

// the devnet deployer, the program's upgrade authority
export const deployerSigner = () => signerOf(new URL("../../onchain/.keys/devnet-deployer.json", import.meta.url));

// the site's relayer, if .env.devnet.local names its key file (from app/) and that file is here
export async function siteRelayerSigner() {
  const file = setting("RINGS_CURVE_RELAYER_KEY") && resolve(fileURLToPath(new URL("..", import.meta.url)), setting("RINGS_CURVE_RELAYER_KEY"));
  return file && existsSync(file) ? signerOf(file) : undefined;
}

// system program Transfer: u32 2, then the lamports as a u64 (LE)
export const transfer = (from, to, amount) => ({
  programAddress: SYSTEM,
  accounts: [{ address: from.address, role: AccountRole.WRITABLE_SIGNER }, { address: to, role: AccountRole.WRITABLE }],
  data: Buffer.concat([Buffer.from([2, 0, 0, 0]), u64(amount)]),
});

// the Helius key from .env.devnet.local. from here on a crash prints through hide(), so the key never shows; logs: true
// adds the last 25 lines of a failed tx's logs
export function heliusKey({ logs = false } = {}) {
  const KEY = setting("HELIUS_API_KEY");
  if (!KEY) throw new Error("HELIUS_API_KEY is not in web/.env.devnet.local");
  const hide = (s) => String(s).split(KEY).join("<key>");
  for (const ev of ["uncaughtException", "unhandledRejection"]) {
    process.on(ev, (e) => {
      console.error(hide(e?.stack ?? e));
      if (logs && e?.logs) console.error(e.logs.slice(-25).join("\n"));
      process.exit(1);
    });
  }
  return { KEY, hide };
}

// Helius's devnet rpc on that key, refused unless the cluster really is devnet
export async function devnetRpc(key) {
  const rpc = createSolanaRpc(`${HELIUS}/?api-key=${key}`);
  if ((await rpc.getGenesisHash().send()) !== DEVNET_GENESIS) throw new Error("this RPC is not devnet");
  return rpc;
}

// the ops tools' tx: instructions the payer signs, on a "confirmed" blockhash
export async function signedTx(rpc, payer, instructions) {
  const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  return signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    ),
  );
}

// sent w/ preflight, then polled till "confirmed" (~60 s). a tx that fails comes back w/ its err, the caller throws
export async function sendSigned(rpc, tx) {
  const sig = getSignatureFromTransaction(tx);
  await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
  for (let i = 0; ; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.err) return { sig, err: st.err };
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return { sig };
    if (i > 120) throw new Error(`not confirmed: ${sig}`);
    await sleep(500);
  }
}

// the SDK straight on Helius: its devnet rpc, indexer and prover on that key
export const heliusClient = (key) =>
  createSprClient({
    solanaRpcUrl: `${HELIUS}/?api-key=${key}`,
    indexerUrl: `${HELIUS}/v1/spr?api-key=${key}`,
    proverUrl: `${HELIUS}/v1/spr?api-key=${key}`,
    proofDataSource: "prover",
    proverTee: SignedTeePolicy.forNetwork("devnet"),
    fetch: ringFetch(),
  });

// the SDK set up like the app does it: rpc, indexer and prover all through the service's helius proxy
export const serviceClient = (origin) =>
  createSprClient({
    solanaRpcUrl: `${origin}/api/helius/rpc`,
    indexerUrl: `${origin}/api/helius/spr`,
    proverUrl: `${origin}/api/helius/spr`,
    proofDataSource: "prover",
    proverTee: SignedTeePolicy.forNetwork("devnet"),
    fetch: ringFetch(),
  });

// GET, or a json POST when there's a body. answers status + content type, plus the reply's fields when it's json
export const serviceApi = (origin) => async (path, body) => {
  const r = await fetch(`${origin}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const type = r.headers.get("content-type") ?? "";
  return { status: r.status, type, ...(type.includes("json") ? await r.json() : {}) };
};

// the service's /api/curve/config, once it's clear the service runs the program this script does
export async function serviceConfig(api) {
  const cfg = await api("/api/curve/config");
  if (cfg.status !== 200) throw new Error(`/api/curve/config: ${cfg.status} ${cfg.error}`);
  if (cfg.curve !== CURVE) throw new Error(`the service runs on ${cfg.curve}, this script on ${CURVE}`);
  return cfg;
}

// all of /api/curve/history, a page at a time
export const historyOf = (api) => async () => {
  const records = [];
  for (let from = 0; ;) {
    const page = await api(`/api/curve/history?from=${from}`);
    records.push(...page.records);
    if (page.next >= page.total) return records;
    from = page.next;
  }
};

// the coin's board row once ok() says it caught up, else the last one read (~40 s)
export const boardRow = (api) => async (mint, ok) => {
  let row;
  for (let i = 0; i < 40; i++) {
    if (i) await sleep(1_000);
    row = (await api("/api/curve/coins")).coins?.find((x) => x.mint === mint);
    if (row && ok(row)) return row;
  }
  return row;
};

// crash handler: the error (and the reply body if it carries one), then the sweep, then exit 1.
// a sweep that fails is dropped here. suites pass `() => sweep()` so a later `sweep = ...` still counts
export function onCrash(sweep) {
  for (const ev of ["uncaughtException", "unhandledRejection"]) {
    process.on(ev, async (e) => {
      console.error(e?.stack ?? e);
      if (e?.body) console.error(JSON.stringify(e.body).slice(0, 1500));
      await sweep().catch(() => {});
      process.exit(1);
    });
  }
}

// relay transport of the service suites (floor-service doesn't read the curve through it). trades get answered at
// "processed", so relay() keeps the newest slot it was answered at and curveOf() reads the curve from that slot on (same
// as the app), retrying while the node catches up. send/submit go out w/ preflight and give up after 120 polls (~60 s)
// without "confirmed". clock() is the chain's time at its newest confirmed slot
export function relayKit(rpc, api) {
  const wire = (ix) => ({ data: b64(ix.data), accounts: ix.accounts.map((a) => ({ address: a.address, role: a.role })) });
  let lastSlot = 0;
  const relay = async (ix, extra = {}) => {
    const r = await api("/api/curve/relay", { ix: wire(ix), ...extra });
    if (r.status === 200) lastSlot = Math.max(lastSlot, r.slot);
    return r;
  };
  async function send(instructions, signers) {
    const lifetime = (await rpc.getLatestBlockhash().send()).value;
    const tx = compileTx({ feePayer: signers[0].address, lifetime, instructions, cu: CU });
    return submit(await signTransaction(signers.map((s) => s.keyPair), tx));
  }
  async function submit(signed) {
    const sig = getSignatureFromTransaction(signed);
    await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64" }).send();
    for (let i = 0; i < 120; i++) {
      const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
      if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
        if (st.err) throw new Error(`${sig} failed: ${JSON.stringify(st.err)}`);
        return { sig, slot: st.slot };
      }
      await sleep(500);
    }
    throw new Error(`not confirmed: ${sig}`);
  }
  async function curveOf(c) {
    for (let tries = 0; ; tries++) {
      try {
        const got = await rpc.getAccountInfo(c.curve, { encoding: "base64", commitment: "processed", ...(lastSlot ? { minContextSlot: BigInt(lastSlot) } : {}) }).send();
        return readCurve(Buffer.from(got.value.data[0], "base64"));
      } catch (e) {
        if (tries >= 20) throw e;
        await sleep(150);
      }
    }
  }
  const clock = async () => Number(await rpc.getBlockTime(await rpc.getSlot({ commitment: "confirmed" }).send()).send());
  return { relay, send, submit, curveOf, clock };
}

// a relayed tx's reply once the tx is at "confirmed" (devnet can answer "processed" from a fork that loses), w/ the
// slot, logs and tx of the block that stays. ~60 s
export async function confirmedRelay(rpc, r) {
  for (let i = 0; i < 150; i++) {
    const st = (await rpc.getSignatureStatuses([r.sig]).send()).value[0];
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
      if (st.err) throw Object.assign(new Error(`${r.sig} failed once confirmed`), { body: r });
      let tx = null;
      for (let j = 0; !tx && j < 30; j++) {
        if (j) await sleep(300);
        tx = await rpc.getTransaction(r.sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
      }
      if (!tx) throw new Error(`no confirmed transaction for ${r.sig}`);
      return { ...r, slot: Number(st.slot), logs: tx.meta.logMessages, tx };
    }
    await sleep(400);
  }
  throw new Error(`not confirmed: ${r.sig}`);
}

// the fee payer's lamport change summed over the txs (the relayer's, for relayed ones)
export async function payerNet(rpc, sigs) {
  let net = 0n;
  for (const sig of sigs) {
    const t = await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
    net += BigInt(t.meta.postBalances[0]) - BigInt(t.meta.preBalances[0]);
  }
  return net;
}

// transport of the suites that go to devnet straight: a tx's whole CU ceiling, no preflight, up to 120 polls (~60 s)
// for "confirmed", then the SDK's own confirm. a tx that lands but fails throws w/ its sig, logs and the payer's
// balance change; one that lands comes back w/ what the tx itself shows
export function directKit(client) {
  const rpc = client.solanaRpc;

  async function compile(instructions, feePayer) {
    const lifetime = (await rpc.getLatestBlockhash().send()).value;
    return compileTx({ feePayer, lifetime, instructions, cu: MAX_CU });
  }

  async function send(instructions, signers) {
    return submit(await signTransaction(signers.map((s) => s.keyPair), await compile(instructions, signers[0].address)));
  }

  // a tx the SDK built, signed and sent like the rest
  async function sendBuilt(tx, signers) {
    return submit(await signTransaction(signers.map((s) => s.keyPair), tx));
  }

  async function submit(signed) {
    const sig = getSignatureFromTransaction(signed);
    await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", skipPreflight: true }).send();
    for (let i = 0; i < 120; i++) {
      const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
      if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
        const t = await rpc.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
        if (st.err) {
          const e = new Error(`${sig} failed: ${JSON.stringify(st.err, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
          e.sig = sig;
          e.logs = t?.meta?.logMessages ?? [];
          e.payer = BigInt(t?.meta?.postBalances?.[0] ?? 0) - BigInt(t?.meta?.preBalances?.[0] ?? 0);
          throw e;
        }
        await client.confirmTransaction(sig);
        const keys = t?.transaction?.message?.accountKeys ?? [];
        return {
          sig,
          slot: st.slot,
          cu: t?.meta?.computeUnitsConsumed,
          size: signed.messageBytes.length,
          logs: t?.meta?.logMessages ?? [],
          keys,
          signers: Number(t?.transaction?.message?.header?.numRequiredSignatures ?? 0),
          // the fee payer's balance change, read from the transaction itself
          payer: BigInt(t?.meta?.postBalances?.[0] ?? 0) - BigInt(t?.meta?.preBalances?.[0] ?? 0),
        };
      }
      await sleep(500);
    }
    throw new Error(`not confirmed: ${sig}`);
  }

  // signed and simulated, never sent, so a refusal costs nothing
  async function simulated(signed) {
    const r = await rpc.simulateTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", sigVerify: true, commitment: "confirmed" }).send();
    return { err: r.value.err, logs: r.value.logs ?? [] };
  }

  async function simulate(instructions, signers) {
    return simulated(await signTransaction(signers.map((s) => s.keyPair), await compile(instructions, signers[0].address)));
  }

  return { compile, send, sendBuilt, submit, simulate, simulated };
}

// build() (a simulation) again while its node doesn't know the blockhash yet, being behind the one that gave it. hit:
// it failed w/ want in its logs
export async function refusal(build, want) {
  let { err, logs } = await build();
  for (let i = 0; err === "BlockhashNotFound" && i < 5; i++) {
    await sleep(1_000);
    ({ err, logs } = await build());
  }
  return { hit: !!err && logs.some((l) => l.includes(want)), err, logs };
}

// a relay reply, or if the service refused it an error w/ the reply as e.body (onCrash prints it)
export function notRefused(r) {
  if (r.status !== 200) throw Object.assign(new Error(`relay refused: ${r.status} ${r.error} ${r.code ?? ""}`), { body: r });
  return r;
}

// keyRelay(ix, seed, extra) for one relayer: ix signed by its key (seed) and sent by the relayer, compiled the way the
// server compiles it. signed once more on a fresh blockhash if the server's node hadn't seen the first one
export const keyRelayer = (rpc, relay, relayer) => async (ix, seed, extra = {}) => {
  for (let tries = 0; ; tries++) {
    const lifetime = (await rpc.getLatestBlockhash({ commitment: "confirmed" }).send()).value;
    const tx = keySignedTx(ix, relayer, lifetime);
    const signed = { signature: b64(keySignature(tx, seed)), blockhash: lifetime.blockhash, lastValidBlockHeight: String(lifetime.lastValidBlockHeight) };
    const r = await relay(ix, { signed, ...extra });
    if (r.status === 400 && r.code === "Blockhash" && tries === 0) continue;
    return r;
  }
};

// make() again while the notes it spends are still settling (not indexed yet)
export const settled = async (make) => {
  for (let i = 0; ; i++) {
    try {
      return await make();
    } catch (e) {
      if (!e?.settling || i >= 5) throw e;
      await sleep(1_000);
    }
  }
};
