// Sanctions screening against sdn_addresses (the crypto addresses on OFAC's SDN list, 0x ones stored lowercase).
// Every check goes into screening_log. Kept to this one function so a screening provider could plug in here.
import { one, query } from "./db";

export async function isSanctioned(wallet: string, context: string): Promise<boolean> {
  if (/^0x[0-9a-fA-F]{40}$/.test(wallet)) wallet = wallet.toLowerCase();
  const hit = await one<{ address: string }>("select address from sdn_addresses where address = $1", [wallet]);
  const blocked = Boolean(hit);
  await query("insert into screening_log (wallet, context, blocked) values ($1, $2, $3)", [wallet, context, blocked]);
  return blocked;
}
