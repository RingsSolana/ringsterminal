// token and SOL amounts as typed and shown on the coin pages
import * as F from "@/lib/format";

// base units in one token, every curve coin has 6 decimals
export const TOKEN = 1e6;

// rounded, not cut: a holding typed back in has to come out as every last unit
export const baseOf = (tokens: string) => {
  const n = Number(tokens.replace(/,/g, ""));
  return isFinite(n) && n > 0 ? BigInt(Math.round(n * TOKEN)) : 0n;
};
// typed SOL. todo: float math, so "1.001" floors to 1000999999 lamports
export const lamportsOf = (v: string) => {
  const n = Number(v.replace(/,/g, ""));
  return isFinite(n) && n > 0 ? BigInt(Math.floor(n * 1e9)) : 0n;
};
export const heldText = (base: bigint) => F.amount(Number(base) / TOKEN, 2);
// what's typed reads the same as the holding shown -> all of it (the shown one is rounded)
export const partOf = (tokens: string, held: bigint) => {
  const base = baseOf(tokens);
  return base > 0n && held > 0n && heldText(base) === heldText(held) ? held : base;
};
