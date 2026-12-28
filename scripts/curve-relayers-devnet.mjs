// the other relayers devnet's rings_curve trusts like ours for creates, trades, hand ins and stakes. set_relayers,
// signed by the deployer (the upgrade authority). payouts and refills stay with ours.
//   node scripts/curve-relayers-devnet.mjs --check          what the config lists: sends nothing
//   node scripts/curve-relayers-devnet.mjs [address ...]    lists exactly these, none clears the list. the first run
//                                                           after the upgrade also grows the config to its new size
import { address } from "@solana/kit";
import "./curve-devnet-id.mjs";
import { CONFIG, CURVE, readConfig, readRelayers, setRelayersIx } from "./curve-ring.mjs";
import { deployerSigner, devnetRpc, heliusKey, sendSigned, signedTx } from "./curve-e2e.mjs";

const { KEY } = heliusKey();
const rpc = await devnetRpc(KEY);
const deployer = await deployerSigner();

const listed = async () => {
  const c = (await rpc.getAccountInfo(CONFIG, { encoding: "base64", commitment: "confirmed" }).send()).value;
  const d = Buffer.from(c.data[0], "base64");
  return { relayer: readConfig(d), size: d.length, others: readRelayers(d) };
};
const show = (c) => `config ${c.size} bytes | ours ${c.relayer} | others ${c.others.length ? c.others.join(", ") : "none"}`;

const now = await listed();
console.log("program", CURVE, "|", show(now));
if (process.argv.includes("--check")) process.exit(0);

const want = process.argv.slice(2).map((a) => address(a));
if (want.length > 16) throw new Error("16 relayers at most");
// a 41 byte config is from before the list, sending grows it
if (now.size > 41 && want.join() === now.others.join()) {
  console.log("nothing to change");
  process.exit(0);
}
const ix = await setRelayersIx({ payer: deployer.address, authority: deployer.address, relayers: want });
const { sig, err } = await sendSigned(rpc, await signedTx(rpc, deployer, [ix]));
if (err) throw new Error(`${sig} failed`);
console.log("sent", sig, "|", show(await listed()));
