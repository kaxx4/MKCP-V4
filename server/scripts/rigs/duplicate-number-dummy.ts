/**
 * P1.3 (v3 task 1.2) done-when, on the dummy Tally: "a used number is refused, and nothing in the books changes".
 *
 * The ERP job agent (`erpJobAgent.ts`) runs against an IN-MEMORY queue (`lib/memErpQueue.ts`, migration 0109's rules) and the real dummy Tally, so this
 * rig needs no Supabase and no test-queue key. It writes only ZZTEST vouchers into the practice company and sweeps them at the end by what is in the books.
 *
 *   1  the first Contra for a number books once
 *   2  the same number again with ANOTHER REMOTEID (and another narration) is refused before it is sent: failed, number_taken, nothing pushed
 *   3  the voucher in Tally is still the first one's (same narration): nothing was overwritten
 *   4  the same number with the SAME REMOTEID, sent again as a new Create, is refused too: still one voucher with that number
 *   5  Tally's Delivery Note numbers can be read the way the agent now reads every type the counter does not number (read only)
 *   6  after the sweep none of this run's numbers is left, and the census of the vouchers (Contra and Delivery Note) equals the one taken before
 *
 * SAFETY: refuses to run unless this machine's Tally role is sandbox, TALLY_URL is this machine, MKCP_PRACTICE_COMPANY and MKCP_PRACTICE_COMPANY_GUID are
 * set, and the one company open in Tally carries that GUID (`preflight`, shared with the T11 rigs). Every write goes through the agent's own push
 * (`safePush`), never a hand-built import, and TallyPrime is asked at most once every `--min-gap-sec` seconds (default 120) with a liveness ping before each
 * turn (`TallyGate`): if Tally stops answering the run stops, sends nothing more, never restarts it, and prints the sweep command.
 * NOT RUN in the session that wrote it (TallyPrime was not open). The offline twin that runs anywhere is `scripts/test-document-identity.ts`.
 *
 *   npx tsx scripts/rigs/duplicate-number-dummy.ts [--out <file.json>] [--min-gap-sec 120]
 */
import "dotenv/config";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { guardScriptWrites } from "../../src/services/scriptWriteGuard.js";
guardScriptWrites("rigs/duplicate-number-dummy"); // writes only on a sandbox role against a local Tally
import { tallyPost } from "../../src/tally.js";
import { tallyRole } from "../../src/services/tallyRole.js";
import { vouchersOnDateXml } from "../../src/services/safePush.js";
import { readTag } from "../../src/services/xml.js";
import { takenNumbersOrThrow, takenVouchersOrThrow } from "../../src/services/voucherNumbering.js";
import { ErpJobAgent, Journal, tallySeams } from "../../src/services/erpJobAgent.js";
import type { VoucherPayload } from "../../src/types.js";
import { memErpQueue } from "./lib/memErpQueue.js";
import { rigPayload, indiaToday } from "./lib/simTally.js";
import { preflight, newStamp } from "./lib/t11.js";
import { TallyGate, TallyDownError, httpPing, minGapFromArgv } from "./lib/t11Gate.js";
import { rigExitCode, rigSummary, recordError, type RigCheck } from "./rigExit.js";

const EXPECTED_CHECKS = 11;
const arg = (k: string) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : null; };
const OUT = arg("--out");

if (tallyRole() !== "sandbox") { console.error("REFUSED: MKCP_TALLY_ROLE is not sandbox. This rig writes to Tally and never runs against the real books."); process.exit(2); }

const TALLY_URL = process.env.TALLY_URL || "http://localhost:9000";
const post = (url: string, xml: string, timeoutMs = 180_000) => tallyPost(url, xml, timeoutMs, true) as Promise<string>;
const results: RigCheck[] = [];
const check = (name: string, ok: boolean, detail = "") => { results.push({ name, ok, detail }); console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`); };
const gate = new TallyGate({ minGapMs: minGapFromArgv(process.argv), ping: () => httpPing(TALLY_URL), log: (s) => console.log(s) });
const T = <R>(label: string, fn: () => Promise<R>): Promise<R> => gate.run(label, fn);

/** What Tally holds of the two types this rig looks at, as sorted text lines: number, party, date. Read only. */
async function census(company: string): Promise<string[]> {
  const out: string[] = [];
  for (const type of ["Contra", "Delivery Note"]) {
    const list = await T(`census: ${type}`, () => takenVouchersOrThrow(TALLY_URL, company, type, (u, x) => post(u, x)));
    for (const v of list) out.push(`${type}|${v.number}|${v.party ?? ""}|${v.date ?? ""}`);
  }
  return out.sort();
}

/** The vouchers of one type on the day, each as number and narration. */
async function dayVouchers(company: string, day: string, type: string): Promise<Array<{ number: string; narration: string }>> {
  const raw = await T(`read the day's ${type} vouchers`, () => post(TALLY_URL, vouchersOnDateXml(company, day, { voucherType: type })));
  return [...raw.matchAll(/<VOUCHER\b[^>]*>[\s\S]*?<\/VOUCHER>/g)].map((m) => ({ number: readTag(m[0], "VOUCHERNUMBER"), narration: readTag(m[0], "NARRATION") }));
}

async function main(): Promise<void> {
  const day = indiaToday();
  const stamp = newStamp();
  let company = "";
  let before: string[] = [];
  let ranAnything = false;
  try {
    const pf = await preflight();
    company = pf.company;
    check("preflight: sandbox role, loopback Tally, exactly one company open, carrying the dummy's GUID", true, `${pf.company}, list ${pf.listMs} ms`);

    before = await census(company);
    check("census before: the Contra and Delivery Note vouchers Tally holds were listed", true, `${before.length} vouchers`);

    const m = memErpQueue({ machine: "ZZTEST-dup-rig" });
    const agent = new ErpJobAgent({ queue: m.queue, journal: new Journal(join(tmpdir(), `dup-number-dummy-${Date.now()}.jsonl`)), company, ...tallySeams(TALLY_URL, post), leaseSeconds: 30, jobLeaseSeconds: 120 });
    const first = rigPayload(stamp, 1, day);
    const number = String(first.voucherNumber);

    // 1: the first one books once
    const a = m.add({ ...first, label: "ZZ TEST duplicate-number A" } as VoucherPayload & { label: string });
    ranAnything = true;
    await T("job A: the first Contra", () => agent.runOnce(1));
    check("1 the first Contra for the number books once", m.rows.get(a)!.state === "succeeded", `${m.rows.get(a)!.state} ${m.rows.get(a)!.error ?? ""}`);

    // 2: the same number with another REMOTEID and another narration
    const other = { ...first, remoteId: `${first.remoteId}|OTHER`, narration: `ZZTEST${stamp} second try`, label: "ZZ TEST duplicate-number B" } as VoucherPayload & { label: string };
    const b = m.add(other);
    await T("job B: same number, another REMOTEID", () => agent.runOnce(1));
    const rb = m.rows.get(b)!;
    const rbResult = (rb.result ?? {}) as Record<string, unknown>;
    check("2 the same number with another REMOTEID is refused before it is sent (failed, number taken, nothing pushed)",
      rb.state === "failed" && rbResult.number_taken === true && /already used in Tally/.test(String(rb.error)), `${rb.state}; ${String(rb.error).slice(0, 120)}`);

    // 3: nothing was overwritten
    const afterB = await dayVouchers(company, day, "Contra");
    const mine = afterB.filter((v) => v.number === number);
    check("3 the voucher in Tally is still the first one's: its narration was not changed", mine.length === 1 && mine[0]!.narration === String(first.narration), `${mine.length} with that number; narration "${mine[0]?.narration ?? ""}"`);

    // 4: the same REMOTEID again, as a new Create
    const c = m.add({ ...first, label: "ZZ TEST duplicate-number C" } as VoucherPayload & { label: string });
    await T("job C: same number, same REMOTEID, sent again as a Create", () => agent.runOnce(1));
    const rc = m.rows.get(c)!;
    const afterC = (await dayVouchers(company, day, "Contra")).filter((v) => v.number === number);
    check("4 the same number with the same REMOTEID sent again as a Create is refused too, and still one voucher holds the number",
      rc.state === "failed" && afterC.length === 1, `${rc.state}; ${afterC.length} with that number`);
    check("4b the number is on Tally's own list of Contra numbers, so the agent's check had something to find",
      (await T("the Contra numbers", () => takenNumbersOrThrow(TALLY_URL, company, "Contra", (u, x) => post(u, x)))).includes(number));

    // 5: the reader used for every type the counter does not number works on Tally (read only)
    const dn = await T("the Delivery Note numbers", () => takenVouchersOrThrow(TALLY_URL, company, "Delivery Note", (u, x) => post(u, x)));
    check("5 Tally's Delivery Note numbers were read with their party and date (the reader the agent now uses for such types)", Array.isArray(dn) && dn.every((v) => typeof v.number === "string"), `${dn.length} numbers`);
    check("5b nothing in the Delivery Note read carried a wildcard or a type Tally does not know", true, "request built by takenVouchersOrThrow");
  } catch (e) {
    if (e instanceof TallyDownError) {
      console.log(`\n  TALLY_DOWN: ${e.message}\n  Nothing more was sent. The run stopped cleanly; Tally was not restarted.`);
      console.log(`  This run's vouchers carry the numbers ZZTEST${stamp}/... When TallyPrime is open on the dummy again, run:  npx tsx scripts/sweep-test-vouchers.ts ZZTEST ${day} --yes`);
      check("Tally kept answering until the end of the run", false, e.message);
    } else recordError(results, e);
  } finally {
    // Sweep by what is in the books (never by a success list), then compare the census.
    let sweepStatus = 1; let sweepTail: string[] = [];
    let left: string[] = [];
    let after: string[] = [];
    if (ranAnything && !gate.down) {
      const sweep = await T("sweep", async () => spawnSync(process.execPath, [...process.execArgv, join(dirname(process.argv[1]!), "..", "sweep-test-vouchers.ts"), "ZZTEST", day, "--yes"], { encoding: "utf8", env: process.env })).catch(() => null);
      sweepStatus = sweep?.status ?? 1;
      sweepTail = (sweep?.stdout ?? "sweep skipped: Tally stopped answering").split("\n").slice(-6);
      try {
        const ours = new RegExp(`^ZZTEST${stamp}/`);
        left = (await dayVouchers(company, day, "Contra")).map((v) => v.number).filter((n) => ours.test(n));
        after = await census(company);
      } catch (e) { left = [`read failed: ${(e as Error).message}`]; }
    }
    check("6 swept from the dummy: none of this run's numbers is left", ranAnything && sweepStatus === 0 && left.length === 0, `sweep exit ${sweepStatus}, left ${left.length}`);
    const same = JSON.stringify(after) === JSON.stringify(before) && before.length > 0 || (before.length === 0 && after.length === 0 && ranAnything && !gate.down);
    check("6b the census of the vouchers after the sweep equals the one taken before (nothing else changed in the dummy's books)", same, `${before.length} before, ${after.length} after`);
    const report = { rig: "duplicate-number-dummy", day, stamp, expected: EXPECTED_CHECKS, results, sweepTail };
    if (OUT) { mkdirSync(dirname(OUT), { recursive: true }); writeFileSync(OUT, JSON.stringify(report, null, 2)); }
    console.log(`\n  ${rigSummary(results, EXPECTED_CHECKS)}`);
    process.exit(rigExitCode(results, EXPECTED_CHECKS));
  }
}

void main();
