"use client";
// terminal.<host>/token/<mint>: chart, public trades, the trade box paid from the ring (data from useCurveCoin) and
// the floating instant trade panel
import dynamic from "next/dynamic";
import { useParams } from "next/navigation";
import { useCallback } from "react";
import { InstantTradePanel, renderRingInstantToggle } from "@/components/terminal/InstantTrade";
import { HeaderPnl, PnlRow } from "@/components/terminal/PnlCard";
import { OpeningLine } from "@/components/terminal/Opening";
import { PoolLine } from "@/components/terminal/PoolLine";
import { StakedRows } from "@/components/terminal/StakedRows";
import RingsCurveDeskCoin from "@/design/RingsCurveDeskCoin";
import RingsCurveDeskRewards from "@/design/RingsCurveDeskRewards";
import { useCurveCoin } from "@/lib/adapters/useCurveCoin";
import { useOpenCoins } from "@/lib/curve/openCoins";
import { useOpenSearch } from "@/lib/curve/search";
import { useCurveHeader } from "@/lib/curve/useRing";

// lightweight-charts needs the browser
const Chart = dynamic(() => import("@/components/terminal/TerminalChart"), { ssr: false });

export default function CurveCoinPage() {
  const { mint } = useParams<{ mint: string }>();
  const header = useCurveHeader("terminal", "coin");
  const { instant, chart, pnl, pool, opening, rewards, feeCard, ...coin } = useCurveCoin(mint);
  const open = useOpenCoins({ mint, tk: coin.token.tk, img: coin.token.img });
  const renderChart = useCallback(
    (o: { height: number; onHover: (t: number | null) => void }) => (
      <Chart
        candles={chart.candles} sec={chart.sec} unit={chart.unit} tv={chart.tv} prefix={chart.prefix}
        marks={chart.marks} lines={chart.lines} boosts={chart.boosts} height={o.height} onHover={o.onHover} keepView room={12}
      />
    ),
    [chart],
  );
  // p&l in the header and in the holding box, both can open the share card
  const renderHeaderPnl = useCallback(() => <HeaderPnl data={pnl} compact />, [pnl]);
  const { staked, free } = coin.balance;
  const renderHoldPnl = useCallback(
    () => (staked ? <StakedRows staked={staked} free={free}><PnlRow data={pnl} /></StakedRows> : <PnlRow data={pnl} />),
    [staked, free, pnl],
  );
  const renderPool = useCallback(() => <PoolLine pool={pool} />, [pool]);
  return (
    <>
      <RingsCurveDeskCoin
        {...header} {...coin} {...open} onOpenSearch={useOpenSearch()}
        renderInstantToggle={renderRingInstantToggle} renderChart={renderChart} renderHeaderPnl={renderHeaderPnl} renderHoldPnl={renderHoldPnl} renderPool={renderPool}
        openingLine={<OpeningLine now={opening} />}
        rewardsCard={feeCard ? <RingsCurveDeskRewards {...feeCard} {...rewards} /> : null}
      />
      <InstantTradePanel {...instant} />
    </>
  );
}
