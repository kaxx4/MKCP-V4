/**
 * Review fix 6 (1-Dec-2026): the status check reads Tally's change counter (ALTVCHID) from the NAMED company's block. Names come back
 * entity-encoded ("A &amp; B"), may differ in case or by a stray space, and Tally can list several companies in one reply. When it
 * lists several and none is the named one, the answer is "unknown" (null), never another company's counter. Fake XML only.
 *   npx tsx scripts/test-alter-id-read.ts        (from server/)
 */
import { alterIdFromXml } from "../src/services/statusRoutine";

const block = (name: string, id: number | string) =>
  `<COMPANY NAME="${name}" RESERVEDNAME=""><ALTVCHID TYPE="Number">${id}</ALTVCHID></COMPANY>`;
const reply = (...blocks: string[]) => `<ENVELOPE><BODY><DATA><COLLECTION>${blocks.join("")}</COLLECTION></DATA></BODY></ENVELOPE>`;

let failed = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = got === want;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` (got ${String(got)}, wanted ${String(want)})`}`);
  if (!ok) failed++;
};

check("one block, matching name", alterIdFromXml(reply(block("ZZ TEST CO", 120)), "ZZ TEST CO"), 120);
check("no block at all: the bare tag is read as before", alterIdFromXml(`<ENVELOPE><ALTVCHID>77</ALTVCHID></ENVELOPE>`, "ZZ TEST CO"), 77);
check("one block whose name differs: kept as before", alterIdFromXml(reply(block("ZZ OTHER", 55)), "ZZ TEST CO"), 55);
check("several blocks: the named one, not the first", alterIdFromXml(reply(block("ZZ OTHER", 10), block("ZZ TEST CO", 20), block("ZZ THIRD", 30)), "ZZ TEST CO"), 20);
check("a name with an ampersand is decoded before it is compared", alterIdFromXml(reply(block("ZZ OTHER", 10), block("ZZ A &amp; B TRADERS", 42)), "ZZ A & B TRADERS"), 42);
check("an apostrophe and a quote are decoded too", alterIdFromXml(reply(block("ZZ OTHER", 10), block("ZZ O&apos;NEIL &quot;CO&quot;", 43)), `ZZ O'NEIL "CO"`), 43);
check("case and stray spaces do not matter", alterIdFromXml(reply(block("ZZ OTHER", 10), block("zz test co ", 44)), "  ZZ Test Co"), 44);
check("several blocks and none is the named one: unknown, never another company's", alterIdFromXml(reply(block("ZZ OTHER", 10), block("ZZ THIRD", 30)), "ZZ TEST CO"), null);
check("a named block with no counter: unknown", alterIdFromXml(reply(block("ZZ OTHER", 10), `<COMPANY NAME="ZZ TEST CO"></COMPANY>`), "ZZ TEST CO"), null);
check("an empty reply: unknown", alterIdFromXml("", "ZZ TEST CO"), null);

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("all passed");
