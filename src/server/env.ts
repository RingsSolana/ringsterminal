// server-only settings. env() reads them once, the two curve ones below on every call
import { join, resolve } from "node:path";
import type { Network } from "@/core/chain";

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

let cached: ReturnType<typeof read> | null = null;

function read() {
  const network = (process.env.RINGS_NETWORK || "devnet") as Network;
  if (network === "mainnet" && process.env.RINGS_MAINNET_APPROVED !== "yes") {
    throw new Error("Mainnet needs an explicit OK (RINGS_MAINNET_APPROVED=yes).");
  }
  const key = required("HELIUS_API_KEY");
  const host = network === "mainnet" ? "https://mainnet.helius-rpc.com" : "https://devnet.helius-rpc.com";
  return {
    network,
    heliusKey: key,
    heliusHost: host,
    rpcUrl: `${host}/?api-key=${encodeURIComponent(key)}`,
    databaseUrl: required("DATABASE_URL"),
  };
}

export const env = () => (cached ??= read());

// rings_curve's server side: devnet only, and off unless RINGS_CURVE=1
export const curveOn = () => process.env.RINGS_CURVE === "1" && env().network === "devnet";

// the curve's files: its history, the stakes' payout records, coin metadata, faucet claims
export const curveDataDir = () => resolve(/* turbopackIgnore: true */ process.env.RINGS_CURVE_DATA || join(process.cwd(), ".devdata", "curve"));
