// test helper: a wallet's SOL into a ring the way the site puts it there, ie a public deposit for a Rings account and
// a top-up that spends it. no call of the program takes a wallet's deposit directly.
import { SOL_MINT, ShieldedKeypair, buildDepositTransaction } from "@heliuslabs/spr";
import { exitIx, mainPoolSol, relayCost } from "./curve-ring.mjs";

// amount lamports from wallet into w's ring. deposit() signs the deposit tx as the wallet and sends it, relay() sends
// the top-up; returns what relay() answered. the wallet pays the relay fee, and the deposit's own fee, on top
export async function fund(w, { wallet, amount, relayer, deposit, relay }) {
  const { client } = w;
  const owner = ShieldedKeypair.generate();
  const relayFee = await relayCost(client);
  const { slot } = await deposit(
    await buildDepositTransaction({ client, feePayer: wallet, depositor: wallet, recipient: owner.shieldedAddress(), asset: SOL_MINT, amount: amount + relayFee }),
  );
  const top = await w.topUp({ owner, notes: await mainPoolSol(client, owner, slot), relayer, relayFee });
  const r = await relay(await exitIx(relayer, top, { relayer }));
  w.add(top.utxo);
  return r;
}
