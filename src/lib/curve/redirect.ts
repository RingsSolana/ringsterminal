// Fee redirects: a coin's rewards share goes to someone else for good (a wallet, a GitHub or an X account), Rings
// claims it and pays it out (server/curveRedirect.ts). No deps in here, the pages and the server both import it.

export type RedirectKind = "wallet" | "github" | "x";
export type SocialKind = Exclude<RedirectKind, "wallet">;
export const SOCIAL_KINDS: SocialKind[] = ["github", "x"];
export const SOCIAL_NAME: Record<SocialKind, string> = { github: "GitHub", x: "X" };

export interface Redirect {
  kind: RedirectKind;
  // wallet address, or the account's numeric id (a handle can pass to somebody else)
  id: string;
  name: string; // handle without the @, "" for a wallet
}
// plus what's been paid out so far, in the coin's unit (lamports, or the pair coin's), and the account's avatar
export type RedirectPaid = Redirect & { paid: string; avatar: string | null };

// test before decoding anything, decoding time grows with the square of the length
export const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const isSocial = (kind: unknown): kind is SocialKind => kind === "github" || kind === "x";
export const isRedirectKind = (kind: unknown): kind is RedirectKind => kind === "wallet" || isSocial(kind);
// whose share a payout row is, as the server keys it
export const ownerOf = (to: Pick<Redirect, "kind" | "id">) => `${to.kind}:${to.id}`;

// handle from whatever got typed or pasted (@name, github.com/name, x.com/name?s=20 ...), null if it can't be one
export function handleOf(kind: SocialKind, text: string): string | null {
  const name = text
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^(www|mobile)\./i, "")
    .replace(kind === "github" ? /^github\.com\//i : /^(x|twitter)\.com\//i, "")
    .replace(/^@/, "")
    .split(/[/?#]/)[0]!;
  return (kind === "github" ? /^[a-z\d][a-z\d_-]{0,38}$/i : /^[a-z\d_]{1,15}$/i).test(name) ? name : null;
}

const cutAddress = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;
// "@octocat", or the wallet's short address
export const redirectName = (r: Redirect) => (r.kind === "wallet" ? cutAddress(r.id) : `@${r.name}`);
// "@octocat on GitHub", "wallet 7xKX…gAsU"
export const redirectWords = (r: Redirect) => (r.kind === "wallet" ? `wallet ${cutAddress(r.id)}` : `@${r.name} on ${SOCIAL_NAME[r.kind]}`);
export const profileHref = (r: Redirect) => (r.kind === "github" ? `https://github.com/${r.name}` : r.kind === "x" ? `https://x.com/${r.name}` : "");
