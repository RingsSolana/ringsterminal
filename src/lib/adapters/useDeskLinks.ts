"use client";
// the 404 header's links (home, launch, dex, alerts). they depend on the host the page was opened at, so they get set
// after mount, null hides a link
import { useEffect, useState } from "react";
import { LAUNCH_ON, homeOf, siteOf, siteOrigin } from "@/lib/hosts";

export interface DeskLinks {
  homeUrl: string | null;
  launchUrl: string | null;
  dexUrl: string | null;
  alertsUrl: string | null;
}

export function useDeskLinks(): DeskLinks {
  const [links, setLinks] = useState<DeskLinks>({ homeUrl: null, launchUrl: null, dexUrl: null, alertsUrl: "/alerts" });
  useEffect(() => {
    setLinks({
      homeUrl: homeOf(location.protocol, location.host),
      launchUrl: LAUNCH_ON ? siteOrigin(location, "launch") : null,
      dexUrl: siteOrigin(location, "dex"),
      // alerts live on the desk, so it's only a plain path there
      alertsUrl: siteOf(location.host) === "otc" ? "/alerts" : `${siteOrigin(location, "otc")}/alerts`,
    });
  }, []);
  return links;
}
