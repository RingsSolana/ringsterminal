// Remembers an unlock in this browser so a refresh doesn't ask for the wallet again. The root of the wallet's Rings
// keys (keyRoot in core/keys.ts) sits in this site's IndexedDB, encrypted with an AES-GCM key that's kept there too as
// a non-extractable CryptoKey (page code can use it, not read it). Per wallet and key site, for 7 days (as long as a
// sign-in lasts), forgotten on Disconnect.
// nb: while its kept, this browser profile can use the private balance without the wallet. Any storage failure
// (private window, blocked storage) just means unlocking with the wallet.
const DB = "rings-unlock";
const STORE = "kv";
const DAYS = 7;

function db(): Promise<IDBDatabase> {
  return new Promise((ok, fail) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
}
async function op<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  try {
    return await new Promise<T>((ok, fail) => {
      const req = run(d.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => ok(req.result);
      req.onerror = () => fail(req.error);
    });
  } finally {
    d.close();
  }
}
const get = <T>(key: string) => op<T | undefined>("readonly", (s) => s.get(key) as IDBRequest<T | undefined>);
const put = (key: string, value: unknown) => op("readwrite", (s) => s.put(value, key));
const del = (key: string) => op("readwrite", (s) => s.delete(key));

// this browser's own key for the stored roots, made once and never extractable
async function deviceKey(): Promise<CryptoKey> {
  const have = await get<CryptoKey>("device-key");
  if (have) return have;
  const k = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await put("device-key", k);
  return k;
}
type Kept = { iv: Uint8Array; data: ArrayBuffer; until: number };
const slot = (wallet: string, keyHost: string) => `root:${wallet}:${keyHost}`;

export async function rememberUnlock(wallet: string, keyHost: string, root: Uint8Array) {
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(slot(wallet, keyHost)) }, await deviceKey(), root as BufferSource);
    await put(slot(wallet, keyHost), { iv, data, until: Date.now() + DAYS * 86_400_000 } satisfies Kept);
  } catch {
    // not kept: the next visit unlocks with the wallet
  }
}

/** The remembered root for this wallet and key site, or null (none, expired, or unreadable and then dropped). */
export async function recallUnlock(wallet: string, keyHost: string): Promise<Uint8Array | null> {
  try {
    if (typeof indexedDB === "undefined") return null;
    const kept = await get<Kept>(slot(wallet, keyHost));
    if (!kept) return null;
    if (kept.until < Date.now()) {
      await del(slot(wallet, keyHost));
      return null;
    }
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: kept.iv as BufferSource, additionalData: new TextEncoder().encode(slot(wallet, keyHost)) }, await deviceKey(), kept.data);
    return new Uint8Array(plain);
  } catch {
    await del(slot(wallet, keyHost)).catch(() => {});
    return null;
  }
}

// drops one wallet's unlock: a ring closed on this device, or a phone wallet that ended the connection
export async function forgetUnlock(wallet: string, keyHost: string) {
  try {
    if (typeof indexedDB !== "undefined") await del(slot(wallet, keyHost));
  } catch {
    // nothing kept
  }
}

// Disconnect: every unlock this browser remembers goes, the device key with them
export async function forgetUnlocks() {
  try {
    await op("readwrite", (s) => s.clear());
  } catch {
    // nothing kept
  }
}
