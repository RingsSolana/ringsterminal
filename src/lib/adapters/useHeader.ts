"use client";
// wallet props for the ported headers. installed wallets and the tab's test wallet only exist in the browser, so the
// first render (server + hydration) always says "disconnected" w/ no options and the real state follows after mount
import { useEffect, useState } from "react";
import { shortAddress } from "@/lib/format";
import { NETWORK } from "@/lib/network";
import { useRings } from "@/lib/rings";

export function useHeader() {
  const r = useRings();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const walletState = !mounted
    ? "disconnected"
    : r.status === "ready" && r.session
      ? "connected"
      : r.status === "unlocking"
        ? "unlocking"
        : r.address
          ? "locked"
          : "disconnected";
  return {
    walletState,
    wallet: mounted && r.address ? shortAddress(r.address) : null,
    walletOptions: mounted ? r.options.map((o) => ({ name: o.name, icon: o.icon, installed: o.installed, url: o.url })) : [],
    network: NETWORK,
    showTestWallet: NETWORK === "devnet",
    walletError: mounted ? r.error : null,
    onConnect: () => {},
    onPickWallet: (name: string) => r.connect(name),
    onUseTestWallet: () => r.pickTestWallet(),
    onUnlock: () => void r.unlock(),
    onDisconnect: () => r.disconnect(),
  };
}
