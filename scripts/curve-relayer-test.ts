// which keys the curve's config lets relay (relayerRole in ring.mjs), offline:
//   npx tsx scripts/curve-relayer-test.ts
import assert from "node:assert/strict";
import { getAddressDecoder } from "@solana/kit";
import { readConfig, readRelayers, relayerRole } from "@/lib/curve/ring.mjs";

const key = (n: number) => new Uint8Array(32).fill(n);
const name = (n: number) => getAddressDecoder().decode(key(n));
// a config as lib.rs lays it out: discriminator, relayer, bump, then the list on accounts that have grown to hold it
function config(main: number, others?: number[], size = 557) {
  const d = Buffer.alloc(others ? size : 41);
  d.set(key(main), 8);
  d[40] = 254;
  if (others) {
    d.writeUInt32LE(others.length, 41);
    others.forEach((n, i) => d.set(key(n), 45 + 32 * i));
  }
  return d;
}

const before = config(1);
assert.equal(readConfig(before), name(1));
assert.deepEqual(readRelayers(before), []);
assert.equal(relayerRole(before, name(1)), "main");
assert.equal(relayerRole(before, name(2)), null);
console.log("ok    a config from before the list trusts its relayer only");

const none = config(1, []);
assert.equal(relayerRole(none, name(1)), "main");
assert.equal(relayerRole(none, name(2)), null);
// the space left for more partners is zeros, which is the system program's address
assert.equal(relayerRole(none, name(0)), null);
console.log("ok    an empty list adds no one, the zeros behind it aren't a key");

const full = config(1, Array.from({ length: 16 }, (_, i) => i + 2));
for (let n = 2; n <= 17; n++) assert.equal(relayerRole(full, name(n)), "partner");
assert.equal(relayerRole(full, name(18)), null);
assert.equal(relayerRole(full, name(1)), "main");
console.log("ok    all 16 partners are partners, the main relayer stays the main one");

assert.equal(relayerRole(config(1, [1, 2]), name(1)), "main");
console.log("ok    the main relayer listed as a partner too is still the main one");

// taken off again: the program leaves the old bytes behind the shorter list
const off = config(1, [2, 3]);
off.writeUInt32LE(1, 41);
assert.equal(relayerRole(off, name(2)), "partner");
assert.equal(relayerRole(off, name(3)), null);
console.log("ok    a partner taken off the list is out, whatever bytes are left behind it");
console.log("all good");
