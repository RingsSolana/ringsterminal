"use client";
// Wallet + Rings session for the browser. Wallets come from the Wallet Standard (Phantom, Solflare, Backpack...). The
// user's wallet only signs the key message, the sign-in and v0 deposits, private txs are signed here by keys derived
// from the key message.
import { WalletProvider, useWallet } from "@solana/wallet-adapter-react";
import { WalletReadyState, type WalletName } from "@solana/wallet-adapter-base";
import { VersionedTransaction, Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { b64, fromB64 } from "@/core/codec";
import { RingsSession, type WalletSigner } from "@/core/session";
import { keyHostOf } from "@/lib/hosts";
import { forgetUnlock, forgetUnlocks, recallUnlock, rememberUnlock } from "@/lib/unlockStore";
import { NETWORK } from "@/lib/network";

interface RingsState {
  session: RingsSession | null;
  signer: WalletSigner | null; // the connected wallet, unlocked or not
  status: "disconnected" | "connected" | "unlocking" | "ready" | "error";
  error: string | null;
  address: string | null;
  walletName: string | null;
  options: { name: string; icon: string; installed: boolean; url: string }[];
  connect(name: string): void;
  pickTestWallet(): void;
  unlock(): Promise<void>;
  disconnect(): void;
}

const Ctx = createContext<RingsState | null>(null);
export const useRings = () => {
  const c = useContext(Ctx);
  if (!c) throw new Error("useRings outside provider");
  return c;
};

// a request the wallet turned down, whatever words it uses for that. the curve pages say it the same way
export const walletRefused = (msg: string) => /reject|cancel|declin|denied/i.test(msg);
export const cancelledText = (msg: string) => (walletRefused(msg) ? "Cancelled in the wallet." : msg);

// devnet only: a throwaway wallet kept in this tab's sessionStorage, so two tabs can be two different wallets
function testWallet(): WalletSigner {
  let seedB64 = sessionStorage.getItem("rings:test-wallet");
  if (!seedB64) {
    seedB64 = b64(crypto.getRandomValues(new Uint8Array(32)));
    sessionStorage.setItem("rings:test-wallet", seedB64);
  }
  const seed = fromB64(seedB64);
  const kp = Keypair.fromSeed(seed);
  return {
    address: kp.publicKey.toBase58(),
    signMessage: async (m) => ed25519.sign(m, seed),
    signTransaction: async (wire) => {
      const tx = VersionedTransaction.deserialize(fromB64(wire));
      tx.sign([kp]);
      return b64(tx.serialize());
    },
  };
}

// wallets on an android phone, opened from chrome
const MOBILE_WALLET_ADAPTER = "Mobile Wallet Adapter";
const DROPPED = "Your wallet ended the connection. Connect again.";

// when the phone wallet won't reconnect (still locked, or this site got disconnected in it) the mobile wallet lib drops
// the connection without telling the adapter and never settles the request. so give up once the adapter says it's no
// longer connected
function orDropped<T>(p: Promise<T>, connected: () => boolean): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const watch = setInterval(() => {
      if (connected()) return;
      clearInterval(watch);
      reject(new Error(DROPPED));
    }, 1_000);
    p.then(
      (v) => {
        clearInterval(watch);
        resolve(v);
      },
      (e) => {
        clearInterval(watch);
        reject(e);
      },
    );
  });
}

function RingsInner({ children }: { children: ReactNode }) {
  const w = useWallet();
  const [test, setTest] = useState<WalletSigner | null>(null);
  const [session, setSession] = useState<RingsSession | null>(null);
  const [status, setStatus] = useState<RingsState["status"]>("disconnected");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (NETWORK === "devnet" && sessionStorage.getItem("rings:test-wallet")) setTest(testWallet());
  }, []);

  const signer: WalletSigner | null = useMemo(() => {
    if (test) return test;
    if (!w.publicKey || !w.signMessage || !w.signTransaction) return null;
    const signMessage = w.signMessage;
    const signTransaction = w.signTransaction;
    const adapter = w.wallet?.adapter;
    const phone = adapter?.name === MOBILE_WALLET_ADAPTER;
    const address = w.publicKey.toBase58();
    const guard = <T,>(p: Promise<T>): Promise<T> =>
      phone
        ? orDropped(p, () => adapter?.connected === true).catch((e: Error) => {
            if (e.message === DROPPED) {
              // the wallet ended it, so what this browser kept for it goes too
              void forgetUnlock(address, keyHostOf(location.host));
              void w.disconnect().catch(() => undefined);
            }
            throw e;
          })
        : p;
    return {
      address,
      signMessage: (m) => guard(signMessage(m)),
      signTransaction: async (wire) => b64((await guard(signTransaction(VersionedTransaction.deserialize(fromB64(wire))))).serialize()),
    };
  }, [test, w.publicKey, w.signMessage, w.signTransaction]); // eslint-disable-line react-hooks/exhaustive-deps

  // a wallet that unlocked here in the last 7 days unlocks again by itself, no prompt: the key root comes from
  // unlockStore and the sign-in is the session cookie or a resume signed by the Rings keys (RingsSession.open w/ quiet).
  // tried once per wallet connection
  const restoredFor = useRef<string | null>(null);
  // a phone wallet opened from chrome needs a tap right before each opening, and the key's approval outlasts that tap:
  // a first sign-in then waits for the next tap on Unlock, with the key root held in memory till then
  const pendingRoot = useRef<{ address: string; root: Uint8Array } | null>(null);
  useEffect(() => {
    if (pendingRoot.current && pendingRoot.current.address !== signer?.address) pendingRoot.current = null;
    if (!signer) {
      restoredFor.current = null;
      setSession(null);
      setStatus("disconnected");
    } else if (!session || session.wallet.address !== signer.address) {
      setSession(null);
      setStatus("connected");
      if (restoredFor.current === signer.address) return;
      // an error from the previous connection doesn't carry over
      setError(null);
      restoredFor.current = signer.address;
      const wallet = signer;
      void (async () => {
        const root = await recallUnlock(wallet.address, keyHostOf(location.host));
        if (!root) return;
        setStatus("unlocking");
        try {
          const s = await RingsSession.open({ wallet, root, origin: location.origin, host: location.host, network: NETWORK, browser: true, quiet: true });
          if (s) {
            setSession(s);
            setStatus("ready");
          } else setStatus("connected");
        } catch {
          setStatus("connected");
        }
      })();
    }
  }, [signer]); // eslint-disable-line react-hooks/exhaustive-deps

  const unlock = useCallback(async () => {
    if (!signer) return;
    setStatus("unlocking");
    setError(null);
    let kept: Uint8Array | null = null;
    try {
      // keys are always derived for the bare address (keyHostOf), so curve. and terminal. share one account and one
      // private balance. one prompt for the keys, the sign-in only if there's no session and the keys cant resume one
      const keyHost = keyHostOf(location.host);
      kept = pendingRoot.current?.address === signer.address ? pendingRoot.current.root : null;
      pendingRoot.current = null;
      const root = kept ?? (await RingsSession.keyRootFrom(signer, keyHost));
      // a phone wallet's first sign-in is a second trip to the wallet and chrome only opens it right after a tap
      const phone = w.wallet?.adapter.name === MOBILE_WALLET_ADAPTER && !kept;
      const s = await RingsSession.open({ wallet: signer, root, origin: location.origin, host: location.host, network: NETWORK, browser: true, quiet: phone });
      if (!s && phone) {
        pendingRoot.current = { address: signer.address, root };
        setError("Your Rings keys are unlocked. Tap Unlock Rings once more to sign in.");
        setStatus("connected");
        return;
      }
      if (!s) throw new Error("Could not sign in.");
      void rememberUnlock(signer.address, keyHost, root);
      setSession(s);
      setStatus("ready");
    } catch (e) {
      const msg = (e as Error).message;
      // a sign-in that failed on the way (network, a slow wallet) keeps the key for the next tap
      if (kept && !walletRefused(msg) && msg !== DROPPED) pendingRoot.current = { address: signer.address, root: kept };
      setError(cancelledText(msg));
      setStatus("error");
    }
  }, [signer]); // eslint-disable-line react-hooks/exhaustive-deps

  const options = useMemo(
    () =>
      w.wallets
        .filter((x) => x.readyState !== WalletReadyState.Unsupported)
        .map((x) => ({
          name: x.adapter.name,
          icon: x.adapter.icon,
          url: x.adapter.url,
          installed: x.readyState === WalletReadyState.Installed || x.readyState === WalletReadyState.Loadable,
        })),
    [w.wallets],
  );

  const value: RingsState = {
    session,
    signer,
    status,
    error,
    address: signer?.address ?? null,
    walletName: test ? "Devnet test wallet" : (w.wallet?.adapter.name ?? null),
    options,
    connect: (name) => {
      setError(null);
      const opt = options.find((o) => o.name === name);
      if (opt && !opt.installed) return void window.open(opt.url, "_blank", "noopener");
      if (w.wallet?.adapter.name === name && !w.connected) return void w.connect().catch((e) => setError(e.message));
      w.select(name as WalletName);
    },
    pickTestWallet: () => setTest(testWallet()),
    unlock,
    disconnect: () => {
      sessionStorage.removeItem("rings:test-wallet");
      void forgetUnlocks();
      pendingRoot.current = null;
      restoredFor.current = null;
      setError(null);
      setTest(null);
      setSession(null);
      void w.disconnect();
      void fetch("/api/auth/logout", { method: "POST" });
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function Providers({ children }: { children: ReactNode }) {
  return (
    <WalletProvider wallets={[]} autoConnect onError={() => {}}>
      <RingsInner>{children}</RingsInner>
    </WalletProvider>
  );
}
