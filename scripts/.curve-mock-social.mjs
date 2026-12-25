// stand-ins for GitHub's and X's sign-in and user lookups, for a devnet server on this machine (test helper, not
// shipped). curve-redirect-e2e.mjs signs in through it; start it on 3131 for that one.
//   node scripts/.curve-mock-social.mjs [port]   default 3110
// the service finds it through RINGS_GITHUB_WEB=<it>/gh, RINGS_GITHUB_API=<it>/ghapi, RINGS_X_WEB=<it>/x and
// RINGS_X_API=<it>/xapi, w/ the test app keys from APPS below as RINGS_GITHUB_CLIENT_ID / _SECRET, RINGS_X_CLIENT_ID /
// _SECRET and RINGS_X_BEARER. claim callbacks go back to curve.localhost or 127.0.0.1 (launch.localhost too).
// who signs in next: POST /as {"github":"octocat","x":"toly"} ("" = the person cancels). GET /log: what was asked.
// POST /ask {"on":true}: the sign-in page asks "Continue as …?" first, like the real one. POST /fail and /rename: below.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const port = Number(process.argv[2] ?? 3110);
const me = `http://127.0.0.1:${port}`;
// test values only; the service under test has to run w/ the same ones
const APPS = { github: { id: "test-github-id", secret: "test-github-secret" }, x: { id: "test-x-id", secret: "test-x-secret", bearer: "test-x-bearer" } };
const GITHUB = [
  { id: 583231, login: "octocat", name: "The Octocat", type: "User", c: [36, 41, 46] },
  { id: 1024025, login: "torvalds", name: "Linus Torvalds", type: "User", c: [200, 120, 40] },
  { id: 9919, login: "github", name: "GitHub", type: "Organization", c: [90, 90, 90] },
  { id: 777001, login: "a-very-long-github-user-name-up-to-39-ch", name: "Someone With A Very Long Display Name Who Also Likes Emoji 🪐🪐🪐", type: "User", c: [60, 90, 200] },
  { id: 777002, login: "nobody-paid", name: null, type: "User", c: [20, 160, 90] },
  { id: 777100, login: "RingsSolana", name: "Rings", type: "User", c: [22, 22, 22], rings: true },
  { id: 777200, login: "test-community", name: "Test Community", type: "Organization", c: [40, 120, 110] },
];
const X = [
  { id: "44196397", username: "elonmusk", name: "Elon Musk", c: [20, 20, 20] },
  { id: "1091414712", username: "toly", name: "toly", c: [150, 70, 250] },
  { id: "1777777777777777777", username: "RingsSolana", name: "Rings", c: [255, 106, 61] },
  { id: "1888888888888888888", username: "Ringssol", name: "Rings", c: [22, 22, 22], rings: true },
  { id: "1999999999999999991", username: "test_community", name: "Test Community", c: [130, 80, 160] },
];
const accounts = { github: GITHUB, x: X };
const nameOf = { github: "login", x: "username" };

// ---- a plain 96x96 png per account: its color w/ a light head and shoulders on it
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (b) => {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4), sum = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type), data]);
  len.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, sum]);
};
function png([r, g, b], n = 96) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(n, 0);
  head.writeUInt32BE(n, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((n * 3 + 1) * n);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const d = Math.hypot(x - n / 2, y - n / 2 - 8), lit = d < 20 || (y > 66 && Math.abs(x - n / 2) < 30);
      rows.set(lit ? [245, 240, 232] : [r, g, b], y * (n * 3 + 1) + 1 + x * 3);
    }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const RINGS = fileURLToPath(new URL("../.devdata/cases/rings-avatar.png", import.meta.url));
const picture = (a) => (a.rings && existsSync(RINGS) ? readFileSync(RINGS) : png(a.c));

let as = { github: "octocat", x: "toly" };
let asks = false;
const page = (kind, a, yes, no) => {
  const site = kind === "github" ? "GitHub" : "X";
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stand-in for ${site}</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3f1ec;color:#111;font:16px/1.5 system-ui,sans-serif;padding:24px}
main{width:min(420px,100%);background:#fff;border:1px solid #d8d4ca;border-radius:8px;padding:28px}small{display:block;color:#6a665d;margin-bottom:18px}
.who{display:flex;gap:14px;align-items:center;margin-bottom:22px}.who img{width:56px;height:56px;border-radius:50%}.who b{display:block}h1{font-size:20px;line-height:1.3;margin:0 0 18px}
a{display:block;text-align:center;padding:12px;border-radius:6px;text-decoration:none;font-weight:600}.yes{background:#111;color:#fff}.no{color:#111;margin-top:8px}</style></head><body><main>
<small>Local test: this page stands in for ${site} on this PC.</small><h1>Rings wants to read your ${site} profile</h1>
<div class="who"><img src="${pic(kind, a)}" alt=""><span><b>${a.name ?? a[nameOf[kind]]}</b>@${a[nameOf[kind]]}</span></div>
<a class="yes" href="${yes}">Continue as @${a[nameOf[kind]]}</a><a class="no" href="${no}">Cancel</a></main></body></html>`;
};
// set by POST /fail {"github":503}: every lookup at that provider answers w/ that status.
// POST /rename {"kind","id","to"}: gives that account a new name
let fail = {};
const codes = new Map();
const tokens = new Map();
const log = [];
const pic = (kind, a) => `${me}/avatar/${kind}/${a.id}${kind === "x" ? "_normal" : ""}.png`;
const githubUser = (a) => ({ login: a.login, id: a.id, name: a.name, type: a.type, avatar_url: pic("github", a) });
const xUser = (a) => ({ id: a.id, name: a.name, username: a.username, profile_image_url: pic("x", a) });
const basicOk = (req, app) => req.headers.authorization === `Basic ${Buffer.from(`${app.id}:${app.secret}`).toString("base64")}`;

createServer(async (req, res) => {
  const url = new URL(req.url, me);
  let body = "";
  for await (const c of req) body += c;
  const form = new URLSearchParams(body);
  const send = (status, value, head = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...head });
    res.end(value === undefined ? "" : JSON.stringify(value));
  };
  const p = url.pathname;
  if (p === "/as") {
    as = { ...as, ...JSON.parse(body) };
    return send(200, as);
  }
  if (p === "/ask") {
    asks = !!JSON.parse(body).on;
    return send(200, { asks });
  }
  if (p === "/fail") {
    fail = JSON.parse(body);
    return send(200, fail);
  }
  if (p === "/rename") {
    const { kind, id, to } = JSON.parse(body);
    const a = accounts[kind].find((x) => String(x.id) === String(id));
    a[nameOf[kind]] = to;
    return send(200, a);
  }
  if (p === "/log") return send(200, { log, open: [...tokens.values()] });
  log.push(`${req.method} ${p}`);

  const avatar = p.match(/^\/avatar\/(github|x)\/(\d+)(?:_normal|_bigger)?\.png$/);
  if (avatar) {
    const a = accounts[avatar[1]].find((x) => String(x.id) === avatar[2]);
    res.writeHead(a ? 200 : 404, { "content-type": "image/png" });
    return res.end(a ? picture(a) : "");
  }

  // ---- the sign-in page: goes straight back to redirect_uri (unless /ask is on)
  const authorize = { "/gh/login/oauth/authorize": "github", "/x/i/oauth2/authorize": "x" }[p];
  if (authorize) {
    const q = url.searchParams;
    if (q.get("client_id") !== APPS[authorize].id) return send(400, { error: "client_id" });
    if (!q.get("state")) return send(400, { error: "state" });
    if (q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) return send(400, { error: "pkce" });
    if (authorize === "x" && (q.get("response_type") !== "code" || q.get("scope") !== "users.read tweet.read")) return send(400, { error: "x params" });
    const callback = /^http:\/\/(launch\.localhost:\d+\/api\/launch|(curve\.localhost|127\.0\.0\.1):\d+\/api\/curve)\/claim\/callback\/(github|x)$/;
    if (!callback.test(q.get("redirect_uri") ?? "")) return send(400, { error: `redirect_uri ${q.get("redirect_uri")}` });
    const back = new URL(q.get("redirect_uri"));
    back.searchParams.set("state", q.get("state"));
    let a = accounts[authorize].find((x) => x[nameOf[authorize]] === as[authorize]);
    const answer = q.get("answer");
    if (asks && a && !answer) {
      const esc = (v) => `${url.pathname}${url.search}&answer=${v}`.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(page(authorize, a, esc("yes"), esc("no")));
    }
    if (answer === "no") a = undefined;
    if (!a) back.searchParams.set("error", "access_denied");
    else {
      const code = randomBytes(12).toString("hex");
      codes.set(code, { kind: authorize, a, challenge: q.get("code_challenge"), redirect: q.get("redirect_uri"), until: Date.now() + (authorize === "x" ? 30_000 : 600_000) });
      back.searchParams.set("code", code);
    }
    return send(302, undefined, { location: back.href });
  }
  const tokenOf = { "/gh/login/oauth/access_token": "github", "/xapi/2/oauth2/token": "x" }[p];
  if (tokenOf && req.method === "POST") {
    const app = APPS[tokenOf];
    // github answers a bad app w/ 200, x w/ 401
    if (tokenOf === "github" && (form.get("client_id") !== app.id || form.get("client_secret") !== app.secret)) return send(200, { error: "incorrect_client_credentials" });
    if (tokenOf === "x" && (!basicOk(req, app) || form.get("grant_type") !== "authorization_code")) return send(401, { error: "incorrect_client_credentials" });
    const c = codes.get(form.get("code"));
    codes.delete(form.get("code"));
    const proof = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    if (!c || c.kind !== tokenOf || c.until < Date.now() || c.redirect !== form.get("redirect_uri") || c.challenge !== proof) return send(tokenOf === "github" ? 200 : 400, { error: "bad_verification_code" });
    const token = randomBytes(16).toString("hex");
    tokens.set(token, { kind: tokenOf, id: c.a.id });
    return send(200, { access_token: token, token_type: "bearer", scope: tokenOf === "x" ? "users.read tweet.read" : "" });
  }
  if (p === `/ghapi/applications/${APPS.github.id}/token` && req.method === "DELETE") return basicOk(req, APPS.github) && tokens.delete(JSON.parse(body).access_token) ? send(204) : send(422, {});
  if (p === "/xapi/2/oauth2/revoke" && req.method === "POST") return basicOk(req, APPS.x) && tokens.delete(form.get("token")) ? send(200, { revoked: true }) : send(400, {});

  const kind = p.startsWith("/ghapi/") ? "github" : p.startsWith("/xapi/") ? "x" : null;
  if (!kind) return send(404, { message: "Not Found" });
  if (fail[kind]) return send(fail[kind], { message: "stand-in failure" });
  const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
  const mine = tokens.get(bearer);
  const wrap = (a) => {
    if (kind === "github") return a ? send(200, githubUser(a)) : send(404, { message: "Not Found" });
    return a ? send(200, { data: xUser(a) }) : send(200, { errors: [{ title: "Not Found Error" }] });
  };
  const rest = p.replace(/^\/(ghapi|xapi\/2)/, "");
  if (rest === (kind === "github" ? "/user" : "/users/me")) return mine?.kind === kind ? wrap(accounts[kind].find((a) => a.id === mine.id)) : send(401, { message: "Bad credentials" });
  if (kind === "github" ? !basicOk(req, APPS.github) : bearer !== APPS.x.bearer) return send(401, { message: "Bad credentials" });
  const byName = rest.match(kind === "github" ? /^\/users\/([^/]+)$/ : /^\/users\/by\/username\/([^/]+)$/);
  const byId = rest.match(kind === "github" ? /^\/user\/(\d+)$/ : /^\/users\/(\d+)$/);
  if (byName) return wrap(accounts[kind].find((a) => a[nameOf[kind]].toLowerCase() === decodeURIComponent(byName[1]).toLowerCase()));
  if (byId) return wrap(accounts[kind].find((a) => String(a.id) === byId[1]));
  send(404, { message: "Not Found" });
}).listen(port, "127.0.0.1", () => console.log(`stand-in GitHub and X on ${me}`));
