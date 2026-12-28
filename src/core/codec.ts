// Byte helpers that work the same in the browser and in Node.
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";

export function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

export function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const utf8 = (s: string) => new TextEncoder().encode(s);

// kit's base58 codec, named the other way round: its decoder writes bytes as text, the encoder reads text back
export function base58(bytes: Uint8Array): string {
  return getBase58Decoder().decode(bytes);
}
// decoding is quadratic in the length, so longer input is refused (a signature is ~88 chars)
const BASE58_MAX = 512;

export function fromBase58(s: string): Uint8Array {
  if (typeof s !== "string" || s.length > BASE58_MAX) throw new Error("invalid base58");
  try {
    return Uint8Array.from(getBase58Encoder().encode(s));
  } catch {
    throw new Error("invalid base58");
  }
}

