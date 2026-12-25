// the curve's history on this server: every tx the curve ran in, in read order, in an append-only file (historyRecord).
// pages get it as blocks of a thousand that never change plus the newest after them (pageRecord), the same for
// everyone. the board gets the curve's events. nothing may drop a tx for good: whatever the chain lists is asked for
// until it's here, and the whole list is gone through at each start and once a day
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { isSolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, type createSolanaRpc, type Signature } from "@solana/kit";
import * as ring from "@/lib/curve/ring.mjs";
import type { HistoryRecord } from "@/lib/curve/ring.mjs";
import { warnEvery } from "@/server/http";

type Rpc = ReturnType<typeof createSolanaRpc>;

const BLOCK = 1_000; // records per block, and per page read from a number on
const LOT = 40; // txs read per lot, kept after each one
const AT_ONCE = 8;
// how far back a listing starts (FAR_BACK once a minute) so one confirmed or served late isn't skipped
const BACK = 25;
const FAR_BACK = 1_000;
const DAY = 86_400_000;
// a tx the node keeps failing on gets logged at NAMED_AT tries and dropped at LEFT_AT, left to the next full listing
const NAMED_AT = 5;
const LEFT_AT = 30;

export type BoardRecord = Pick<
  HistoryRecord,
  "sig" | "slot" | "created" | "opening" | "rewards" | "paired" | "trade" | "swapped" | "bonded" | "boosts" | "closed" | "handIn" | "borrowed" | "repaid"
>;
// listed, not read yet. `at`: when it's next due
type Wait = { slot: number; tries: number; at: number };
// a tx the chain lists in `slot` is known not to have run the curve
export type Idle = (sig: string, slot: number) => boolean;

export type CurveLog = {
  file: string;
  skips: string; // sigs of txs that only name the curve
  dir: string;
  // until the chain was read through once the file has another name and nothing is served
  filling: boolean;
  known: Set<string>;
  recent: string[]; // newest the chain listed, oldest first
  waiting: Map<string, Wait>;
  board: BoardRecord[];
  // full block names, and every record as served from the newest block's first on (`from` = its number)
  blocks: string[];
  lines: string[];
  from: number;
  syncing?: Promise<void>;
  // last sync start, last one that went through, last far-back listing, last whole listing
  triedAt: number;
  syncedAt: number;
  farAt: number;
  wholeAt: number;
  checking: boolean;
};

const pack = promisify(gzip);
const unpack = promisify(gunzip);
// shared w/ curve.ts and curveFaucet.ts
export const sleep = (ms: number) => new Promise<undefined>((r) => setTimeout(r, ms));
export const timeout = (ms: number) => ({ abortSignal: AbortSignal.timeout(ms) }); // rpc .send() option

// ---------------------------------------------------------------- the file ----

// read in parts: the whole file may not fit in one string, and requests go on meanwhile
async function* linesOf(file: string) {
  let cut = Buffer.alloc(0);
  for await (const part of createReadStream(file, { highWaterMark: 1 << 22 }) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let end; (end = part.indexOf(10, from)) >= 0; from = end + 1) {
      yield Buffer.concat([cut, part.subarray(from, end)]).toString();
      cut = Buffer.alloc(0);
    }
    cut = Buffer.concat([cut, part.subarray(from)]);
  }
  if (cut.length) yield cut.toString();
}

const hasNothing = (r: HistoryRecord) =>
  !r.calls.length &&
  ![
    r.created, r.opening, r.rewards, r.paired, r.trade, r.swapped, r.bonded, r.boosts, r.closed, r.stake, r.payouts, r.refilled, r.unstake, r.claim, r.handIn, r.borrowed, r.repaid,
  ].some(Boolean);

export async function openLog(dir: string, network: string): Promise<CurveLog> {
  const whole = join(dir, `history-${network}.jsonl`);
  const filling = !existsSync(whole);
  const log: CurveLog = {
    file: filling ? `${whole}.part` : whole, skips: join(dir, `skipped-${network}.txt`), dir: join(dir, `blocks-${network}`), filling,
    known: new Set(), recent: [], waiting: new Map(), board: [], blocks: [], lines: [], from: 0,
    triedAt: 0, syncedAt: 0, farAt: 0, wholeAt: 0, checking: false,
  };
  mkdirSync(log.dir, { recursive: true });
  // records an older reader found nothing in get read again, unless that already happened
  const again = new Map<string, number>();
  let unread = 0;
  if (existsSync(log.file)) {
    for await (const line of linesOf(log.file)) {
      if (!line.trim()) continue;
      let r: HistoryRecord;
      try {
        r = JSON.parse(line);
      } catch {
        unread++;
        continue;
      }
      if (log.known.has(r.sig)) continue;
      if (!r.reader && hasNothing(r)) {
        again.set(r.sig, r.slot);
        continue;
      }
      again.delete(r.sig);
      add(log, r);
      if (loose(log) === BLOCK) await cutBlocks(log);
    }
  }
  log.recent = [...log.known].slice(-FAR_BACK);
  if (existsSync(/* turbopackIgnore: true */ log.skips)) {
    for await (const sig of linesOf(log.skips)) {
      if (sig) log.known.add(sig);
      again.delete(sig);
    }
  }
  for (const [sig, slot] of again) log.waiting.set(sig, { slot, tries: 0, at: 0 });
  if (unread) console.error(`curve: ${unread} lines of the history can't be read: their transactions are asked for again`);
  return log;
}

function add(log: CurveLog, r: HistoryRecord) {
  log.known.add(r.sig);
  const { sig, slot, created, opening, rewards, paired, trade, swapped, bonded, boosts, closed, handIn, borrowed, repaid } = r;
  if (created || trade || bonded || boosts || closed || handIn || borrowed || repaid) {
    log.board.push({ sig, slot, created, opening, rewards, paired, trade, swapped, bonded, boosts, closed, handIn, borrowed, repaid });
  }
  const served = ring.pageRecord(r);
  if (served) log.lines.push(JSON.stringify(served));
}

// write first, then add: one that couldn't be written is still waited for. the leading \n keeps a line cut short by
// a crash alone on its line
function keep(log: CurveLog, records: HistoryRecord[]) {
  if (!records.length) return;
  appendFileSync(log.file, `\n${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  for (const r of records) {
    add(log, r);
    log.waiting.delete(r.sig);
  }
}

// txs that only name the curve. if the write fails they're asked for again after the next start
function skip(log: CurveLog, sigs: string[]) {
  if (!sigs.length) return;
  for (const sig of sigs) {
    log.known.add(sig);
    log.waiting.delete(sig);
  }
  try {
    appendFileSync(log.skips, `\n${sigs.join("\n")}\n`);
  } catch (e) {
    warnEvery("curve:skips", 3_600_000, `curve: the list of skipped transactions couldn't be written: ${(e as Error).message}`);
  }
}

// ---------------------------------------------------------------- the chain ----

// asks again on 429 w/ doubling pauses, ~30 s in all
async function withBackoff<T>(ask: () => Promise<T>): Promise<T> {
  for (let pause = 500; ; pause *= 2) {
    try {
      return await ask();
    } catch (e) {
      if (!isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) || e.context.statusCode !== 429 || pause > 16_000) throw e;
      await sleep(pause);
    }
  }
}

// the curve's txs after `until` (or all of them), oldest first
async function listSignatures(rpc: Rpc, until?: string) {
  const list: { signature: Signature; slot: bigint; err: unknown }[] = [];
  for (let before: Signature | undefined; ; ) {
    const page = await withBackoff(() =>
      rpc
        .getSignaturesForAddress(ring.CURVE, { limit: FAR_BACK, commitment: "confirmed", ...(before ? { before } : {}), ...(until ? { until: until as Signature } : {}) })
        .send(timeout(15_000)),
    );
    list.push(...page);
    if (page.length < FAR_BACK) return list.reverse();
    before = page.at(-1)!.signature;
  }
}

// whatever `list` has and the log lacks gets waited for
function waitFor(log: CurveLog, list: Awaited<ReturnType<typeof listSignatures>>, idle: Idle) {
  const skips: string[] = [];
  for (const { signature: sig, slot, err } of list) {
    if (err !== null || log.known.has(sig) || log.waiting.has(sig)) continue;
    if (idle(sig, Number(slot))) skips.push(sig);
    else log.waiting.set(sig, { slot: Number(slot), tries: 0, at: 0 });
  }
  skip(log, skips);
}

type Got = { tx?: ring.RpcCurveTx; why?: string };

// txs as the node has them, or why not. `down` once AT_ONCE in a row failed, the rest aren't asked for then
async function readTransactions(rpc: Rpc, sigs: string[]): Promise<{ got: Got[]; down: boolean }> {
  const got: Got[] = [];
  let next = 0;
  let failed = 0;
  const one = async (sig: string): Promise<Got> => {
    for (let tries = 0; ; tries++) {
      try {
        const tx = await withBackoff(() =>
          rpc.getTransaction(sig as Signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send(timeout(15_000)),
        );
        failed = 0;
        if (tx?.meta?.innerInstructions && tx.meta.logMessages) return { tx };
      } catch (e) {
        failed++;
        return { why: (e as Error).message };
      }
      // the node that listed it can be ahead of the one asked
      if (tries > 0) return { why: "the node doesn't have it" };
      await sleep(400);
    }
  };
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      while (next < sigs.length && failed < AT_ONCE) {
        const i = next++;
        got[i] = await one(sigs[i]);
      }
    }),
  );
  return { got, down: failed >= AT_ONCE };
}

// asks for `sig` again later, backing off each time
function retryLater(log: CurveLog, sig: string, why: string) {
  const w = log.waiting.get(sig);
  if (!w) return;
  w.at = Date.now() + Math.min(3_000 * 2 ** w.tries, 600_000);
  w.tries++;
  if (w.tries === NAMED_AT) console.error(`curve: transaction ${sig} can't be read yet, asked for again later: ${why}`);
  if (w.tries >= LEFT_AT) log.waiting.delete(sig);
}

// reads what's due, oldest first, keeping each lot as it comes
async function readDue(log: CurveLog, rpc: Rpc) {
  const now = Date.now();
  const due = [...log.waiting].filter(([, w]) => w.at <= now).sort((a, b) => a[1].slot - b[1].slot);
  for (let i = 0; i < due.length; i += LOT) {
    const lot = due.slice(i, i + LOT).map(([sig]) => sig);
    const { got, down } = await readTransactions(rpc, lot);
    const records: HistoryRecord[] = [];
    const skips: string[] = [];
    got.forEach(({ tx, why }, j) => {
      if (!tx) retryLater(log, lot[j], why!);
      else if (ring.curveRan(tx)) records.push(ring.historyRecord(tx));
      else skips.push(lot[j]);
    });
    skip(log, skips);
    try {
      keep(log, records);
    } catch (e) {
      for (const { sig } of records) retryLater(log, sig, (e as Error).message);
      throw e;
    }
    await cutBlocks(log);
    if (down) throw new Error(`the node keeps failing: ${got.findLast((g) => g?.why)?.why}`);
  }
}

// brings `log` in step w/ the chain. callers run one at a time
export async function syncLog(log: CurveLog, rpc: Rpc, idle: Idle): Promise<void> {
  const began = Date.now();
  const far = began - log.farAt >= 60_000;
  const until = log.filling ? undefined : log.recent.at(-Math.min(far ? FAR_BACK : BACK, log.recent.length));
  const list = await listSignatures(rpc, until);
  log.recent = [...log.recent.slice(0, until ? log.recent.lastIndexOf(until) + 1 : 0), ...list.map((s) => s.signature)].slice(-FAR_BACK);
  waitFor(log, list, idle);
  if (far) log.farAt = began;
  if (!until) log.wholeAt = began;
  await readDue(log, rpc);
  if (log.filling && ![...log.waiting.values()].some((w) => w.tries < NAMED_AT)) {
    const whole = log.file.replace(/\.part$/, "");
    if (existsSync(log.file)) renameSync(log.file, whole);
    Object.assign(log, { file: whole, filling: false });
  }
  log.syncedAt = began;
  if (began - log.wholeAt >= DAY && !log.checking) void checkWhole(log, rpc, idle);
}

// goes through the whole list for any missed, behind everything else. tried again 10 min after a failure
async function checkWhole(log: CurveLog, rpc: Rpc, idle: Idle) {
  log.checking = true;
  try {
    waitFor(log, await listSignatures(rpc), idle);
    log.wholeAt = Date.now();
  } catch (e) {
    log.wholeAt = Date.now() - DAY + 600_000;
    warnEvery("curve:whole", 3_600_000, `curve: the whole list of transactions couldn't be gone through: ${(e as Error).message}`);
  } finally {
    log.checking = false;
  }
}

// ---------------------------------------------------------------- what is served ----

// records after the last full block, and how many
const newest = (log: CurveLog) => log.lines.slice(log.blocks.length * BLOCK - log.from);
const loose = (log: CurveLog) => log.from + log.lines.length - log.blocks.length * BLOCK;
const blockFile = (log: CurveLog, name: string) => join(log.dir, `${name}.json.gz`);

// a block per full thousand, its file named by content hash. one that can't be written stays among the newest
async function cutBlocks(log: CurveLog) {
  try {
    while (loose(log) >= BLOCK) {
      const text = `{"records":[\n${newest(log).slice(0, BLOCK).join(",\n")}\n]}`;
      const name = createHash("sha256").update(text).digest("hex").slice(0, 32);
      const file = blockFile(log, name);
      if (!existsSync(file)) {
        writeFileSync(`${file}.tmp`, await pack(text, { level: 9 }), { flush: true });
        renameSync(`${file}.tmp`, file);
      }
      log.blocks.push(name);
      // the last block's records stay in memory too, for pages just behind
      const from = (log.blocks.length - 1) * BLOCK;
      log.lines.splice(0, from - log.from);
      log.from = from;
    }
  } catch (e) {
    warnEvery("curve:block", 600_000, `curve: a block of the history couldn't be written: ${(e as Error).message}`);
  }
}

// gzipped JSON as stored, undefined if there's none
export const blockOf = (log: CurveLog, name: string) => (/^[0-9a-f]{32}$/.test(name) ? readFile(blockFile(log, name)).catch(() => undefined) : undefined);

// the chain may hold more than the log: last sync failed or is still running, or the node hasnt given all it listed
const behind = (log: CurveLog) => !log.syncedAt || log.syncedAt < log.triedAt || [...log.waiting.values()].some((w) => w.tries < NAMED_AT);

// where a page starts: full block names (oldest first) + the records after them, `behind` if there may be more
export const headOf = (log: CurveLog) =>
  `{"blocks":${JSON.stringify(log.blocks)},"total":${log.from + log.lines.length},${behind(log) ? '"behind":true,' : ""}"records":[${newest(log).join(",")}]}`;

// records from number `from` on, a thousand at most
export async function pageOf(log: CurveLog, from: number) {
  const total = log.from + log.lines.length;
  const start = Math.max(0, Math.min(Math.floor(from) || 0, total));
  const out: string[] = [];
  while (out.length < BLOCK && start + out.length < total) {
    const n = start + out.length;
    const held = n >= log.from;
    const lines = held ? log.lines : await blockLines(log, Math.floor(n / BLOCK));
    const i = held ? n - log.from : n % BLOCK;
    out.push(...lines.slice(i, i + BLOCK - out.length));
  }
  return `{"from":${start},"next":${start + out.length},"total":${total},"records":[${out.join(",")}]}`;
}

async function blockLines(log: CurveLog, n: number) {
  const text = (await unpack(await readFile(blockFile(log, log.blocks[n])))).toString();
  return text.split("\n").slice(1, -1).map((l) => l.replace(/,$/, ""));
}
