"use client";
// The member's ring for every curve page. Opens quietly when this browser remembers the wallet's key, otherwise on
// "Open your ring" (one wallet signature). Call touch() after an action so every page reads the balances again.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CurveError, MemberRing } from "@/lib/curve/member";
import { useHeader } from "@/lib/adapters/useHeader";
import { usePoll } from "@/lib/hooks";
import { homeOf, siteOrigin, type Site } from "@/lib/hosts";
import { NETWORK } from "@/lib/network";
import { cancelledText, useRings } from "@/lib/rings";

type RingState = {
  ring: MemberRing | null;
  state: "locked" | "opening" | "open";
  error: string | null;
  note: string | null; // why the wallet asks a second time, or will be asked again
  version: number; // goes up on every change to the ring's notes
  open(): Promise<void>;
  // "Open your ring" with no wallet yet: opens it once one connects, if the quiet try finds no remembered key
  openWhenConnected(): void;
  touch(): void;
  close(): Promise<void>;
};

const Ctx = createContext<RingState | null>(null);

const PHONE_WALLET = "Mobile Wallet Adapter"; // opens only on a tap (see lib/rings.tsx)
const REFILL_EVERY = 6 * 3_600_000; // how often an open ring looks at its stakes' payout records
const AGAIN = "Your ring is new: approve the same message once more, to check that this wallet can always open it.";

export function useRing(): RingState {
  const c = useContext(Ctx);
  if (!c) throw new Error("useRing outside CurveRingProvider");
  return c;
}

export function CurveRingProvider({ children }: { children: ReactNode }) {
  const { signer, walletName } = useRings();
  const [ring, setRing] = useState<MemberRing | null>(null);
  const [state, setState] = useState<RingState["state"]>("locked");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const wanted = useRef(false);

  const open = useCallback(async () => {
    if (!signer) return;
    setError(null);
    setNote(null);
    setState("opening");
    try {
      const r = await MemberRing.open(signer, { taps: walletName === PHONE_WALLET, onAgain: () => setNote(AGAIN) });
      setRing(r);
      setState(r ? "open" : "locked");
      setNote(null);
    } catch (e) {
      const msg = (e as Error).message;
      const again = e instanceof CurveError && e.code === "Again";
      setNote(again ? msg : null);
      if (!again) setError(cancelledText(msg));
      setState("locked");
    }
  }, [signer, walletName]);

  // a wallet whose key this browser remembers opens its ring with no prompt, a different wallet closes the open one.
  // a pending "Open your ring" only asks for the signature after this attempt, so the two can't race
  useEffect(() => {
    setNote(null);
    if (!signer) {
      setRing(null);
      setState("locked");
      return;
    }
    if (ring?.owner === signer.address) return;
    let live = true;
    const settle = (r: MemberRing | null) => {
      if (!live) return;
      if (r) {
        setRing(r);
        setState("open");
      } else {
        // keep a ring this wallet opened by signature in the meantime
        setRing((cur) => (cur?.owner === signer.address ? cur : null));
        setState((cur) => (cur === "open" ? cur : "locked"));
        if (wanted.current) void open();
      }
      wanted.current = false;
    };
    setRing(null);
    setState("opening");
    MemberRing.open(signer, { quiet: true }).then(settle, () => settle(null));
    return () => {
      live = false;
    };
  }, [signer]); // eslint-disable-line react-hooks/exhaustive-deps

  const openWhenConnected = useCallback(() => {
    wanted.current = true;
  }, []);

  const touch = useCallback(() => setVersion((v) => v + 1), []);

  // a trade answered at "processed" can get fixed a moment later
  useEffect(() => {
    if (!ring) return;
    ring.onChange = touch;
    return () => {
      ring.onChange = undefined;
    };
  }, [ring, touch]);

  // attached, the ring hears other tabs right away and moves its stray SOL in the background. other devices: polled
  // while the page is visible
  useEffect(() => ring?.attach(), [ring]);
  const catchUp = useCallback(() => {
    if (document.visibilityState === "visible") ring?.catchUp().catch(() => {});
  }, [ring]);
  usePoll(catchUp, 15_000, [ring]);
  useEffect(() => {
    let again: ReturnType<typeof setTimeout>;
    const seen = () => {
      catchUp();
      // the history lags the chain a few seconds, so look again for a trade from just before
      clearTimeout(again);
      again = setTimeout(catchUp, 4_000);
    };
    document.addEventListener("visibilitychange", seen);
    return () => {
      document.removeEventListener("visibilitychange", seen);
      clearTimeout(again);
    };
  }, [catchUp]);

  // stakes running low on payout records get new ones, from whichever page the ring is open on
  const staked = !!ring?.w.stakes.size;
  usePoll(() => ring?.refillLow().catch(() => {}), REFILL_EVERY, [ring], staked);

  const close = useCallback(async () => {
    await ring?.forget();
    setRing(null);
    setState("locked");
  }, [ring]);

  const value = useMemo(() => ({ ring, state, error, note, version, open, openWhenConnected, touch, close }), [ring, state, error, note, version, open, openWhenConnected, touch, close]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

// up to 4 places at any size, F.sol drops them from 1000 SOL up
const sol4AnySize = (lamports: bigint) => `${(Number(lamports) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 })} SOL`;

// Ring props every curve design shares. "Open your ring" with no wallet connects one first (the first installed one,
// which still asks; else the devnet test wallet) and opens the ring once its there.
export function useRingProps() {
  const r = useRings();
  const { ring, state, open, openWhenConnected, version } = useRing();
  const has = ring ? ring.sol() > 0n : false;
  return {
    ringState: state === "opening" ? "opening" : !ring ? "locked" : has ? "ready" : "empty",
    ringSol: ring ? sol4AnySize(ring.sol()) : null,
    ringVersion: version,
    onOpenRing: () => {
      if (r.signer) return void open();
      const installed = r.options.find((o) => o.installed);
      openWhenConnected();
      if (installed) void r.connect(installed.name);
      else if (NETWORK === "devnet") void r.pickTestWallet();
    },
  } as const;
}

// links to the other sites (siteUrl is the launch site). these are the server render's defaults, the real origins
// come in after mount
function useSites() {
  const [sites, setSites] = useState({
    curveUrl: "https://curve.rings.run", terminalUrl: "https://terminal.rings.run", siteUrl: "https://launch.rings.run",
    homeUrl: "https://rings.run", dexUrl: "https://dex.rings.run", otcUrl: "https://otc.rings.run",
  });
  useEffect(() => {
    const url = (site: Site) => siteOrigin(location, site);
    const otcUrl = url("otc");
    setSites({
      curveUrl: url("curve"), terminalUrl: url("terminal"), siteUrl: url("launch"),
      homeUrl: homeOf(location.protocol, location.host) ?? otcUrl, dexUrl: url("dex"), otcUrl,
    });
  }, []);
  return sites;
}

// header props for every page (design/RingsCurveDeskHeader.tsx) with the ring ones. site: curve.<host> is where coins
// get made, terminal.<host> where they trade, the ring page is on both
export function useCurveHeader(site: "curve" | "terminal", page: "board" | "coin" | "ring" | "launch" | "create" | "claim") {
  const header = useHeader();
  const ringProps = useRingProps();
  const { error, note } = useRing();
  const { homeUrl, curveUrl, terminalUrl } = useSites();
  const make = site === "curve" ? { launchUrl: "/", createUrl: "/create" } : { launchUrl: curveUrl, createUrl: `${curveUrl}/create` };
  return {
    ...header, ...ringProps, ...make, walletError: error ?? note ?? header.walletError, walletNote: !error && !!note,
    site, page, boardHref: "/", ringHref: "/ring", homeUrl, curveUrl, terminalUrl,
  };
}

// the other sites, for the footer on the curve site's own pages
export function useCurveFooter() {
  const { siteUrl, dexUrl, otcUrl } = useSites();
  return { siteUrl, dexUrl, otcUrl };
}
