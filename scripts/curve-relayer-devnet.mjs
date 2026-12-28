// the curve's relayer on devnet: its own key file (made if missing, next to the deployer's), topped up to 0.3 devnet SOL
// by the deployer and named in the program's config by the deployer, the upgrade authority. every server that relays
// needs that key as its RINGS_CURVE_RELAYER_KEY after this.
//   node scripts/curve-relayer-devnet.mjs --check   says who the config names and what each holds: sends nothing
//   node scripts/curve-relayer-devnet.mjs
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import "./curve-devnet-id.mjs";
import { CONFIG, CURVE, readConfig, setRelayerIx } from "./curve-ring.mjs";
import { sol } from "./curve-bits.mjs";
import { deployerSigner, devnetRpc, heliusKey, sendSigned, signedTx, transfer } from "./curve-e2e.mjs";

const { KEY } = heliusKey();
const rpc = await devnetRpc(KEY);

const keys = (name) => new URL(`../../onchain/.keys/${name}`, import.meta.url);
const load = async (name) => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(keys(name), "utf8"))));
const FLOAT = 300_000_000n;
const balance = async (k) => (await rpc.getBalance(k, { commitment: "confirmed" }).send()).value;
const named = async () => {
  const c = (await rpc.getAccountInfo(CONFIG, { encoding: "base64", commitment: "confirmed" }).send()).value;
  return c && readConfig(Buffer.from(c.data[0], "base64"));
};

const check = process.argv.includes("--check");
const FILE = "devnet-curve-relayer.json";
if (!existsSync(keys(FILE))) {
  if (check) console.log("no relayer key yet");
  else {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const secret = privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32);
    const pub = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
    writeFileSync(keys(FILE), JSON.stringify([...secret, ...pub]), { mode: 0o600, flag: "wx" });
  }
}
const deployer = await deployerSigner();
const relayer = existsSync(keys(FILE)) ? await load(FILE) : undefined;
console.log("program", CURVE, "| deployer", deployer.address, sol(await balance(deployer.address)), "| relayer key", relayer?.address ?? "none", relayer ? sol(await balance(relayer.address)) : "", "| the config names", await named());
const ixs = [];
const has = check ? FLOAT : await balance(relayer.address);
if (has < FLOAT) ixs.push(transfer(deployer, relayer.address, FLOAT - has));
if (!check && (await named()) !== relayer.address) ixs.push(await setRelayerIx({ payer: deployer.address, authority: deployer.address, relayer: relayer.address }));
if (ixs.length) {
  const { sig, err } = await sendSigned(rpc, await signedTx(rpc, deployer, ixs));
  if (err) throw new Error(`${sig} failed`);
  console.log("sent", sig);
}
if (!check) console.log("the config names", await named(), "| relayer has", sol(await balance(relayer.address)), "| deployer has", sol(await balance(deployer.address)));
