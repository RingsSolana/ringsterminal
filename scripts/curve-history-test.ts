// the curve's history on the server (src/server/curveHistory.ts) against a stand-in node, offline:
//   npx tsx scripts/curve-history-test.ts [part of a test name, to run only those]
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { SHIELDED_POOL_PROGRAM_ID } from "@heliuslabs/spr";
import { getBase58Decoder, SolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR } from "@solana/kit";
import * as ring from "@/lib/curve/ring.mjs";
import { blockOf, headOf, openLog, pageOf, syncLog, type CurveLog } from "@/server/curveHistory";

const b58 = getBase58Decoder();
const OTHER = "ComputeBudget111111111111111111111111111111";

// -------------------------------------------------------------- a chain ----
type Tx = { sig: string; slot: number; err?: unknown; tx: ring.LandedCurveTx };
let made = 0;
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (seed * 31 + i * 7 + (seed >> (i % 24))) & 255);
// kinds: enter (an entry), nothing (an entry of 0), setting (a curve tx w/ nothing for a ring), named (only names the
// curve), through (an entry made through another program's call), beside (a deposit that program makes on it's own
// next to a curve call)
function tx(kind: "enter" | "nothing" | "setting" | "named" | "through" | "beside", { slot = ++made, err = null as unknown } = {}): Tx {
  const n = ++made;
  const sig = b58.decode(Uint8Array.from([...bytes(60, n), n & 255, (n >> 8) & 255, (n >> 16) & 255, 7]));
  const call = new Uint8Array(5 + 104 + 80);
  call.set([ring.RING_DEPOSIT, 0, 0, 0, 0]);
  call.set(bytes(64, n), 5);
  new DataView(call.buffer).setBigUint64(5 + 64, kind === "nothing" ? 0n : BigInt(n), true);
  const keys = ["11111111111111111111111111111111", ring.CURVE, SHIELDED_POOL_PROGRAM_ID, OTHER, ring.RING_CONFIG];
  const deposit = { programIdIndex: 2, accounts: [0, 0, kind === "beside" ? 0 : 4, 0, 0, 0], data: b58.decode(call) };
  const others = kind === "through" || kind === "beside";
  const inner = kind === "setting" || kind === "named" ? [] : [{ index: 0, instructions: [...(others ? [{ programIdIndex: 1, accounts: [0], data: "" }] : []), deposit] }];
  return {
    sig, slot, err,
    tx: {
      slot, blockTime: 1_700_000_000 + slot,
      transaction: { signatures: [sig], message: { accountKeys: keys, instructions: [{ programIdIndex: kind === "named" || others ? 3 : 1, accounts: [1], data: "" }] } },
      meta: { err, innerInstructions: inner, logMessages: [], loadedAddresses: { writable: [], readonly: [] } },
    },
  };
}

class Node {
  asked = { lists: 0, txs: 0 };
  // set to fail on purpose: return an error to throw it, null to answer a tx w/ nothing, undefined to answer as usual
  fault?: (what: "list" | "tx", sig?: string) => unknown;
  hidden = new Set<string>();
  constructor(public chain: Tx[]) {}
  rpc = {
    getSignaturesForAddress: (_: unknown, { limit, before, until }: { limit: number; before?: string; until?: string }) => ({
      send: async () => {
        this.asked.lists++;
        const bad = this.fault?.("list");
        if (bad) throw bad;
        const list = this.chain.filter((t) => !this.hidden.has(t.sig)).reverse();
        const from = before ? list.findIndex((t) => t.sig === before) + 1 : 0;
        const end = until ? list.findIndex((t) => t.sig === until) : -1;
        return list.slice(from, end < 0 ? undefined : end).slice(0, limit).map((t) => ({ signature: t.sig, slot: BigInt(t.slot), err: t.err ?? null }));
      },
    }),
    getTransaction: (sig: string) => ({
      send: async () => {
        this.asked.txs++;
        const bad = this.fault?.("tx", sig);
        if (bad === null) return null;
        if (bad) throw bad;
        return this.chain.find((t) => t.sig === sig)?.tx ?? null;
      },
    }),
  } as never;
}
const http = (statusCode: number) => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode, message: `HTTP ${statusCode}`, headers: new Headers() } as never);

// -------------------------------------------------------------- helpers ----
const dirs: string[] = [];
const folder = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), "curve-history-"))) - 1];
const never = () => false;
const sync = (log: CurveLog, node: Node, idle: (sig: string, slot: number) => boolean = never) => syncLog(log, node.rpc, idle);
// everything a page gets: the blocks, then the newest records
async function served(log: CurveLog): Promise<string[]> {
  const head = JSON.parse(headOf(log));
  const out: { sig: string }[] = [];
  for (const b of head.blocks) out.push(...JSON.parse(gunzipSync((await blockOf(log, b))!).toString()).records);
  out.push(...head.records);
  assert.equal(out.length, head.total);
  return out.map((r) => r.sig);
}
async function byNumber(log: CurveLog, from = 0): Promise<string[]> {
  const out: string[] = [];
  for (;;) {
    const p = JSON.parse(await pageOf(log, from));
    out.push(...p.records.map((r: { sig: string }) => r.sig));
    if (!p.records.length || p.next >= p.total) return out;
    from = p.next;
  }
}
const sigs = (list: Tx[]) => list.map((t) => t.sig);
// what a page starts from, and whether it's told it may be behind
const head = (log: CurveLog) => {
  const { behind = false, ...h } = JSON.parse(headOf(log));
  return { behind, h };
};
const many = (n: number, kind: Parameters<typeof tx>[0] = "enter") => Array.from({ length: n }, () => tx(kind));
// console.error / warn land here instead of on the screen
const said: string[] = [];
console.error = (...a: unknown[]) => void said.push(a.join(" "));
console.warn = (...a: unknown[]) => void said.push(a.join(" "));
const tests: [string, () => Promise<void>][] = [];
const test = (name: string, run: () => Promise<void>) => tests.push([name, run]);

// -------------------------------------------------------------- tests ----
test("the first reading: all of it in order, in blocks, and nothing served before it's done", async () => {
  const chain = many(2_345);
  chain.splice(700, 0, tx("enter", { err: { InstructionError: [0, "x"] } }), tx("nothing"), tx("setting"), tx("named"));
  const node = new Node(chain);
  const dir = folder();
  const log = await openLog(dir, "devnet");
  assert.equal(log.filling, true);
  await sync(log, node);
  assert.equal(log.filling, false);
  const want = sigs(chain.filter((_, i) => i < 700 || i > 703));
  assert.deepEqual(await served(log), want);
  assert.deepEqual(await byNumber(log), want);
  assert.equal(log.blocks.length, 2);
  assert.ok(existsSync(join(dir, "history-devnet.jsonl")) && !existsSync(join(dir, "history-devnet.jsonl.part")));
  for (const from of [0, 1, 999, 1_000, 1_001, 1_500, 2_000, 2_344, 2_345, 9_999, -5, NaN]) {
    const p = JSON.parse(await pageOf(log, from));
    const start = Math.max(0, Math.min(Math.floor(from) || 0, want.length));
    assert.deepEqual([p.from, p.next, p.total], [start, Math.min(start + 1_000, want.length), want.length]);
    assert.deepEqual(p.records.map((r: { sig: string }) => r.sig), want.slice(start, start + 1_000));
  }
  // nothing asked twice: each tx once, none for the failed one
  assert.equal(node.asked.txs, chain.length - 1);
});

test("a restart: the same blocks, nothing read again", async () => {
  const chain = [...many(1_500), tx("named"), tx("setting"), ...many(700)];
  const node = new Node(chain);
  const dir = folder();
  const a = await openLog(dir, "devnet");
  await sync(a, node);
  assert.equal((await served(a)).length, 2_200);
  const was = { head: head(a), asked: node.asked.txs, files: readdirSync(a.dir).map((f) => [f, statSync(join(a.dir, f)).mtimeMs]) };
  const b = await openLog(dir, "devnet");
  assert.deepEqual(head(b), { ...was.head, behind: true });
  await sync(b, node);
  assert.deepEqual(head(b), was.head);
  assert.equal(node.asked.txs, was.asked);
  assert.deepEqual(readdirSync(b.dir).map((f) => [f, statSync(join(b.dir, f)).mtimeMs]), was.files);
  assert.equal(b.board.length, a.board.length);
});

test("a block's name and bytes don't change as more comes", async () => {
  const node = new Node(many(1_200));
  const log = await openLog(folder(), "devnet");
  await sync(log, node);
  const [first] = log.blocks;
  const bytesOf = await blockOf(log, first);
  for (let i = 0; i < 5; i++) {
    node.chain.push(...many(450));
    await sync(log, node);
  }
  assert.equal(log.blocks[0], first);
  assert.deepEqual(await blockOf(log, first), bytesOf);
  assert.deepEqual(await served(log), sigs(node.chain));
  assert.deepEqual(await byNumber(log, 950), sigs(node.chain).slice(950));
});

test("stopped in the first reading: it goes on from there", async () => {
  const node = new Node(many(900));
  const dir = folder();
  const a = await openLog(dir, "devnet");
  node.fault = (what) => (what === "tx" && node.asked.txs > 450 ? new Error("gone") : undefined);
  await assert.rejects(sync(a, node), /keeps failing: gone/);
  assert.equal(a.filling, true);
  const held = a.lines.length;
  assert.ok(held >= 400 && held <= 460, String(held));
  node.fault = undefined;
  node.asked.txs = 0;
  const b = await openLog(dir, "devnet");
  assert.equal(b.filling, true);
  await sync(b, node);
  assert.equal(b.filling, false);
  assert.equal(node.asked.txs, 900 - held);
  assert.deepEqual(await served(b), sigs(node.chain));
});

test("a line cut short by a crash is read again, and the next one isn't lost with it", async () => {
  const node = new Node(many(40));
  const dir = folder();
  const a = await openLog(dir, "devnet");
  await sync(a, node);
  truncateSync(a.file, statSync(a.file).size - 60);
  node.chain.push(...many(3));
  const b = await openLog(dir, "devnet");
  await sync(b, node);
  const again = await openLog(dir, "devnet");
  assert.deepEqual(new Set(await served(again)), new Set(sigs(node.chain)));
  assert.equal((await served(again)).length, 43);
  assert.ok(said.some((s) => /1 lines of the history can't be read/.test(s)));
});

test("a write that fails: nothing is served that isn't kept, and it's read again", async () => {
  const node = new Node(many(50));
  const dir = folder();
  const log = await openLog(dir, "devnet");
  await sync(log, node);
  node.chain.push(...many(5));
  const { file } = log;
  log.file = join(dir, "no-such-folder", "x");
  await assert.rejects(sync(log, node));
  assert.equal(log.lines.length, 50);
  log.file = file;
  for (const w of log.waiting.values()) w.at = 0;
  await sync(log, node);
  assert.deepEqual(await served(log), sigs(node.chain));
  assert.deepEqual(await served(await openLog(dir, "devnet")), sigs(node.chain));
});

test("one the node shows late is found: 25 back, a minute later 1,000 back, then in the whole list", async () => {
  const node = new Node(many(3_000));
  const [near, far, deep] = [node.chain[2_985].sig, node.chain[2_500].sig, node.chain[10].sig];
  for (const s of [near, far, deep]) node.hidden.add(s);
  const log = await openLog(folder(), "devnet");
  await sync(log, node);
  node.hidden.delete(near);
  await sync(log, node);
  assert.ok(log.known.has(near));
  node.hidden.delete(far);
  await sync(log, node);
  assert.ok(!log.known.has(far));
  log.farAt = 0;
  await sync(log, node);
  assert.ok(log.known.has(far));
  node.hidden.delete(deep);
  log.farAt = 0;
  await sync(log, node);
  assert.ok(!log.known.has(deep));
  log.wholeAt = 0;
  await sync(log, node);
  while (log.checking) await new Promise((r) => setTimeout(r, 5));
  await sync(log, node);
  assert.ok(log.known.has(deep));
  assert.deepEqual(new Set(await served(log)), new Set(sigs(node.chain)));
  assert.equal((await served(log)).length, 3_000);
});

test("one the node can't give yet holds up no other, and comes once it can", async () => {
  const node = new Node(many(30));
  const dir = folder();
  const log = await openLog(dir, "devnet");
  await sync(log, node);
  const [slow, ...rest] = many(6);
  node.chain.push(slow, ...rest);
  node.fault = (what, sig) => (what === "tx" && sig === slow.sig ? null : undefined);
  await sync(log, node);
  assert.deepEqual(await served(log), sigs([...node.chain.slice(0, 30), ...rest]));
  assert.ok(log.waiting.has(slow.sig));
  node.fault = undefined;
  await sync(log, node);
  assert.ok(!log.known.has(slow.sig), "not before its time");
  log.waiting.get(slow.sig)!.at = 0;
  await sync(log, node);
  assert.deepEqual(await served(log), sigs([...node.chain.slice(0, 30), ...rest, slow]));
});

test("one that never comes: named once, left after thirty tries, asked for again by the daily look and by a restart", async () => {
  const node = new Node(many(30));
  const dir = folder();
  const log = await openLog(dir, "devnet");
  const bad = node.chain[12].sig;
  node.fault = (what, sig) => (what === "tx" && sig === bad ? new Error("broken") : undefined);
  await sync(log, node);
  assert.equal(log.filling, true);
  for (let i = 0; i < 40; i++) {
    const w = log.waiting.get(bad);
    if (w) w.at = 0;
    else if (!log.filling) log.recent = sigs(node.chain).slice(-5);
    await sync(log, node);
  }
  assert.equal(log.filling, false);
  assert.equal(said.filter((s) => s.includes(bad)).length, 1);
  assert.ok(!log.known.has(bad));
  node.fault = undefined;
  const b = await openLog(dir, "devnet");
  b.wholeAt = 0;
  await sync(b, node);
  while (b.checking) await new Promise((r) => setTimeout(r, 5));
  await sync(b, node);
  assert.ok(b.known.has(bad));
});

test("told it asks too much, it waits and goes on; a node that's down stops it at once", async () => {
  const node = new Node(many(60));
  let n = 0;
  node.fault = () => (++n % 9 === 0 ? http(429) : undefined);
  const log = await openLog(folder(), "devnet");
  await sync(log, node);
  assert.deepEqual(await served(log), sigs(node.chain));
  node.chain.push(...many(500));
  node.fault = (what) => (what === "tx" ? http(502) : undefined);
  node.asked.txs = 0;
  await assert.rejects(sync(log, node), /keeps failing/);
  assert.ok(node.asked.txs <= 16, String(node.asked.txs));
  assert.deepEqual(await served(log), sigs(node.chain.slice(0, 60)));
  node.fault = undefined;
  for (const w of log.waiting.values()) w.at = 0;
  await sync(log, node);
  assert.deepEqual(new Set(await served(log)), new Set(sigs(node.chain)));
});

test("a page is told there may be more: before the first sync, while one runs or after it failed, and while the node lacks one it listed", async () => {
  const node = new Node(many(30));
  const log = await openLog(folder(), "devnet");
  const go = async () => {
    await new Promise((r) => setTimeout(r, 2));
    log.triedAt = Date.now();
    await sync(log, node);
  };
  assert.equal(head(log).behind, true);
  await go();
  assert.equal(head(log).behind, false);
  node.chain.push(...many(3));
  node.fault = (what) => (what === "list" ? new Error("down") : undefined);
  await assert.rejects(go());
  assert.equal(head(log).behind, true);
  node.fault = (what) => (what === "tx" ? new Error("down") : undefined);
  node.chain.push(...many(20));
  await assert.rejects(go(), /keeps failing/);
  assert.equal(head(log).behind, true);
  const during = new Set<boolean>();
  node.fault = () => void during.add(head(log).behind);
  for (const w of log.waiting.values()) w.at = 0;
  await go();
  assert.deepEqual([[...during], head(log).behind, (await served(log)).length], [[true], false, 53]);
  const [slow] = many(1);
  node.chain.push(slow);
  node.fault = (what, sig) => (what === "tx" && sig === slow.sig ? null : undefined);
  for (let tries = 1; tries <= 6; tries++) {
    await go();
    // one the node never hands over stops counting after a few tries, else it'd keep everyone waiting
    assert.equal(head(log).behind, tries < 5, `after ${tries}`);
    log.waiting.get(slow.sig)!.at = 0;
  }
});

test("the list of the skipped ones can't be written: the others are kept once and served, and they're asked for after a restart", async () => {
  const node = new Node([...many(4), ...many(2, "named"), ...many(3)]);
  const dir = folder();
  const log = await openLog(dir, "devnet");
  log.skips = join(dir, "no-such-folder", "x");
  await sync(log, node);
  node.chain.push(...many(2, "named"), ...many(2));
  for (let i = 0; i < 3; i++) await sync(log, node);
  const want = sigs(node.chain.filter((_, i) => ![4, 5, 9, 10].includes(i)));
  assert.deepEqual(await served(log), want);
  assert.equal(readFileSync(log.file, "utf8").split("\n").filter(Boolean).length, 9);
  assert.equal(node.asked.txs, 13, "each asked for once");
  const b = await openLog(dir, "devnet");
  await sync(b, node);
  assert.deepEqual(await served(b), want);
  assert.equal(node.asked.txs, 13 + 4);
  assert.equal(readFileSync(b.skips, "utf8").split("\n").filter(Boolean).length, 4);
});

test("a deposit made through another program's call of the curve is served, one the ring didn't sign isn't", async () => {
  const node = new Node([tx("enter"), tx("through"), tx("beside"), tx("enter")]);
  const log = await openLog(folder(), "devnet");
  await sync(log, node);
  assert.deepEqual(await served(log), sigs([node.chain[0], node.chain[1], node.chain[3]]));
  const [own, through] = JSON.parse(headOf(log)).records;
  assert.equal(through.calls.length, 1);
  assert.equal(through.calls[0].data.length, own.calls[0].data.length);
});

test("transactions that only name the curve: not asked for if the feed heard them, written down once, never served", async () => {
  const node = new Node(many(20));
  const dir = folder();
  const log = await openLog(dir, "devnet");
  await sync(log, node);
  const noise = many(300, "named");
  node.chain.push(...noise, ...many(2));
  node.asked.txs = 0;
  const heard = new Map(noise.slice(0, 200).map((t) => [t.sig, t.slot]));
  await sync(log, node, (sig, slot) => heard.get(sig) === slot);
  assert.equal(node.asked.txs, 102);
  assert.equal((await served(log)).length, 22);
  node.asked.txs = 0;
  const b = await openLog(dir, "devnet");
  await sync(b, node);
  b.farAt = 0;
  await sync(b, node);
  assert.equal(node.asked.txs, 0);
  assert.equal(readFileSync(log.skips, "utf8").split("\n").filter(Boolean).length, 300);
});

test("a file of the older reader: its records trimmed as served, those it found nothing in read again, once", async () => {
  const chain = [...many(10), tx("setting"), tx("named"), ...many(5)];
  const node = new Node(chain);
  const dir = folder();
  const old = chain.map((t, i) => {
    const { reader: _, ...r } = ring.historyRecord(t.tx);
    return JSON.stringify(i === 10 || i === 11 ? { ...r, calls: [] } : r);
  });
  writeFileSync(join(dir, "history-devnet.jsonl"), old.join("\n") + "\n");
  const log = await openLog(dir, "devnet");
  assert.equal(log.filling, false);
  assert.equal(log.waiting.size, 2);
  await sync(log, node);
  assert.equal(node.asked.txs, 2);
  const b = await openLog(dir, "devnet");
  assert.equal(b.waiting.size, 0);
  assert.deepEqual(await served(b), sigs([...chain.slice(0, 10), ...chain.slice(12)]));
});

test("names with line separators in them stay on their line", async () => {
  const dir = folder();
  const t = tx("enter");
  const name = "a\u2028b\u2029c\u0085d\r\ne";
  const r = { ...ring.historyRecord(t.tx), created: { mint: ring.CURVE, name, symbol: name, uri: "" } };
  writeFileSync(join(dir, "history-devnet.jsonl"), `${JSON.stringify(r)}\n${JSON.stringify(ring.historyRecord(tx("enter").tx))}\n`);
  const log = await openLog(dir, "devnet");
  assert.equal(log.lines.length, 2);
  assert.equal(JSON.parse(headOf(log)).records[0].created.name, name);
  assert.equal(log.board[0].created!.name, name);
});

test("no block can be written: all of it is still served, and cut once it can", async () => {
  const node = new Node(many(2_100));
  const dir = folder();
  const log = await openLog(dir, "devnet");
  const good = log.dir;
  log.dir = join(dir, "no-such-folder");
  await sync(log, node);
  assert.equal(log.blocks.length, 0);
  assert.deepEqual(await served(log), sigs(node.chain));
  assert.deepEqual(await byNumber(log), sigs(node.chain));
  log.dir = good;
  node.chain.push(...many(1));
  await sync(log, node);
  assert.equal(log.blocks.length, 2);
  assert.deepEqual(await served(log), sigs(node.chain));
  assert.deepEqual(await byNumber(log, 300), sigs(node.chain).slice(300));
});

test("only a block's own name opens it", async () => {
  const log = await openLog(folder(), "devnet");
  writeFileSync(join(log.dir, "..", "secret.json.gz"), "x");
  for (const name of ["../secret", "..%2fsecret", "", "x".repeat(32), "A".repeat(32), `${"a".repeat(32)}\n`, "a".repeat(32)]) assert.equal(await blockOf(log, name), undefined);
});

// -------------------------------------------------------------- run ----
let failed = 0;
const only = process.argv[2];
for (const [name, run] of tests) {
  if (only && !name.includes(only)) continue;
  const began = performance.now();
  try {
    await run();
    console.log(`ok    ${name} (${Math.round(performance.now() - began)} ms)`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n${(e as Error).stack?.split("\n").slice(0, 12).join("\n")}`);
  }
}
for (const d of dirs) rmSync(d, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : "all good");
process.exit(failed ? 1 : 0);
