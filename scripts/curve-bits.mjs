// plain bits the suites share, ring-local too: this file imports nothing, so loading it picks no program id
// (curve-e2e.mjs does, through curve-devnet-id.mjs)

export const sum = (xs) => xs.reduce((s, x) => s + x, 0n);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// seconds since t, for the logs
export const secs = (t) => ((Date.now() - t) / 1000).toFixed(1);
// lamports as SOL, an address by its ends
export const sol = (l) => (Number(l) / 1e9).toFixed(9);
export const short = (a) => `${String(a).slice(0, 4)}…${String(a).slice(-4)}`;
// a check that ends the run
export const must = (ok, what) => {
  if (!ok) throw new Error(`failed: ${what}`);
};

// a sig's status once it's "confirmed" (or finalized), err and all. polls up to tries times, ms apart, then gives up
export async function confirmedStatus(rpc, sig, tries = 120, ms = 500) {
  for (let i = 0; i < tries; i++) {
    const st = (await rpc.getSignatureStatuses([sig]).send()).value[0];
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return st;
    await sleep(ms);
  }
  throw new Error(`not confirmed: ${sig}`);
}

// one note as a string, so two records compare note by note
export const noteKey = (u) => [u.key, u.id, u.asset, u.amount, Buffer.from(u.blinding).toString("hex"), u.spent].join(":");

// a sell of everything empties its notes; a smaller piece leaves change and gets cut to 3 significant figures (sellPlan)
export const emptied = (p) => p.pay.rest.amount === 0n;
export const cut = (p) => p.pay.rest.amount > 0n && String(p.tokens).replace(/0+$/, "").length <= 3;

// what a trade gave w besides its change: a note of its ring's key, wich the payment names ("out", or "refund" for
// what a bonding buy sends back)
export const outOf = (w, pay, asset, amount, what = "out") =>
  ({ key: pay.rest.key, id: w.payKey(what, pay.spends), asset, amount, blinding: w.blinding(w.payKey(what, pay.spends)) });

// a coin's picture for /api/curve/meta
export const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
