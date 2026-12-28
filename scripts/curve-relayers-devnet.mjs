// the other relayers devnet's rings_curve trusts like ours for creates, trades, hand ins and stakes. set_relayers,
// signed by the deployer (the upgrade authority). payouts and refills stay with ours.
//   node scripts/curve-relayers-devnet.mjs --check          what the config lists: sends nothing
//   node scripts/curve-relayers-devnet.mjs [address ...]    lists exactly these, none clears the list. the first run
//                                                           after the upgrade also grows the config to its new size
import { address, getAddressDecoder, getAddressEncoder } from "@solana/kit";
import "./curve-devnet-id.mjs";
import { CONFIG, CURVE, disc, readConfig, setRelayerIx } from "./curve-ring.mjs";
import { deployerSigner, devnetRpc, heliusKey, sendSigned, signedTx } from "./curve-e2e.mjs";

const { KEY } = heliusKey();
const rpc = await devnetRpc(KEY);
const deployer = await deployerSigner();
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
const { sig, err } = await sendSigned(rpc, await signedTx(rpc, deployer, [ix]));
if (err) throw new Error(`${sig} failed`);
console.log("sent", sig, "|", show(await listed()));
