// coin pages live on the terminal, the claim page on the curve site. same site -> a path, the other one -> full url
import { siteOf, siteOrigin } from "@/lib/hosts";

export const coinHref = (mint: string) =>
  `${typeof location !== "undefined" && siteOf(location.host) === "curve" ? siteOrigin(location, "terminal") : ""}/token/${mint}`;

// where a GitHub or X account claims the rewards coins send it
export const claimHref = () => `${typeof location !== "undefined" && siteOf(location.host) !== "curve" ? siteOrigin(location, "curve") : ""}/claim`;
