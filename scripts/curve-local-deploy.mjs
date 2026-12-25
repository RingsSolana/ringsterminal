// loads a program into the local surfpool at a fixed address, 128 KiB per write:
//   node scripts/curve-local-deploy.mjs <program id> <.so path>
import { readFileSync } from "node:fs";

const RPC = "http://127.0.0.1:8899";
const [id, path] = process.argv.slice(2);
const rpc = async (method, params) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
};

const so = readFileSync(path);
const CHUNK = 128 * 1024;
for (let off = 0; off < so.length; off += CHUNK) {
  await rpc("surfnet_writeProgram", [id, so.subarray(off, off + CHUNK).toString("hex"), off]);
}
const info = await rpc("getAccountInfo", [id, { encoding: "base64" }]);
const v = info?.value;
console.log(id, "bytes", so.length, "executable", v?.executable, "owner", v?.owner, "data", v ? Buffer.from(v.data[0], "base64").length : 0);
