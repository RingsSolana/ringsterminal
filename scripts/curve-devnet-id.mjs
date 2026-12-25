// points a devnet script at the test copy of rings_curve that .env.devnet.local names (NEXT_PUBLIC_RINGS_CURVE_ID).
// for the live program set CURVE_ID=BGKujTTHo42nrHgaU6hJ9X8Wuzy2rMNwaiQssfvqring. import it before curve-ring.mjs,
// which reads CURVE_ID once at load. setting() reads any other line of that file
import { readFileSync } from "node:fs";

export const setting = (name) => readFileSync(new URL("../.env.devnet.local", import.meta.url), "utf8").match(new RegExp(`^${name}=(.+)$`, "m"))?.[1]?.trim();
process.env.CURVE_ID ||= setting("NEXT_PUBLIC_RINGS_CURVE_ID") ?? "";
if (!process.env.CURVE_ID) throw new Error("NEXT_PUBLIC_RINGS_CURVE_ID is not in web/.env.devnet.local");
