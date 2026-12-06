/**
 * test-override-number-check.ts: the typed-number duplicate check asks the
 * mirror about ONE number, never the whole year (deep audit 2 S4, owner yes
 * 6-Dec-2026). A plain read of every number stopped at the server's 1,000-row
 * page while Sales (1,039) and Payment (1,326) were already past it, so a
 * duplicate could pass the guard. Offline: no Tally, no database.
 *
 *   npx tsx server/scripts/test-override-number-check.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as sp from "../src/services/safePush";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed++; else { failed++; console.log(`FAIL ${name} ${detail}`); }
}

const ilikeExact = (sp as unknown as { ilikeExact?: (s: string) => string }).ilikeExact
  ?? (sp as unknown as { default: { ilikeExact: (s: string) => string } }).default.ilikeExact;

check("plain number unchanged", ilikeExact("26-27/0016") === "26-27/0016");
check("underscore escaped", ilikeExact("A_1") === "A\\_1", ilikeExact("A_1"));
check("percent escaped", ilikeExact("50%") === "50\\%", ilikeExact("50%"));
check("backslash escaped", ilikeExact("x\\y") === "x\\\\y", ilikeExact("x\\y"));

const src = readFileSync(join(__dirname, "../src/services/safePush.ts"), "utf8");
const fn = src.slice(src.indexOf("async function existingNumbersForOverride("), src.indexOf("export interface SafePushResult"));
check("asks about the typed number", /\.ilike\("voucher_number", ilikeExact\(voucherNumber\.trim\(\)\)\)/.test(fn));
check("reads at most one row", /\.limit\(1\)/.test(fn));
check("caller passes the number", /existingNumbersForOverride\(company, payload\.voucherType, payload\.date, payload\.voucherNumber\)/.test(src));

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
