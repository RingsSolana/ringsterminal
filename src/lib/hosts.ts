// The Rings sites, one per host prefix: home on the bare host (rings.run), then otc., launch., curve., dex., terminal.
// and governance. (locally localhost:3100, curve.localhost:3100 ...). This app serves only curve. and terminal.
// (src/proxy.ts 404s the rest), the others are just link targets here. No imports on purpose: the proxy, the server
// and the browser all use it.
//
// nb: every site shares one set of Rings keys, derived for the BARE host ("rings.run"). deriving them for any other
// host gives people different keys, ie they lose their private balance.

// curve. is Rings Curve (src/app/curve: the coins, making one, your ring), terminal. is where they trade
// (src/app/terminal).
export type Site = "home" | "otc" | "launch" | "curve" | "dex" | "terminal" | "governance";
const PREFIXES: Record<Exclude<Site, "home">, string> = { otc: "otc.", launch: "launch.", curve: "curve.", dex: "dex.", terminal: "terminal.", governance: "governance." };
// ^(otc\.|launch\.|...) at the start of a host. both lists below come from PREFIXES, so a new site can't be left out
// of keyHostOf (its people would get other keys)
const prefixed = (list: string[]) => new RegExp(`^(${list.map((p) => p.replace(".", "\\.")).join("|")})`);
const SITE_PREFIX = prefixed(["www.", ...Object.values(PREFIXES)]);
const KEY_PREFIX = prefixed([...Object.values(PREFIXES), "api."]);

// numeric hosts (127.0.0.1:3100) can't take a site prefix, siteOf counts them as the desk
export const isIpHost = (host: string) => /^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(host) || host.startsWith("[");

// host minus its site prefix (and www.), what links between the sites are built on
export const baseHost = (host: string) => host.toLowerCase().replace(SITE_PREFIX, "");

// the host the Rings keys are derived for: site prefix dropped but www. KEPT. keys on www.rings.run are derived for
// "www.rings.run", dropping it would hand those people new keys
export const keyHostOf = (host: string) => host.toLowerCase().replace(KEY_PREFIX, "");

/** Which site a host is. Numeric hosts and www. count as the desk (otc). */
export function siteOf(host: string): Site {
  const h = host.toLowerCase();
  if (h.startsWith(PREFIXES.launch)) return "launch";
  if (h.startsWith(PREFIXES.curve)) return "curve";
  if (h.startsWith(PREFIXES.dex)) return "dex";
  if (h.startsWith(PREFIXES.terminal)) return "terminal";
  if (h.startsWith(PREFIXES.governance)) return "governance";
  if (h.startsWith(PREFIXES.otc) || h.startsWith("www.") || isIpHost(h)) return "otc";
  return "home";
}

/** A site's origin, seen from the page at `loc`. */
export function siteOrigin(loc: { protocol: string; host: string }, site: Site): string {
  const base = baseHost(loc.host);
  if (isIpHost(base)) return `${loc.protocol}//${base}`;
  return `${loc.protocol}//${site === "home" ? "" : PREFIXES[site]}${base}`;
}

// the home page seen from `host`. a numeric host has none, except 127.0.0.1 / [::1] where its localhost, same port
export function homeOf(protocol: string, host: string): string | null {
  if (!isIpHost(host)) return siteOrigin({ protocol, host }, "home");
  const local = host.match(/^(?:127\.0\.0\.1|\[::1\])(:\d+)?$/);
  return local ? `${protocol}//localhost${local[1] ?? ""}` : null;
}

// Launch gets a link once any launch pair is set up: a pair coin with a mint and a meteora config. mainnet always has
// some (the xStocks are offered there without a config, PRIVACY and QUANTUM too). each var is spelled out in full, the
// browser build only sees those.
const filled = (v: string | undefined) => !!v?.trim();
// an unset mint var falls back to a built-in mint, only one set to blanks drops the pair
const mintOk = (v: string | undefined) => !v || !!v.trim();
const PAIRS_ENV: [string | undefined, string | undefined][] = [
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_MET, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_MET],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_TRUMP, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_TRUMP],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_BP, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_BP],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_CARDS, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_CARDS],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_MIHAO, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_MIHAO],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_ANSEM, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_ANSEM],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_FARTCOIN, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_FARTCOIN],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_TNSR, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_TNSR],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_hSOL, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_hSOL],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_NEAR, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_NEAR],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_ZEC, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_ZEC],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_XMR, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_XMR],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_VVV, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_VVV],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_DOGE, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_DOGE],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_BTC, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_BTC],
  [process.env.NEXT_PUBLIC_LAUNCH_MINT_STRK, process.env.NEXT_PUBLIC_LAUNCH_CONFIG_STRK],
];
const STOCK_CONFIGS = [
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_SPYx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_QQQx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_NVDAx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_TSLAx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_AAPLx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_MSFTx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_GOOGLx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_AMZNx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_METAx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_COINx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_MSTRx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_HOODx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_PLTRx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_CRCLx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_GLDx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_GMEx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_SPCXx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_MCDx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_BRKBx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_KOx,
  process.env.NEXT_PUBLIC_LAUNCH_CONFIG_INTCx,
];
export const LAUNCH_ON =
  (process.env.NEXT_PUBLIC_RINGS_NETWORK ?? "devnet") === "mainnet" ||
  filled(process.env.NEXT_PUBLIC_LAUNCH_CONFIG_SOL) ||
  (mintOk(process.env.NEXT_PUBLIC_RINGS_USDC_MINT) && filled(process.env.NEXT_PUBLIC_LAUNCH_CONFIG_USDC)) ||
  (filled(process.env.NEXT_PUBLIC_RINGS_CA) && filled(process.env.NEXT_PUBLIC_LAUNCH_CONFIG_RINGS)) ||
  PAIRS_ENV.some(([mint, config]) => mintOk(mint) && filled(config)) ||
  STOCK_CONFIGS.some(filled);
