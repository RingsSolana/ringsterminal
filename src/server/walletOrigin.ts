// Rings Wallet's own pages: browsers set an extension's Origin themselves. the fixed id comes from the "key" in the
// extension's manifest, RINGS_WALLET_EXTENSION_IDS adds more (comma-separated), eg a store build
const WALLET_ORIGINS = new Set(
  ["polncinkggpfflechknjkjokigacghgj", ...(process.env.RINGS_WALLET_EXTENSION_IDS ?? "").split(",")]
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => `chrome-extension://${id}`),
);

export const fromRingsWallet = (req: Request) => WALLET_ORIGINS.has(req.headers.get("origin") ?? "");
