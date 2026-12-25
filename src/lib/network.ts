// the cluster this build talks to, and solscan links on it
import type { Network } from "@/core/chain";

export const NETWORK = (process.env.NEXT_PUBLIC_RINGS_NETWORK ?? "devnet") as Network;
export const solscanTx = (signature: string) => `https://solscan.io/tx/${signature}${NETWORK === "mainnet" ? "" : "?cluster=devnet"}`;
export const solscanAccount = (address: string) => `https://solscan.io/account/${address}${NETWORK === "mainnet" ? "" : "?cluster=devnet"}`;
