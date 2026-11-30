/**
 * P1.3 (v3 task 1.2), offline: "a number Tally already holds is never pushed again as a new voucher, whatever the type".
 * Nothing here reaches Tally or Supabase: the pure rule (`documentIdentity.ts`), then the agent against an in-memory queue and the simulated Tally with a
 * `taken` list, as `test-queue-lease.ts` does. The same rule on the real dummy Tally is `scripts/rigs/duplicate-number-dummy.ts`.
 *
 *   npx tsx server/scripts/test-document-identity.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentNumberHeld, numberHeldWords } from "../src/services/documentIdentity.js";
import { ErpJobAgent, Journal, tallySeams } from "../src/services/erpJobAgent.js";
import type { VoucherPayload } from "../src/types.js";
import { memErpQueue } from "./rigs/lib/memErpQueue.js";
import { SimTally, rigPayload, sandboxForRig, indiaToday } from "./rigs/lib/simTally.js";

sandboxForRig();
const COMPANY = process.env.MKCP_PRACTICE_COMPANY!;
let pass = 0, fail = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; console.log(`  ok   ${label}`); } else { fail++; console.log(`  FAIL ${label}${detail ? `: ${detail}` : ""}`); }
};
const dir = mkdtempSync(join(tmpdir(), "erp-docid-"));
let jn = 0;
const day = indiaToday();
const noWait = async () => {};

(async () => {
  console.log("\n  The pure rule\n");
  {
    const dn = (number: string, date = "2026-11-17") => ({ voucherType: "Delivery Note", voucherNumber: number, date });
    const held = [{ number: "526/QUOTE-26-27", party: "ZZ TEST PARTY A", date: "2026-11-10" }, { number: "77/QUOTE-25-26", party: "ZZ TEST PARTY A", date: "2026-02-10" }];
    ok("the same number held for ANOTHER party is taken (the 526/QUOTE-26-27 incident)", documentNumberHeld(dn("526/QUOTE-26-27"), held) === "526/QUOTE-26-27");
    ok("the same number in letter case or with spaces round it is the same number", documentNumberHeld(dn("  526/quote-26-27 "), held) === "526/QUOTE-26-27");
    ok("a free number is free", documentNumberHeld(dn("527/QUOTE-26-27"), held) === null);
    ok("last year's number is free this year", documentNumberHeld(dn("77/QUOTE-25-26", "2026-11-17"), held) === null);
    ok("the same number in the same (old) year is taken", documentNumberHeld(dn("77/QUOTE-25-26", "2026-03-01"), held) === "77/QUOTE-25-26");
    ok("a held row with no date counts as the same year", documentNumberHeld(dn("9"), [{ number: "9" }]) === "9");
    ok("a plain string in the list counts too", documentNumberHeld(dn("9"), ["9"]) === "9");
    ok("a payload with no number is not judged", documentNumberHeld({ voucherType: "Delivery Note", voucherNumber: "  ", date: "2026-11-17" }, held) === null);
    const words = numberHeldWords({ voucherType: "Delivery Note", voucherNumber: "526/QUOTE-26-27" }, "526/QUOTE-26-27");
    ok("the words say nothing was sent and name the number", /^Not sent: Delivery Note number 526\/QUOTE-26-27 is already used in Tally \(as 526\/QUOTE-26-27\)/.test(words) && /Nothing is in the books/.test(words));
    ok("the words carry no em dash", !/—/.test(words));
  }

  console.log("\n  The agent, with a simulated Tally\n");
  {
    const m = memErpQueue(); const sim = new SimTally();
    const base = (n: number, type: string, number: string, party: string) => ({ ...rigPayload("DOCID", n, day), voucherType: type, voucherNumber: number, partyLedgerName: party,
      remoteId: `MKCP|${type}|${number}|2026-27`, label: "ZZ TEST docid" }) as VoucherPayload & { label: string };
    const rid = (n: number, type: string, number: string) => String(base(n, type, number, "x").remoteId);
    const heldDn = m.add(base(1, "Delivery Note", "ZZTESTDN1/1", "ZZ TEST PARTY B"));      // number held for another party
    const freeDn = m.add(base(2, "Delivery Note", "ZZTESTDN2/1", "ZZ TEST PARTY B"));      // free
    const heldCn = m.add(base(3, "Credit Note", "ZZTESTCN3/1", "ZZ TEST PARTY B"));        // held, in the same year
    const oldYearDn = m.add(base(4, "Delivery Note", "ZZTESTDN4/1", "ZZ TEST PARTY B"));    // held, but last year
    const unreadDn = m.add(base(5, "Delivery Note", "ZZTESTDN5/1", "ZZ TEST PARTY B"));     // Tally cannot be read
    const alterDn = m.add({ ...base(6, "Delivery Note", "ZZTESTDN6/1", "ZZ TEST PARTY A"), action: "Alter" } as VoucherPayload & { label: string });
    const tally: Record<string, Array<{ number: string; party: string; date: string }>> = {
      "Delivery Note": [
        { number: "ZZTESTDN1/1", party: "ZZ TEST PARTY A", date: day },
        { number: "ZZTESTDN4/1", party: "ZZ TEST PARTY A", date: "2025-02-01" },
        { number: "ZZTESTDN6/1", party: "ZZ TEST PARTY A", date: day },
      ],
      "Credit Note": [{ number: "ZZTESTCN3/1", party: "ZZ TEST PARTY A", date: day }],
    };
    const asked: string[] = [];
    const a = new ErpJobAgent({
      queue: m.queue, journal: new Journal(join(dir, `j${++jn}.jsonl`)), company: COMPANY,
      push: (c, p) => sim.push("sim", c, p),
      find: async (_c, p) => Array.from({ length: sim.books.get(String(p.remoteId)) ?? 0 }, (_, i) => ({ masterId: `M${i}` })),
      leaseSeconds: 90, jobLeaseSeconds: 120, wait: noWait,
      taken: async (_c, t) => { asked.push(t); if (t === "Delivery Note" && asked.filter((x) => x === t).length === 4) throw new Error("simulated: Tally did not answer"); return tally[t] ?? []; },
    });
    await a.runOnce(8);
    const st = (id: string) => m.rows.get(id)!;
    ok("a Delivery Note on a number Tally holds for another party is refused before sent, nothing booked",
      st(heldDn).state === "failed" && /already used in Tally/.test(String(st(heldDn).error)) && !sim.books.has(rid(1, "Delivery Note", "ZZTESTDN1/1")), String(st(heldDn).error));
    ok("the refusal says number_taken, so a resend takes a fresh number", (st(heldDn).result as Record<string, unknown> | null)?.number_taken === true && (st(heldDn).result as Record<string, unknown>)?.number === "ZZTESTDN1/1");
    ok("a Delivery Note with a free number is pushed once", st(freeDn).state === "succeeded" && sim.books.get(rid(2, "Delivery Note", "ZZTESTDN2/1")) === 1, `${st(freeDn).state} ${st(freeDn).error ?? ""}`);
    ok("a Credit Note on a held number is refused too (any type that carries a number)", st(heldCn).state === "failed" && /Credit Note number ZZTESTCN3\/1 is already used/.test(String(st(heldCn).error)), String(st(heldCn).error));
    ok("last year's number is not in the way this year", st(oldYearDn).state === "succeeded", `${st(oldYearDn).state} ${st(oldYearDn).error ?? ""}`);
    ok("a failed read of Tally's numbers stops the push (could not look is never free)", st(unreadDn).state === "failed" && /could not be read/.test(String(st(unreadDn).error)) && (st(unreadDn).result as Record<string, unknown> | null)?.number_unread === true, String(st(unreadDn).error));
    ok("an Alter is not number-checked (it addresses its own voucher)", !/already used|numbers could not be read/.test(String(st(alterDn).error ?? "")), `${st(alterDn).state} ${st(alterDn).error ?? ""}`);
    ok("Tally was asked only for the types of the jobs, never for the Alter's", asked.every((t) => t === "Delivery Note" || t === "Credit Note") && asked.length === 5, asked.join(","));
    ok("nothing is booked twice", sim.doubled().length === 0);
  }

  console.log("\n  The reader chosen for each type\n");
  {
    const sent: string[] = [];
    const post = async (_u: string, xml: string) => {
      sent.push(xml);
      return `<ENVELOPE><DATA><COLLECTION></COLLECTION></DATA></ENVELOPE>`;
    };
    const seams = tallySeams("http://localhost:9000", post);
    await seams.taken(COMPANY, "Delivery Note");
    await seams.taken(COMPANY, "Purchase");
    await seams.taken(COMPANY, "Contra");
    ok("a type with no counter series is read with its party and date (the vouchers reader)", /PartyLedgerName/.test(sent[0] ?? "") && /<NATIVEMETHOD>Date<\/NATIVEMETHOD>/.test(sent[0] ?? ""));
    ok("Purchase keeps its party and date reader", /PartyLedgerName/.test(sent[1] ?? ""));
    ok("a counter type still reads numbers only", !/PartyLedgerName/.test(sent[2] ?? ""));
    ok("no request carries a wildcard in a fetch list", sent.every((x) => !/\.\*/.test(x)));
  }

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})();
