import { fromRingsWallet } from "./walletOrigin";

// another site's page or another extension sending the visitor's cookies. Rings Wallet is neither
export function otherSite(req: Request): boolean {
  const origin = req.headers.get("origin") ?? "";
  if (origin.startsWith("chrome-extension://") || origin.startsWith("moz-extension://")) return !fromRingsWallet(req);
  return req.headers.get("sec-fetch-site") === "cross-site";
}

// a form can't send JSON, and another origin's fetch of it needs a CORS preflight that's never granted
export function jsonOnly(req: Request): boolean {
  return (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() === "application/json";
}

function notSameOrigin(req: Request): boolean {
  if (fromRingsWallet(req)) return false;
  const site = req.headers.get("sec-fetch-site");
  return otherSite(req) || (site !== null && site !== "same-origin");
}

// cookie-authed changes only take JSON from this origin's own pages: no form, text/plain or sibling page
export function foreignWrite(req: Request): boolean {
  return !jsonOnly(req) || notSameOrigin(req);
}

// a load no Rings page makes (Sec-Fetch-Dest not empty: image, frame, script, document) or a page on another site
export function foreignCall(req: Request): boolean {
  const dest = req.headers.get("sec-fetch-dest");
  if (dest !== null && dest !== "empty") return true;
  if (req.headers.get("sec-fetch-site") !== "cross-site") return false;
  const origin = req.headers.get("origin");
  // cross-site cors mode w/o Origin is CORS-exempt: an extension w/ host access, never a web page
  return origin === null ? req.headers.get("sec-fetch-mode") !== "cors" : /^(https?:\/\/|null$|$)/i.test(origin);
}
