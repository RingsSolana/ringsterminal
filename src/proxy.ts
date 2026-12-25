// Host routing for Rings Curve (devnet): curve.<host> serves src/app/curve (the coins, making one, your ring) and
// terminal.<host> serves src/app/terminal (trading), both without the path prefix. Every other host is the main
// app's and gets a 404 here. Next picks this file up by its name, nothing imports it.
import { NextResponse, type NextRequest } from "next/server";
import { siteOf, siteOrigin, type Site } from "@/lib/hosts";

// pages the footers (and older links) point to, sent to the site that has them
const ELSEWHERE: Record<string, [Site, string]> = {
  "/terms": ["otc", "/terms"],
  "/status": ["otc", "/how-it-works"],
  "/updates": ["home", "/updates"],
  "/roadmap": ["home", "/roadmap"],
  "/revenue": ["home", "/revenue"],
  "/security-audit": ["home", "/security-audit"],
  "/wallet/privacy": ["home", "/wallet/privacy"],
  "/wallet/terms": ["home", "/wallet/terms"],
};

export function proxy(request: NextRequest) {
  const host = (request.headers.get("host") ?? "").toLowerCase();
  const url = request.nextUrl;
  const proto = request.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
  const site = siteOf(host);
  if (site !== "curve" && site !== "terminal") return new NextResponse("Not found\n", { status: 404 });
  const path = url.pathname;
  const to = (s: Site, p: string) => NextResponse.redirect(`${siteOrigin({ protocol: `${proto}:`, host }, s)}${p}${url.search}`);
  const under = (dir: string) => path === `/${dir}` || path.startsWith(`/${dir}/`);
  const rest = (dir: string) => path.slice(dir.length + 1) || "/";
  const there = Object.hasOwn(ELSEWHERE, path) ? ELSEWHERE[path] : undefined;
  if (there) return to(there[0], there[1]);
  // coins trade on terminal. and get made on curve.
  if (site === "curve" && under("token")) return to("terminal", path);
  if (site === "terminal" && under("launch")) return to("curve", rest("launch"));
  // old terminal links to /portfolio
  if (site === "terminal" && under("portfolio")) return to("terminal", "/ring");
  // a prefixed path typed by hand, eg /curve/ring on curve.<host>
  if (under(site)) return to(site, rest(site));
  return NextResponse.rewrite(new URL(`/${site}${path === "/" ? "" : path}${url.search}`, request.url));
}

export const config = {
  // pages only, no api/_next/design/fonts paths or static files
  matcher: ["/((?!api/|_next/|design/|fonts/|.*\\.(?:png|svg|ico|jpg|jpeg|webp|woff2|txt|xml|pdf)$).*)"],
};
