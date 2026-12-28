// A signed-in Rings user, the same in the browser and in Node: derived keys, API access and the SDK client.
import { ed25519 } from "@noble/curves/ed25519";
import { b64, base58, utf8 } from "./codec";
import { deriveKeys, keyMessage, keyRoot, keysFromRoot, loginMessage, resumeMessage, type RingsKeys } from "./keys";
import { keypairFromSeed, ringsClient, type Network, type SprClient } from "./chain";

/** What Rings needs from a wallet: sign a message, and sign a base64 v0 transaction. */
export interface WalletSigner {
  address: string;
  signMessage(message: Uint8Array): Promise<Uint8Array>;
  signTransaction(base64Wire: string): Promise<string>;
}

export class Api {
  cookie = "";
  constructor(readonly base: string, readonly browser: boolean) {}
  async call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers: { "content-type": "application/json", ...(this.browser ? {} : { cookie: this.cookie }) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      credentials: "same-origin",
    });
    if (!this.browser) {
      const set = res.headers.get("set-cookie");
      if (set) this.cookie = set.split(";")[0]!;
    }
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw Object.assign(new Error(data.error ?? `Request failed (${res.status})`), { status: res.status, data });
    return data;
  }
}

export class RingsSession {
  private constructor(
    readonly wallet: WalletSigner,
    readonly keys: RingsKeys,
    readonly api: Api,
    readonly client: SprClient,
    readonly network: Network,
  ) {}

  // two wallet prompts: the key message (stays local), then the sign-in that binds the public keys to the wallet.
  // `keyHost` is the site the keys belong to when it isn't `host` (every site uses the bare address's keys)
  static async start(input: { wallet: WalletSigner; origin: string; host: string; keyHost?: string; network: Network; browser: boolean }) {
    const keySig = await input.wallet.signMessage(utf8(keyMessage(input.keyHost ?? input.host, input.wallet.address)));
    const keys = deriveKeys(input.wallet.address, keySig);
    keySig.fill(0);
    const api = new Api(input.browser ? "" : input.origin, input.browser);
    await RingsSession.walletSignIn(api, input.wallet, keys, input.host);
    const client = await ringsClient(input.origin, input.network);
    return new RingsSession(input.wallet, keys, api, client, input.network);
  }

  /** The root of every Rings key: one wallet prompt (the key message), its signature never kept. */
  static async keyRootFrom(wallet: WalletSigner, keyHost: string): Promise<Uint8Array> {
    const keySig = await wallet.signMessage(utf8(keyMessage(keyHost, wallet.address)));
    const root = keyRoot(wallet.address, keySig);
    keySig.fill(0);
    return root;
  }

  /**
   * A session from a key root, just unlocked or remembered by this browser (lib/unlockStore.ts). Signs in the quietest
   * way that works: the session cookie this browser already has, else a resume signed by the Rings keys (no prompt, the
   * wallet must have signed in before), else the wallet's own sign-in (one prompt). `quiet` never prompts: null when
   * neither of the first two works.
   */
  static async open(input: { wallet: WalletSigner; root: Uint8Array; origin: string; host: string; network: Network; browser: boolean; quiet?: boolean }): Promise<RingsSession | null> {
    const keys = keysFromRoot(input.wallet.address, input.root);
    const api = new Api(input.browser ? "" : input.origin, input.browser);
    const signedIn = await api.call<{ wallet: string | null }>("/api/auth/session").catch(() => ({ wallet: null }));
    if (signedIn.wallet !== input.wallet.address) {
      let resumed = false;
      try {
        const { nonce, issuedAt } = await api.call<{ nonce: string; issuedAt: string }>("/api/auth/nonce", { method: "POST" });
        const message = resumeMessage({ domain: input.host, wallet: input.wallet.address, nonce, issuedAt });
        await api.call("/api/auth/resume", { body: { message, signature: b64(ed25519.sign(utf8(message), keys.msg.edSecret)) } });
        resumed = true;
      } catch {
        // no resume, the wallet signs in instead (unless quiet)
      }
      if (!resumed) {
        if (input.quiet) return null;
        await RingsSession.walletSignIn(api, input.wallet, keys, input.host);
      }
    }
    const client = await ringsClient(input.origin, input.network);
    return new RingsSession(input.wallet, keys, api, client, input.network);
  }

  // one prompt, binds the Rings public keys to the wallet
  private static async walletSignIn(api: Api, wallet: WalletSigner, keys: RingsKeys, host: string) {
    const { nonce, issuedAt } = await api.call<{ nonce: string; issuedAt: string }>("/api/auth/nonce", { method: "POST" });
    const account = keypairFromSeed(keys.accountSeed).toSolanaSigner().address;
    const message = loginMessage({
      domain: host,
      wallet: wallet.address,
      nonce,
      issuedAt,
      x25519: b64(keys.msg.x25519Public),
      ed25519: b64(keys.msg.edPublic),
      account,
    });
    const signature = base58(await wallet.signMessage(utf8(message)));
    // the account key signs it too, so the server only binds an account key the signer really holds
    const accountSignature = base58(ed25519.sign(utf8(message), keys.accountSeed));
    await api.call("/api/auth/verify", { body: { message, signature, accountSignature } });
  }

  get account() {
    return keypairFromSeed(this.keys.accountSeed);
  }
  get accountAddress() {
    return this.account.toSolanaSigner().address;
  }
}
