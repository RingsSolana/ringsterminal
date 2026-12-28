// The coins a pair coin's curve can run in (USDC only for now) and the pool its trades swap through, one per pair
// mint and network. Raydium's CPMM only: reading a pool, its quote, and the route a trade hands the curve
// (swap_base_input, the amount in goes in at byte 8). Then a ring's pair trades, built on a RingWallet: the member pays
// and gets SOL, the curve runs in the pair coin. They sit here since they quote the pool or book its swap; a pair
// coin's loans, stakes and creator claims branch on c.pair inside RingWallet, the caller prices their fee (feeInPair)
import { Buffer } from "buffer";
import { AccountRole, address, getAddressDecoder, getProgramDerivedAddress } from "@solana/kit";
import { SOL_MINT } from "@heliuslabs/spr";
import {
  NATIVE_MINT, OWNER, RATE_ONE, ROUTE, WSOL, afterSell, afterSpend, buyPairIx, exitPairIx, exitVault, handInPairIx, lessSlippage, quoteBuy,
  quoteHandIn, quoteSell, relayCost, sellPairIx, swappedEvent, tokenAccount, tradeEvent,
} from "./ring.mjs";

const dec = getAddressDecoder();
const BPS = 10_000n;
const FEE_ONE = 1_000_000n;
const SWAP_BASE_INPUT = Buffer.from([143, 190, 90, 218, 196, 30, 51, 222]);
const AUTH_SEED = Buffer.from("vault_and_lp_mint_auth_seed");

export const CPMM = {
  devnet: address("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb"),
  mainnet: address("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"),
};

// devnet: Circle's devnet USDC and the deepest of the 0.25% SOL/USDC pools (the cheaper ones are near empty)
const PAIRS = {
  devnet: [
    {
      mint: address("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"),
      symbol: "USDC",
      decimals: 6,
      pool: address("GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi"),
      swap: CPMM.devnet,
    },
  ],
  mainnet: [],
};

export const pairsOn = (network) => PAIRS[network] ?? [];
export const pairOn = (network, mint) => pairsOn(network).find((p) => p.mint === mint);

// lib.rs set_pair's shape for USDC: y0 = 34/29 of supply, opens at $5K and bonds at $34K (6.8x the price). tokens_end
// = smallest y with y^2 >= y0^2 * 5/34. devnet curves are 1/100, like its SOL ones
export const PAIR_Y0 = 1_172_413_793_200_000n;
export const PAIR_BASE = 5_862_068_966n;
export const PAIR_BOOST = 2_100_000_000n;
export function pairShape(scale = 1n) {
  const target = (PAIR_Y0 * PAIR_Y0 * 5n) / 34n;
  let y = BigInt(Math.floor(Math.sqrt(Number(target))));
  while (y * y < target) y++;
  while ((y - 1n) * (y - 1n) >= target) y--;
  return { base: (PAIR_BASE + scale - 1n) / scale, tokensEnd: y, curveTokens: PAIR_Y0 - y, boost: PAIR_BOOST / scale };
}

/**
 * A CPMM pool as a quote needs it: its accts, the trade fee (per million) and what it trades with, its vaults less the
 * protocol and fund fees kept in them. Refused if its swaps are off or it takes a creator fee (not in the quote).
 */
export async function readPool(rpc, { pool, swap }) {
  const info = (await rpc.getAccountInfo(pool, { encoding: "base64", commitment: "confirmed" }).send()).value;
  if (!info || info.owner !== swap) throw new Error(`${pool} isn't a pool of ${swap}`);
  const d = Buffer.from(info.data[0], "base64");
  const key = (o) => dec.decode(d.subarray(o, o + 32));
  if (d[329] & 4) throw new Error("the pool's swaps are off");
  if (d.length > 390 && d[390]) throw new Error("the pool takes a creator fee");
  const p = {
    address: pool,
    program: swap,
    ammConfig: key(8),
    vaults: [key(72), key(104)],
    mints: [key(168), key(200)],
    programs: [key(232), key(264)],
    observation: key(296),
  };
  const kept = [d.readBigUInt64LE(341) + d.readBigUInt64LE(357), d.readBigUInt64LE(349) + d.readBigUInt64LE(365)];
  const [config, v0, v1] = (await rpc.getMultipleAccounts([p.ammConfig, ...p.vaults], { encoding: "base64", commitment: "confirmed" }).send()).value;
  const amount = (a) => Buffer.from(a.data[0], "base64").readBigUInt64LE(64);
  p.feeRate = Buffer.from(config.data[0], "base64").readBigUInt64LE(12);
  p.reserves = [amount(v0) - kept[0], amount(v1) - kept[1]];
  p.authority = (await getProgramDerivedAddress({ programAddress: swap, seeds: [AUTH_SEED] }))[0];
  return p;
}

const sideOf = (p, mintIn) => {
  const i = p.mints.indexOf(mintIn);
  if (i < 0) throw new Error(`the pool doesn't trade ${mintIn}`);
  return i;
};

// what amountIn of mintIn gets out of pool p (swap_base_input's math, rounded the same way)
export function quotePool(p, mintIn, amountIn) {
  const i = sideOf(p, mintIn);
  const net = amountIn - (amountIn * p.feeRate + FEE_ONE - 1n) / FEE_ONE;
  if (net <= 0n) return 0n;
  return (net * p.reserves[1 - i]) / (p.reserves[i] + net);
}

// p after that swap: the fee stays in for the quote's purposes, close enough to price the next piece
export function afterPool(p, mintIn, amountIn, out) {
  const i = sideOf(p, mintIn);
  const reserves = [...p.reserves];
  reserves[i] += amountIn;
  reserves[1 - i] -= out;
  return { ...p, reserves };
}

// out per RATE_ONE in, and that less slippageBps: the least a route signs for
export const rateOf = (out, amountIn) => (amountIn > 0n ? (out * RATE_ONE) / amountIn : 0n);
export const minRateOf = (out, amountIn, slippageBps) => (rateOf(out, amountIn) * (BPS - BigInt(slippageBps))) / BPS;

// SOL per pair coin unit and back: the spot price at pool p's reserves, no fee or impact. shows values, and sizes the
// pair relay fees (feeInPair adds a 20th for drift) and plan pieces. floats, at most a unit off at these sizes
export const solPerUnit = (p, pairMint) => {
  const i = sideOf(p, pairMint);
  return Number(p.reserves[1 - i]) / Number(p.reserves[i]);
};
export const inSol = (p, pairMint, amount) => BigInt(Math.floor(Number(amount) * solPerUnit(p, pairMint)));
export const inPair = (p, pairMint, lamports) => BigInt(Math.ceil(Number(lamports) / solPerUnit(p, pairMint)));

/**
 * The swap a pair trade hands the curve (lib.rs Route) through pool p: a buy swaps the trade's SOL, in the route's
 * wSOL acct, into the coin's pair vault, a sell its pair coin (in the route's acct for it) into the wSOL acct. The
 * route pda pays, the program signs as it. minRate: the least out per RATE_ONE in, the payment signs it.
 */
export function poolRoute(p, c, buy, minRate) {
  const sol = sideOf(p, NATIVE_MINT);
  const [i, o] = buy ? [sol, 1 - sol] : [1 - sol, sol];
  const [input, output] = buy ? [WSOL, c.pair.vault] : [c.pair.route, WSOL];
  return {
    program: p.program,
    data: Buffer.concat([SWAP_BASE_INPUT, Buffer.alloc(16)]),
    amountAt: 8,
    minRate,
    accounts: [
      { address: ROUTE, role: AccountRole.READONLY },
      { address: p.authority, role: AccountRole.READONLY },
      { address: p.ammConfig, role: AccountRole.READONLY },
      { address: p.address, role: AccountRole.WRITABLE },
      { address: input, role: AccountRole.WRITABLE },
      { address: output, role: AccountRole.WRITABLE },
      { address: p.vaults[i], role: AccountRole.WRITABLE },
      { address: p.vaults[o], role: AccountRole.WRITABLE },
      { address: p.programs[i], role: AccountRole.READONLY },
      { address: p.programs[o], role: AccountRole.READONLY },
      { address: p.mints[i], role: AccountRole.READONLY },
      { address: p.mints[o], role: AccountRole.READONLY },
      { address: p.observation, role: AccountRole.WRITABLE },
    ],
  };
}

// a trade's route (lib.rs Route, its accts the last of `accounts`) that's a swap_base_input through pair's pool, as
// poolRoute makes them
export function viaPool(pair, route, accounts) {
  const swap = accounts.slice(accounts.length - route.accounts);
  return (
    route.accounts === 13 && route.amountAt === 8 && route.data.length === 24 && Buffer.from(route.data.subarray(0, 8)).equals(SWAP_BASE_INPUT) && swap[3]?.address === pair.pool
  );
}

// ---- a ring's pair trades. w = the RingWallet, pool = readPool's for the coin's pair

// what pool gives for amounts swapped in one after another, each as if the others went first
function swapsOf(pool, mintIn, amounts) {
  return amounts.map((a, i) => {
    const others = amounts.reduce((q, b, j) => (j === i || b <= 0n ? q : afterPool(q, mintIn, b, quotePool(q, mintIn, b))), pool);
    return a > 0n ? quotePool(others, mintIn, a) : 0n;
  });
}
// a relay fee paid in the pair coin: lamports at the pool's price and a 20th more, the price can move till it's checked
export const feeInPair = (pool, pairMint, lamports) => (inPair(pool, pairMint, lamports) * 21n) / 20n;

/**
 * w.buyPlan's pieces of a buy of amount lamports of pair coin c, each w/ its relay fee, spend (what gets swapped) and
 * prove(). A payment signs its swap's min rate: what the pool gives that piece if every other one swaps first, less
 * slippageBps. So none can be proved ahead of the click.
 */
export async function pairBuyProofs(w, { c, amount, relayer, pool, slippageBps = 100n }) {
  const plan = await w.buyPlan(amount);
  const relayFee = await w.tradeFee();
  const spends = plan.map((p) => p.amount - relayFee);
  const outs = swapsOf(pool, NATIVE_MINT, spends);
  return plan.map((p, i) => {
    const [spend, out] = [spends[i], outs[i]];
    const route = poolRoute(pool, c, true, minRateOf(out, spend, slippageBps));
    return {
      ...p,
      relayFee,
      spend,
      out,
      route,
      prove: async (expiry, prover) => {
        if (spend <= 0n || out <= 0n) throw new Error("Too small to cover its relay fee.");
        const trade = { side: "buy-pair", mint: c.mint, relayFee, minRate: route.minRate };
        return w.withdrawal({ asset: SOL_MINT, amount: p.amount, to: c.solVault, payer: relayer, spends: p.list, trade, expiry, prover });
      },
    };
  });
}

// piece i of pairBuyProofs once proved, its min out of tokens what its quoted swap buys if every other piece bought
// first, less slippageBps
export function pairBuyPiece(w, c, proofs, i, pay, { reserves, relayer, slippageBps = 100n }) {
  const p = proofs[i];
  const others = proofs.filter((o, j) => j !== i && o.out > 0n).map((o) => o.out).reduce(afterSpend, reserves);
  const piece = { pay, relayFee: p.relayFee, spend: p.spend, to: w.payKey("out", pay.spends), refund: w.payKey("refund", pay.spends) };
  piece.minTokensOut = lessSlippage(quoteBuy(others, p.out).tokensOut, slippageBps);
  piece.ix = buyPairIx(c, w.client.tree, pay, { minTokensOut: piece.minTokensOut, relayer, route: p.route });
  return piece;
}

// books a landed pair buy: the tokens, and the pair coin the buy that bonds didn't need
export function pairBought(w, p, logs, mint, pairMint) {
  const ev = tradeEvent(logs);
  const sw = swappedEvent(logs);
  const back = sw ? sw.pair - ev.sol : 0n;
  p.made = w.settle(
    p.pay.spends,
    p.pay.rest,
    { key: OWNER, id: p.to, asset: mint, amount: ev.tokens, blinding: w.blinding(p.to) },
    back > 0n ? { key: OWNER, id: p.refund, asset: pairMint, amount: back, blinding: w.blinding(p.refund) } : undefined,
  );
  return { ...ev, swapped: sw };
}

// w.sellPlan for a pair coin, pieces worth what their pair coin swaps for
export const pairSellPlan = (w, mint, amount, curve, pool, pairMint) => w.sellPlan(mint, amount, curve, (r, part) => inSol(pool, pairMint, quoteSell(r, part).solOut));

// like pairBuyProofs for a pairSellPlan: the pair coin each piece sells for, as if the others sold first, and the
// rate its swap into SOL signs
export async function pairSellProofs(w, { c, plan, relayer, curve, pool, slippageBps = 100n }) {
  const relayFee = await w.tradeFee();
  const r = await curve;
  const gets = plan.map((p, i) => {
    const others = plan.filter((_, j) => j !== i).reduce((q, o) => afterSell(q, quoteSell(q, o.amount)), r);
    return quoteSell(others, p.amount).solOut;
  });
  const outs = swapsOf(pool, c.pair.mint, gets);
  return plan.map((p, i) => {
    const route = poolRoute(pool, c, false, minRateOf(outs[i], gets[i], slippageBps));
    const trade = { side: "sell-pair", mint: c.mint, relayFee, minRate: route.minRate };
    return {
      ...p,
      tokens: p.amount,
      relayFee,
      out: outs[i],
      route,
      prove: (expiry, prover) =>
        w.retryUnlisted(() => w.withdrawal({ asset: c.mint, amount: p.amount, to: c.tokenVault, payer: relayer, mint: c.mint, spends: p.list, trade, expiry, prover })),
    };
  });
}

// piece i of pairSellProofs once proved: at least its quoted SOL less the relay fee and slippageBps
export function pairSellPiece(w, c, proofs, i, pay, { relayer, slippageBps = 100n }) {
  const p = proofs[i];
  const worst = p.out - p.relayFee;
  if (worst <= 0n) throw new Error("Too small to cover the relay fee.");
  const piece = { pay, tokens: p.amount, relayFee: p.relayFee, to: w.payKey("out", pay.spends), minSolOut: lessSlippage(worst, slippageBps) };
  piece.ix = sellPairIx(c, w.client.tree, pay, { minSolOut: piece.minSolOut, relayer, route: p.route });
  return piece;
}

// books a landed pair sell: the SOL its swap gave, less the relay fee
export function pairSold(w, p, logs) {
  const ev = tradeEvent(logs);
  const sw = swappedEvent(logs);
  p.made = w.settle(p.pay.spends, p.pay.rest, { key: OWNER, id: p.to, asset: SOL_MINT, amount: sw.sol - ev.relayFee, blinding: w.blinding(p.to) });
  return { ...ev, swapped: sw };
}

// w.handInPlan for a pair coin, pieces worth what the floor pays them in SOL
export const pairHandInPlan = (w, mint, amount, floor, pool, pairMint) => w.sellPlan(mint, amount, floor, (f, part) => inSol(pool, pairMint, quoteHandIn(f.held, f.supply, part)));

// hand in proofs for a pair coin: the floor pays in the pair coin, the relay fee too
export async function pairHandInProofs(w, { c, plan, relayer, pool }) {
  const relayFee = feeInPair(pool, c.pair.mint, await w.tradeFee());
  return plan.map((p) => ({
    ...p,
    tokens: p.amount,
    relayFee,
    prove: (expiry, prover) => w.tokenPayment({ side: "hand-in", c, p, relayFee, relayer, expiry, prover }),
  }));
}

// like w.handInPiece, but its minSolOut is in the pair coin, what the floor pays. relayerPair: the relayer's acct of
// the pair coin
export function pairHandInPiece(w, c, proofs, i, pay, { floor, relayer, relayerPair }) {
  const p = proofs[i];
  const least = quoteHandIn(floor.held, floor.supply, p.amount) - p.relayFee;
  if (least <= 0n) throw new Error("Too small to cover the relay fee.");
  const piece = { pay, tokens: p.amount, relayFee: p.relayFee, to: w.payKey("out", pay.spends), minSolOut: least };
  piece.ix = handInPairIx(c, w.client.tree, pay, { minOut: least, relayer, relayerPair });
  return piece;
}

/**
 * amount of pair coin `mint` out of the ring to the wallet `to`, one exit per piece, its relay fee in that coin.
 * open: `to` has no acct of the coin yet, the relay opens one and the first piece pays its rent. The rest go once it
 * landed (exitPairIx's toTokens has to be there). Pieces under twice their fee stay in the ring unless all are.
 */
export async function pairExitPieces(w, { to, amount, relayer, mint, pool, open = false }) {
  const vault = await exitVault(to);
  const send = await relayCost(w.client);
  const rent = open ? BigInt(await w.client.solanaRpc.getMinimumBalanceForRentExemption(165n).send()) : 0n;
  const fee = feeInPair(pool, mint, send);
  const plan = w.plan(mint, amount);
  const worth = plan.filter((p) => p.amount >= 2n * fee);
  const [relayerTokens, into] = await Promise.all([tokenAccount(relayer, mint), tokenAccount(vault, mint)]);
  return (worth.length ? worth : plan).map(({ list, amount }, i) => {
    const relayFee = i === 0 && open ? feeInPair(pool, mint, send + rent) : fee;
    return {
      amount,
      relayFee,
      first: i === 0,
      ready: (async () => {
        if (relayFee >= amount) throw new Error("Too small to cover its relay fee.");
        const pay = await w.withdrawal({ asset: mint, amount, to: into, payer: relayer, mint, spends: list });
        return { pay, relayFee, amount, ix: await exitPairIx(to, pay, { relayer, relayFee, mint, relayerTokens }) };
      })(),
    };
  });
}
