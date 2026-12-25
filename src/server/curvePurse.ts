// the relayer's wallet pays for every send, so it's read once a minute. the owner gets a Telegram message when it runs
// low, and no coin is made while it's nearly empty so trades, payouts and exits keep going

const LOW = 100_000_000n; // under this the owner is told
const LEAST = 30_000_000n; // under this no coin is made: each lays out ~0.015 SOL before its payment brings it back
const AGAIN = 12 * 3_600_000; // re-tell about a wallet that stays low after this long
const EVERY = 60_000;

// `told`: how bad it was when the owner was last told (1 low, 2 nearly empty) and when
type Purse = { on?: boolean; lamports?: bigint; told: 0 | 1 | 2; toldAt: number };
const slots = globalThis as { __ringsCurvePurse?: Purse };
const purse = () => (slots.__ringsCurvePurse ??= { told: 0, toldAt: 0 });

// nearly empty when last read
export const purseEmpty = () => (purse().lamports ?? LEAST) < LEAST;

// to the owner's chat via the alert bot (RINGS_CURVE_ALERT_BOT + RINGS_CURVE_ALERT_CHAT), just the log w/o them
export async function tell(text: string) {
  console.error(text);
  const token = process.env.RINGS_CURVE_ALERT_BOT?.trim();
  const chat = process.env.RINGS_CURVE_ALERT_CHAT?.trim();
  if (!token || !chat) return true;
  const base = process.env.TELEGRAM_API_BASE?.trim() || "https://api.telegram.org";
  const r = await fetch(`${base}/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  if (!r?.ok) console.error(`curve: that message didn't reach Telegram (${r?.status ?? "no answer"}); again in a minute`);
  return !!r?.ok;
}

async function look(p: Purse, read: () => Promise<bigint>, wallet: string, coin: string) {
  p.lamports = await read();
  const level = p.lamports < LEAST ? 2 : p.lamports < LOW ? 1 : 0;
  if (level === 0) p.told = 0;
  if (level === 0 || (level <= p.told && Date.now() - p.toldAt < AGAIN)) return;
  const left = `${(Number(p.lamports) / 1e9).toFixed(4)} ${coin} left`;
  const said = await tell(
    level === 2
      ? `Rings Curve: the wallet that pays for every trade is nearly empty, ${left}. New coins are paused until you top it up: ${wallet}`
      : `Rings Curve: the wallet that pays for every trade is running low, ${left}. Top it up before it's empty: ${wallet}`,
  );
  if (said) Object.assign(p, { told: level, toldAt: Date.now() });
}

// watches `wallet` (lamports from `read`) for as long as the server runs
export function watchPurse(read: () => Promise<bigint>, wallet: string, coin: string) {
  const p = purse();
  if (p.on) return;
  p.on = true;
  void (async () => {
    for (;;) {
      // a failed read is tried again in a minute
      await look(p, read, wallet, coin).catch(() => {});
      // inline sleep keeps this file import-free for scripts/curve-alert-link.ts
      await new Promise((r) => setTimeout(r, EVERY));
    }
  })();
}
