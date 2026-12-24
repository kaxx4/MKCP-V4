/**
 * The office app's "what changed since" read asks Tally's voucher counter first (25-Dec-2026). Offline: both reads are stubs.
 *
 *   npx tsx scripts/test-changed-catchup.ts
 */
import { changedSinceCheaply } from "../src/services/changedCatchUp.js";

let failures = 0;
const ok = (name: string, pass: boolean) => { console.log(`  ${pass ? "ok  " : "FAIL"} ${name}`); if (!pass) failures++; };

async function run(since: number, counter: () => Promise<number | null>) {
  let counterReads = 0, longReads = 0;
  const r = await changedSinceCheaply(since, () => { counterReads++; return counter(); }, async () => { longReads++; return { tallymessage: [{ guid: "g1" }] }; });
  return { counterReads, longReads, n: r.converted.tallymessage.length, asked: r.asked };
}

async function main() {
  const same = await run(900, async () => 900);
  ok("the counter stands where we are: nothing, and the long read is not sent", same.longReads === 0 && same.n === 0 && !same.asked);
  ok("the counter is behind us (a restored backup): nothing, as the filtered read would say", (await run(900, async () => 850)).longReads === 0);
  const moved = await run(900, async () => 901);
  ok("the counter moved by one: the long read is sent and its answer comes back", moved.longReads === 1 && moved.n === 1 && moved.asked);
  ok("a deletion (the counter jumps by 2) sends it too", (await run(900, async () => 902)).longReads === 1);
  ok("a counter that could not be read proves nothing", (await run(900, async () => null)).longReads === 1);
  ok("a counter that reads 0 proves nothing", (await run(900, async () => 0)).longReads === 1);
  ok("a counter read that throws proves nothing", (await run(900, async () => { throw new Error("timeout"); })).longReads === 1);
  const none = await run(0, async () => 5);
  ok("no baseline: the counter is not asked, the reader decides as before", none.counterReads === 0 && none.longReads === 1);

  let threw = "";
  try { await changedSinceCheaply(900, async () => 950, async () => { throw new Error("Could not read the changed vouchers"); }); } catch (e: any) { threw = e.message; }
  ok("a failed long read still fails out loud", /Could not read/.test(threw));

  if (failures) { console.error(`\n  ${failures} check(s) failed\n`); process.exit(1); }
  console.log("\n  all checks passed\n");
}
main().catch((e) => { console.error(e); process.exit(1); });
