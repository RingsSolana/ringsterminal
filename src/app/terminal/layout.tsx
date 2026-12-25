// ring, quick buy and the search window are shared by all terminal pages. the experimental notice sits on top until
// it's been accepted in this browser
import type { Metadata } from "next";
import { ExperimentalNotice } from "@/components/terminal/ExperimentalNotice";
import { QuickBuyProvider } from "@/lib/curve/quickBuy";
import { CurveSearch } from "@/lib/curve/search";
import { CurveRingProvider } from "@/lib/curve/useRing";

export const metadata: Metadata = {
  title: "Rings Terminal",
  description: "Trade Rings Curve coins from a private ring, on devnet. Independent; not affiliated with Helius.",
  robots: { index: false, follow: false },
};

export default function TerminalLayout({ children }: { children: React.ReactNode }) {
  return (
    <CurveRingProvider>
      <QuickBuyProvider>
        <CurveSearch>{children}</CurveSearch>
      </QuickBuyProvider>
      <ExperimentalNotice site="terminal" />
    </CurveRingProvider>
  );
}
