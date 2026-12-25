// the other relayers devnet's rings_curve trusts like ours for creates, trades, hand ins and stakes. set_relayers,
// signed by the deployer (the upgrade authority). payouts and refills stay with ours.
//   node scripts/curve-relayers-devnet.mjs --check          what the config lists: sends nothing
//   node scripts/curve-relayers-devnet.mjs [address ...]    lists exactly these, none clears the list. the first run
//                                                           after the upgrade also grows the config to its new size
import { readFileSync } from "node:fs";
import {
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import "./curve-devnet-id.mjs";
import { CONFIG, CURVE, disc, readConfig, setRelayerIx } from "./curve-ring.mjs";
import { devnetRpc, heliusKey } from "./curve-e2e.mjs";

const { KEY } = heliusKey();
const rpc = await devnetRpc(KEY);
const keys = (name) => new URL(`../../onchain/.keys/${name}`, import.meta.url);
const deployer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(keys("devnet-deployer.json"), "utf8"))));
const enc = getAddressEncoder();
const dec = getAddressDecoder();

// config: disc, relayer, bump, then a u32 count and the keys. 41 bytes = one from before the list
const listed = async () => {
  const c = (await rpc.getAccountInfo(CONFIG, { encoding: "base64", commitment: "confirmed" }).send()).value;
  const d = Buffer.from(c.data[0], "base64");
  const n = d.length > 41 ? d.readUInt32LE(41) : 0;
  const others = Array.from({ length: n }, (_, i) => dec.decode(d.subarray(45 + 32 * i, 77 + 32 * i)));
  return { relayer: readConfig(d), size: d.length, others };
};
const show = (c) => `config ${c.size} bytes | ours ${c.relayer} | others ${c.others.length ? c.others.join(", ") : "none"}`;

const now = await listed();
console.log("program", CURVE, "|", show(now));
if (process.argv.includes("--check")) process.exit(0);

const want = process.argv.slice(2).map((a) => address(a));
if (want.length > 16) throw new Error("16 relayers at most");
if (now.size > 41 && want.join() === now.others.join()) {
  console.log("nothing to change");
  process.exit(0);
}
const count = Buffer.alloc(4);
count.writeUInt32LE(want.length);
// same accounts as set_relayer
const ix = {
  ...(await setRelayerIx({ payer: deployer.address, authority: deployer.address, relayer: deployer.address })),
  data: Buffer.concat([disc("set_relayers"), count, ...want.map((a) => Buffer.from(enc.encode(a)))]),
};
const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
const tx = await signTransactionMessageWithSigners(
  pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(deployer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions([ix], m),
  ),
);
const sig = getSignatureFromTransaction(tx);
await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
for (let i = 0; ; i++) {
  const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
  if (st?.err) throw new Error(`${sig} failed`);
  if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") break;
  if (i > 120) throw new Error(`not confirmed: ${sig}`);
  await new Promise((r) => setTimeout(r, 500));
}
console.log("sent", sig, "|", show(await listed()));
