/**
 * One look at Tally fewer per ERP push (25-Dec-2026): safePush's read-back also names AlterID, so the agent does not ask for it again. OFFLINE: no
 * real Tally, no Supabase. The only socket is a throw-away server on loopback that stands in for Tally's port, so the REAL safePush, tallyPost and
 * withTally run and every request is counted.
 *
 *   npx tsx server/scripts/test-readback-alterid.ts
 *
 * What it proves:
 *   1  the read-back request names AlterID, and still names everything it named before
 *   2  the AlterID is taken only from the voucher with the MASTERID Tally's own reply gave: another voucher's, a missing, a zero or a malformed one is null
 *   3  through the real safePush: a good push carries it, with the same two requests as before; a Tally that does not return it still gives a good push
 *   4  the agent: with an AlterID in the push's answer it does not ask again; without one it asks once, as before; what is saved is the same
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { guardScriptWrites } from "../src/services/scriptWriteGuard.js";

for (const k of Object.keys(process.env)) {
  if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_(TALLY_ROLE|PRACTICE_|PRIMARY_MODE|ERP_)/.test(k)) delete process.env[k];
}
for (const k of ["CHANGE_WATCHER", "DELETION_CHECK", "PUSH_HOLD", "PUSH_MIRROR_NOW"]) process.env[k] = "off";
process.env.MKCP_OFFLINE = "true";
process.env.MKCP_PRACTICE_COMPANY = "ZZ TEST CO";
process.env.MKCP_PRACTICE_COMPANY_GUID = "ZZ-TEST-PRACTICE-GUID";
process.env.MKCP_TALLY_ROLE = "sandbox";
guardScriptWrites("test-readback-alterid");   // writes only on a sandbox role against a loopback port (the stand-in), never a real Tally

let pass = 0, fail = 0;
const realLog = console.log.bind(console), realWarn = console.warn.bind(console), realErr = console.error.bind(console);
const say = (s: string) => process.stdout.write(s + "\n");
const ok = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; say(`  ok    ${label}`); } else { fail++; say(`  FAIL  ${label}${detail ? `  -  ${detail}` : ""}`); }
};
const quiet = () => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; };
const loud = () => { console.log = realLog; console.warn = realWarn; console.error = realErr; };
/** SimTally reads the day from the END of the formula; the type filter sits after it. Cut the filter off for the stand-in only. */
const forSim = (body: string): string => body.replace(/=\s*(\d{8})\)[\s\S]*?<\/SYSTEM>/, "= $1</SYSTEM>");
const count = (ids: string[], id: string) => ids.filter((x) => x === id).length;

async function main(): Promise<void> {
  const [safe, sim, fx, masters, gate, tallyMod, tallyLog, ag, jr, mem, st2] = await Promise.all([
    import("../src/services/safePush.js"), import("./guardrails/simulate.js"), import("./guardrails/fixtures.js"), import("../src/services/tallyMasters.js"),
    import("../src/services/tallyGate.js"), import("../src/tally.js"), import("../src/services/tallyLog.js"), import("../src/services/erpJobAgent.js"),
    import("../src/services/erpJobAgent.js"), import("./rigs/lib/memErpQueue.js"), import("./rigs/lib/simTally.js"),
  ]);
  const tmp = mkdtempSync(join(tmpdir(), "mkcp-test-readback-alterid-"));
  tallyLog.configureTallyLog(join(tmp, "log.jsonl"));
  const CO = "ZZ TEST CO";

  say("\n  1  THE REQUEST");
  const xml = safe.vouchersOnDateXml(CO, "2026-12-01", { voucherType: "Sales" });
  const named = [...xml.matchAll(/<NATIVEMETHOD>([^<]+)<\/NATIVEMETHOD>/g)].map((m) => m[1]);
  ok("the read-back names AlterID, once", count(named, "AlterID") === 1);
  ok("and every field it named before", ["Date", "VoucherNumber", "VoucherTypeName", "Narration", "PartyLedgerName", "IsCancelled", "AllLedgerEntries", "LedgerEntries", "AllInventoryEntries",
    "Address", "BasicBuyerAddress", "PartyMailingName", "ConsigneeMailingName", "BasicBuyerName", "PartyGSTIN", "ConsigneeGSTIN", "StateName", "ConsigneeStateName", "PlaceOfSupply",
    "PartyPincode", "ConsigneePinCode", "CountryOfResidence", "ConsigneeCountryName", "GSTRegistrationType"].every((f) => named.includes(f)), named.join());

  say("\n  2  WHOSE ALTERID");
  const v = (mid: string, aid: string) => `<VOUCHER REMOTEID="Z"><MASTERID>${mid}</MASTERID>${aid}</VOUCHER>`;
  ok("the voucher Tally said it made: its AlterID", safe.alterIdOf(v(" 91", "<ALTERID> 4501</ALTERID>"), "91") === 4501);
  ok("another voucher's AlterID is never used", safe.alterIdOf(v("92", "<ALTERID>4501</ALTERID>"), "91") === null);
  ok("no id in Tally's reply: null", safe.alterIdOf(v("91", "<ALTERID>4501</ALTERID>"), null) === null);
  ok("missing, zero, negative or not a number: null, never 0", ["", "<ALTERID>0</ALTERID>", "<ALTERID>-4</ALTERID>", "<ALTERID>x</ALTERID>"].every((a) => safe.alterIdOf(v("91", a), "91") === null));

  say("\n  3  THROUGH safePush");
  const m = { ...fx.fixtureMasters(), company: CO } as ReturnType<typeof fx.fixtureMasters>;
  const books = new sim.SimTally(fx.fixtureOpenBills());
  const requests: string[] = [];
  let answersAlterId = true, wrongMaster = false;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const id = /<ID[^>]*>([^<]+)<\/ID>/i.exec(body)?.[1]?.trim() ?? (/<TALLYREQUEST>\s*Import/i.test(body) ? "Import" : "?");
      requests.push(id);
      if (id === "List of Companies") { res.end(`<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="${CO}"><GUID>ZZ-TEST-PRACTICE-GUID</GUID><NAME>${CO}</NAME></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>`); return; }
      try {
        let out = await books.transport()("", forSim(body));
        if (id === "MkVerify") {
          /* As real Tally: MASTERID comes without being asked, ALTERID only when named (probe-readback-alterid.ts). SimTally's LASTVCHID is the voucher's place in its books. */
          const asked = /<NATIVEMETHOD>AlterID<\/NATIVEMETHOD>/.test(body) && answersAlterId;
          out = out.replace(/<VOUCHER REMOTEID="([^"]*)">/g, (_a, rid: string) => {
            const at = books.vouchers.findIndex((x) => x.remoteId === rid) + 1;
            return `<VOUCHER REMOTEID="${rid}"><MASTERID>${wrongMaster ? at + 500 : at}</MASTERID>${asked ? `<ALTERID> ${7000 + at}</ALTERID>` : ""}`;
          });
        }
        res.end(out);
      } catch (e) { res.statusCode = 500; res.end(`<ENVELOPE><LINEERROR>${(e as Error).message}</LINEERROR></ENVELOPE>`); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let n = 0;
  const push = async () => {
    n++;
    const p = fx.receipt(`ZZTEST-RA/${n}`, fx.PARTY_LOCAL, 700 + n); p.remoteId = `MKCP|ZZRA|Receipt|ZZTEST-RA/${n}`; p.narration = "ZZ TEST read-back";
    masters.primeMastersForTest(m); gate.resetGate(); tallyMod.resetListingCache();
    const before = requests.length;
    quiet();
    try { const r = await safe.safePush(url, CO, p); return { r, asked: requests.slice(before) }; } finally { loud(); }
  };
  const a = await push();
  ok("a good push carries the AlterID of the voucher it made", a.r.ok && a.r.alterId === 7001, `${a.r.ok} ${a.r.alterId} ${a.r.errors.join()}`);
  ok("one push and one read-back reached Tally, no more", count(a.asked, "Import") === 1 && count(a.asked, "MkVerify") === 1 && count(a.asked, "MkStamp") === 0, a.asked.join());
  answersAlterId = false;
  const b = await push();
  ok("a Tally that does not return it: the push is just as good, the AlterID is null", b.r.ok && b.r.stage === "done" && b.r.alterId === null, `${b.r.ok} ${b.r.alterId}`);
  answersAlterId = true; wrongMaster = true;
  const c = await push();
  ok("a read-back under another id: the push is as good as before, the AlterID is null", c.r.ok && c.r.alterId === null, `${c.r.ok} ${c.r.alterId}`);
  server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r()));

  say("\n  4  THE AGENT");
  const run = async (alterId: number | null | undefined, stamp: "answers" | "fails") => {
    const q = mem.memErpQueue(); const tally = new st2.SimTally();
    const id = q.add({ ...st2.rigPayload("RBALT", 1, st2.indiaToday()), label: "ZZ TEST read-back" } as never);
    let asked = 0;
    const agent = new ag.ErpJobAgent({
      queue: q.queue, journal: new jr.Journal(join(tmp, `j${Math.random()}.jsonl`)), company: CO,
      push: async (co, p) => ({ ...(await tally.push("sim", co, p)), ...(alterId === undefined ? {} : { alterId }) }),
      find: async () => [], leaseSeconds: 90, jobLeaseSeconds: 120, wait: async () => {},
      stamp: async () => { asked++; if (stamp === "fails") throw new Error("simulated: no answer"); return 8123; },
    });
    quiet(); try { await agent.runOnce(5); } finally { loud(); }
    const row = q.rows.get(id)!;
    return { asked, state: row.state, result: (row.result ?? {}) as Record<string, unknown> };
  };
  const has = await run(8123, "answers"), none = await run(null, "answers"), old = await run(undefined, "answers"), failed = await run(null, "fails");
  ok("the push's answer has it: Tally is not asked again, and it is saved", has.state === "succeeded" && has.asked === 0 && has.result.alter_id === 8123, JSON.stringify(has));
  ok("the push's answer has none: asked once, as before", none.state === "succeeded" && none.asked === 1 && none.result.alter_id === 8123, JSON.stringify(none));
  ok("an answer from before this change: asked once, as before", old.state === "succeeded" && old.asked === 1 && old.result.alter_id === 8123, JSON.stringify(old));
  ok("what is saved is the same either way", JSON.stringify(has.result) === JSON.stringify(none.result), `${JSON.stringify(has.result)} vs ${JSON.stringify(none.result)}`);
  ok("a failed second look never fails the job", failed.state === "succeeded" && failed.result.alter_id === undefined && /no answer/.test(String(failed.result.alter_id_unread)), JSON.stringify(failed));

  rmSync(tmp, { recursive: true, force: true });
  say(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { loud(); realErr(e); process.exit(1); });
