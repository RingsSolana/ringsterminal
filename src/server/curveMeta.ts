// coin metadata + pictures: saved before a coin is made (its uri goes on chain), then served to wallets and explorers.
// <mint>.json and <mint>.img in metaDir(). the board in curve.ts reads them through metaOf and imageOf
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isAddress } from "@solana/kit";
import { curveDataDir, curveOn } from "@/server/env";
import { ApiError, base64Bytes } from "@/server/http";

const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };

function off(): never {
  throw new ApiError(404, "Not found.");
}

// `image`: the picture's type (png, jpeg...), null w/o one
export type Meta = { name: string; symbol: string; description: string; website: string | null; x: string | null; telegram: string | null; image: string | null };
const metaDir = () => join(curveDataDir(), "meta");

export function metaOf(mint: string): Meta | null {
  const f = join(metaDir(), `${mint}.json`);
  if (!isAddress(mint) || !existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return null;
  }
}

// the board's link to a coin's picture, null w/o one
export const imageOf = (mint: string) => (metaOf(mint)?.image ? `/api/curve/image/${mint}` : null);

// this site's origin as the visitor asked for it (nginx sets Host), for addresses that go on chain
export function curveOrigin(req: Request) {
  const host = req.headers.get("host") ?? new URL(req.url).host;
  const proto = req.headers.get("x-forwarded-proto") ?? new URL(req.url).protocol.replace(":", "");
  return `${proto}://${host}`;
}

const link = (v: unknown, what: string) => {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || v.length > 200 || !/^https:\/\/[^\s<>"]+$/.test(v)) throw new ApiError(400, `${what} must be an https:// link.`);
  return v;
};

// first write wins so nobody can swap a coin's picture afterwords. returns the uri for `create`
export function curveSaveMeta(origin: string, b: Record<string, unknown>) {
  if (!curveOn()) off();
  const mint = typeof b.mint === "string" && isAddress(b.mint) ? b.mint : null;
  if (!mint) throw new ApiError(400, "Bad mint.");
  const str = (v: unknown, max: number, what: string, required = true) => {
    const s = typeof v === "string" ? v.trim() : "";
    if ((required && !s) || Buffer.byteLength(s) > max) throw new ApiError(400, `${what}: ${required ? "1 to " : "up to "}${max} bytes.`);
    return s;
  };
  const meta: Meta = {
    name: str(b.name, 32, "Name"),
    symbol: str(b.symbol, 10, "Ticker"),
    description: str(b.description, 500, "Description", false),
    website: link(b.website, "Website"),
    x: link(b.x, "X"),
    telegram: link(b.telegram, "Telegram"),
    image: null,
  };
  const img = b.image as { type?: unknown; data?: unknown } | null | undefined;
  let bytes: Buffer | undefined;
  if (img) {
    if (typeof img.type !== "string" || !IMAGE_TYPES[img.type]) throw new ApiError(400, "Pictures: PNG, JPEG, WebP or GIF.");
    bytes = base64Bytes(img.data, 1_048_576, "picture (1 MB at most)");
    meta.image = img.type;
  }
  mkdirSync(metaDir(), { recursive: true });
  const f = join(metaDir(), `${mint}.json`);
  if (existsSync(f)) throw new ApiError(409, "This coin's details are already saved.");
  if (bytes) writeFileSync(join(metaDir(), `${mint}.img`), bytes);
  writeFileSync(f, JSON.stringify(meta));
  const uri = `${origin}/api/curve/meta/${mint}.json`;
  if (uri.length > 200) throw new ApiError(500, "The metadata address is too long.");
  return { uri };
}

// Metaplex-style JSON
export function curveMetaJson(origin: string, mint: string) {
  if (!curveOn()) off();
  const m = metaOf(mint);
  if (!m) return null;
  return {
    name: m.name,
    symbol: m.symbol,
    description: m.description,
    ...(m.image ? { image: `${origin}/api/curve/image/${mint}` } : {}),
    ...(m.website ? { external_url: m.website } : {}),
    extensions: { ...(m.website ? { website: m.website } : {}), ...(m.x ? { twitter: m.x } : {}), ...(m.telegram ? { telegram: m.telegram } : {}) },
  };
}

export function curveImage(mint: string): { bytes: Buffer; type: string } | null {
  if (!curveOn()) off();
  const m = metaOf(mint);
  const f = join(metaDir(), `${mint}.img`);
  if (!m?.image || !existsSync(f)) return null;
  return { bytes: readFileSync(f), type: IMAGE_TYPES[m.image] };
}
