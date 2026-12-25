import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: false,
  // a second dev instance (devnet env, other port) builds into its own folder so the two never collide,
  // eg RINGS_DIST_DIR=.devdata/next-devnet. unset = Next's default
  distDir: process.env.RINGS_DIST_DIR || ".next",
  // dev only: 127.0.0.1 works as a second browser identity (own cookie jar) for two-party tests
  allowedDevOrigins: ["127.0.0.1"],
  serverExternalPackages: ["pg"],
  // the app sits inside the main one's folder, which has a lockfile. without this the build root would be that folder.
  // on the pc node_modules is web/'s, so the local runners set RINGS_BUILD_ROOT to it
  turbopack: { root: process.env.RINGS_BUILD_ROOT || process.cwd() },
  // keeps the curve./terminal. host rewrite in src/proxy.ts inside the app. behind nginx the server runs with
  // `-H 127.0.0.1`, so Next's router thinks the origin is https://127.0.0.1:<port> while the proxy gets
  // https://localhost:<port>. the rewrite then looks like another site and Next tries to fetch it (500s). with this
  // the proxy is handed the router's own url and the two agree
  skipProxyUrlNormalize: true,
  async headers() {
    // nothing frames our pages, and the referrer never leaves the origin
    return [{ source: "/(.*)", headers: [{ key: "X-Frame-Options", value: "DENY" }, { key: "Referrer-Policy", value: "same-origin" }] }];
  },
};

export default nextConfig;
