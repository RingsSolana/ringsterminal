// bits the scripts share word for word: the service's SDK client, api and config check, the history pages, the crash
// handler, the system transfer, the relay transport, the key-signed relay and the settling retry of the service
// suites, and the Helius key + rpc of the scripts that go to devnet straight. whatever differs per suite (check, fail,
// refused, must, simulate, redirect's cookie api) stays in that suite.
// nb: it loads ./curve-devnet-id.mjs before ring.mjs (which reads CURVE_ID once), so it runs on the test copy that
// .env.devnet.local names unless CURVE_ID is set. a script still imports curve-devnet-id.mjs before curve-ring.mjs
import { AccountRole, createSolanaRpc, getBase64EncodedWireTransaction, getSignatureFromTransaction, signTransaction } from "@solana/kit";
import { createSprClient } from "@heliuslabs/spr";
import { SignedTeePolicy } from "@heliuslabs/spr/client";
import { compileUnsignedTransaction } from "@heliuslabs/spr/internal";
import { setting } from "./curve-devnet-id.mjs";
import { CURVE, SYSTEM, keySignature, keySignedTx, readCurve, ringFetch, u64 } from "./curve-ring.mjs";

const CU = 400_000;
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const b64 = (b) => Buffer.from(b).toString("base64");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const rpc = createSolanaRpc(`https://devnet.helius-rpc.com/?api-key=${key}`);
  if ((await rpc.getGenesisHash().send()) !== DEVNET_GENESIS) throw new Error("this RPC is not devnet");
  return rpc;
}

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

// relay transport of the service, redirect and rewards suites (floor-service takes send/submit only). trades get
// answered at "processed", so relay() keeps the newest slot it was answered at and curveOf() reads the curve from that
// slot on (same as the app), retrying while the node catches up. send/submit go out w/ preflight and give up after 120
// polls (~60 s) without "confirmed"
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
    const tx = compileUnsignedTransaction({ feePayer: signers[0].address, lifetime, instructions, setupInstructions: [], computeUnitLimit: CU });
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
  return { relay, send, submit, curveOf };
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
