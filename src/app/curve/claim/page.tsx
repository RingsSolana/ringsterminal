"use client";
// claim a redirected coin's rewards as a GitHub or X account
import RingsCurveDeskClaim from "@/design/RingsCurveDeskClaim";
import { useCurveClaim } from "@/lib/adapters/useCurveClaim";
import { useCurveFooter, useCurveHeader } from "@/lib/curve/useRing";

export default function CurveClaimPage() {
  // the page has its own wallet field (the payout address), so the header's wallet goes in as headerWallet*
  const { wallet, walletError, ...head } = useCurveHeader("curve", "claim");
  return <RingsCurveDeskClaim {...head} headerWallet={wallet} headerWalletError={walletError} {...useCurveFooter()} {...useCurveClaim()} />;
}
