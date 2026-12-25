// Postgres, in the schema DATABASE_URL points at (search_path). SCHEMA has the sign-in and screening tables, the fee
// redirect and claim tables come from redirectTables() in curveRedirect.ts. sdn_addresses isn't made here either:
// the schema only has a view of a sanctions list kept elsewhere, nothing in this app writes to it.
import { Pool } from "pg";
import { env } from "./env";

let pool: Pool | null = null;
let ready: Promise<void> | null = null;
const db = () => {
  if (!pool) {
    pool = new Pool({ connectionString: env().databaseUrl, max: 4, idleTimeoutMillis: 5_000 });
    pool.on("error", (e) => console.error("postgres idle client error:", e.message));
  }
  return pool;
};

export async function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  await (ready ??= migrate().catch((e) => {
    ready = null;
    throw e;
  }));
  return (await db().query(sql, params)).rows as T[];
}

export async function one<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
  return (await query<T>(sql, params))[0] ?? null;
}

const SCHEMA = `
create table if not exists users (
  wallet          text primary key,
  msg_x25519      text not null,            -- public messaging key (base64)
  msg_ed25519     text not null,            -- public message-signing key (base64)
  account_key     text not null,            -- public address of the Rings account key
  login_message   text not null,            -- the wallet-signed message that binds the keys above
  login_signature text not null,            -- base58
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create table if not exists nonces (
  nonce      text primary key,
  created_at timestamptz not null default now()
);
create table if not exists sessions (
  token      text primary key,
  wallet     text not null,
  expires_at timestamptz not null
);
create table if not exists screening_log (
  id         bigserial primary key,
  wallet     text not null,
  context    text not null,
  blocked    boolean not null,
  created_at timestamptz not null default now()
);
`;

async function migrate() {
  // curve_devnet or nothing, so this never runs against some other app's tables
  const { rows } = await db().query("select current_schema() as s");
  if (rows[0]?.s !== "curve_devnet") throw new Error("DATABASE_URL doesn't name the curve_devnet schema");
  await db().query(SCHEMA);
}
