// Key derivation. One wallet signature over a domain-bound message gives a root secret and everything else comes out of
// it through HKDF, so any device with the wallet gets the same keys back.
import { ed25519, x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import { utf8 } from "./codec";

const KEY_MESSAGE_VERSION = "Rings key v1";

/** The message whose signature roots every Rings key. Its signature never leaves the browser. */
export function keyMessage(domain: string, wallet: string): string {
  return [
    KEY_MESSAGE_VERSION,
    "",
    `Domain: ${domain}`,
    `Wallet: ${wallet}`,
    "",
    "Sign to unlock your Rings keys on this device.",
    "This signature stays in your browser and moves no funds.",
    "Never sign this message on any other site.",
  ].join("\n");
}

export interface RingsKeys {
  wallet: string;
  accountSeed: Uint8Array; // ed25519 seed of the account key, the one that owns the private balance
  msg: { x25519Secret: Uint8Array; x25519Public: Uint8Array; edSecret: Uint8Array; edPublic: Uint8Array };
}

const expand = (root: Uint8Array, info: string) => hkdf(sha256, root, undefined, utf8(info), 32);

export function deriveKeys(wallet: string, walletSignature: Uint8Array): RingsKeys {
  return keysFromRoot(wallet, keyRoot(wallet, walletSignature));
}

/** The root every key comes from: the key message's signature, through HKDF. */
export function keyRoot(wallet: string, walletSignature: Uint8Array): Uint8Array {
  if (walletSignature.length !== 64) throw new Error("expected a 64-byte Ed25519 signature");
  return hkdf(sha256, walletSignature, utf8("rings/root/v1"), utf8(wallet), 32);
}

// the root is what lib/unlockStore.ts keeps (encrypted) to unlock again without the the wallet
export function keysFromRoot(wallet: string, root: Uint8Array): RingsKeys {
  if (root.length !== 32) throw new Error("expected a 32-byte key root");
  const x25519Secret = expand(root, "rings/msg/x25519/v1");
  const edSecret = expand(root, "rings/msg/ed25519/v1");
  return {
    wallet,
    accountSeed: expand(root, "rings/account/v1"),
    msg: {
      x25519Secret,
      x25519Public: x25519.getPublicKey(x25519Secret),
      edSecret,
      edPublic: ed25519.getPublicKey(edSecret),
    },
  };
}

/** Sign-in message: proves the wallet and binds its public messaging keys, so the server can't swap them. */
export function loginMessage(f: {
  domain: string;
  wallet: string;
  nonce: string;
  issuedAt: string;
  x25519: string;
  ed25519: string;
  account: string;
}): string {
  return [
    `${f.domain} wants you to sign in to Rings with your Solana account:`,
    f.wallet,
    "",
    "Sign in to Rings. This moves no funds and costs nothing.",
    "",
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt}`,
    `Messaging key: ${f.x25519}`,
    `Message signing key: ${f.ed25519}`,
    `Account key: ${f.account}`,
  ].join("\n");
}

export function parseLoginMessage(message: string) {
  const lines = message.split("\n");
  const get = (label: string) => lines.find((l) => l.startsWith(`${label}: `))?.slice(label.length + 2) ?? "";
  return {
    domain: (lines[0] ?? "").replace(/ wants you to sign in to Rings with your Solana account:$/, ""),
    wallet: lines[1] ?? "",
    nonce: get("Nonce"),
    issuedAt: get("Issued At"),
    x25519: get("Messaging key"),
    ed25519: get("Message signing key"),
    account: get("Account key"),
  };
}

// signing in again w/o a wallet prompt: a fresh nonce signed by the message-signing key the wallet bound at its last
// sign-in (users.msg_ed25519), so only a browser holding the wallet's Rings keys can make one
export function resumeMessage(f: { domain: string; wallet: string; nonce: string; issuedAt: string }): string {
  return ["Rings resume v1", `Domain: ${f.domain}`, `Wallet: ${f.wallet}`, `Nonce: ${f.nonce}`, `Issued At: ${f.issuedAt}`].join("\n");
}
export function parseResumeMessage(message: string) {
  const lines = message.split("\n");
  if (lines[0] !== "Rings resume v1") return null;
  const get = (label: string) => lines.find((l) => l.startsWith(`${label}: `))?.slice(label.length + 2) ?? "";
  return { domain: get("Domain"), wallet: get("Wallet"), nonce: get("Nonce"), issuedAt: get("Issued At") };
}
