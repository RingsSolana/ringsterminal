// curve.<host>: coin list, make a coin, the ring. coins themselves trade in the terminal. InstantTips shows title
// tooltips right away instead of the browser's slow ones
import type { Metadata } from "next";
import InstantTips from "@/components/InstantTips";
import { ExperimentalNotice } from "@/components/terminal/ExperimentalNotice";
import { CurveRingProvider } from "@/lib/curve/useRing";

export const metadata: Metadata = {
  title: "Rings Curve",
  description: "Make a coin on Rings' own private bonding curve, on devnet. Independent; not affiliated with Helius.",
  robots: { index: false, follow: false },
};

export default function CurveLayout({ children }: { children: React.ReactNode }) {
  return (
    <CurveRingProvider>
      {children}
      <InstantTips />
      <ExperimentalNotice site="curve" />
    </CurveRingProvider>
  );
}
