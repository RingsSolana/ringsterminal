// test helper: a ring wallet the way the site's first page ran it, every note owned by the one-time key it shows.
// rings still hold notes like that; they pay apart until moved in (strays, moveIn)
import { RingWallet } from "./curve-ring.mjs";

class OlderWallet extends RingWallet {
  add(utxo) {
    super.add({ ...utxo, key: utxo.id });
  }

  sealedTo(kp) {
    return kp.shieldedAddress();
  }

  recipient(i) {
    const own = this.own;
    this.own = this.key(i);
    try {
      return super.recipient(i);
    } finally {
      this.own = own;
    }
  }

  ours(outputs, amount) {
    return outputs.find((o) => o.amount === amount && o.ownerAddress);
  }
}

// another wallet on w's keys, its next entry after w's, w/ none of w's notes. w reads what it makes
export function olderWallet(w) {
  const o = new OlderWallet(w.client, w.master, w.registry);
  o.next = w.next;
  o.proofFee = w.proofFee;
  return o;
}
