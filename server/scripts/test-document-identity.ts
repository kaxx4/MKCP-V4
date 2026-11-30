/**
 * P1.3 (v3 task 1.2), offline: "a number Tally already holds is never pushed again as a new voucher". Nothing here reaches Tally or Supabase: the pure
 * rule (`documentIdentity.ts`), then the agent against an in-memory queue and the simulated Tally with a `taken` list, as `test-queue-lease.ts` does.
 * The same rule on the real dummy Tally is `scripts/rigs/duplicate-number-dummy.ts`.
 *
 * Who numbers a type decides what "taken" means (review M3): the types WE number (Delivery Note, Sales Order, Sales Order Note, Purchase Order) are
 * taken by number alone, for any party; a type a supplier or the counterparty numbers (Credit Note, Receipt Note, Rejections, Job Work) is taken only by
 * the same party. Tally's numbers of a type are read FRESH for every job that needs them (second review, item 4: a list kept between jobs would be stale the
 * moment another machine or a person typed a voucher, so no list is kept); a read that fails stops the push.
 *
 *   npx tsx server/scripts/test-document-identity.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentNumberHeld, numberHeldWords, numberedByUs } from "../src/services/documentIdentity.js";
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

    ok("the types we number are Delivery Note, Sales Order, Sales Order Note and Purchase Order, in any case",
      ["Delivery Note", "sales order", " Sales Order Note ", "PURCHASE ORDER"].every(numberedByUs));
    ok("a type the supplier or counterparty numbers is not ours (Credit Note, Receipt Note, Rejections, Job Work)",
      ["Credit Note", "Receipt Note", "Rejections In", "Rejections Out", "Job Work In Order", "Material In", "Stock Journal"].every((t) => !numberedByUs(t)));

    const cn = (number: string, party: string | null) => ({ voucherType: "Credit Note", voucherNumber: number, date: "2026-11-17", partyLedgerName: party });
    const cnHeld = [{ number: "CN-9", party: "ZZ TEST PARTY A", date: "2026-11-10" }];
    ok("a supplier-numbered type is taken by the same party", documentNumberHeld(cn("CN-9", "ZZ TEST PARTY A"), cnHeld, { sameParty: true }) === "CN-9");
    ok("the party is compared collapsed and in upper case", documentNumberHeld(cn("cn-9", " zz test   party a "), cnHeld, { sameParty: true }) === "CN-9");
    ok("a supplier-numbered type is free for another party", documentNumberHeld(cn("CN-9", "ZZ TEST PARTY B"), cnHeld, { sameParty: true }) === null);
    ok("a held row with no party, or a payload with no party, cannot be told apart and counts as taken",
      documentNumberHeld(cn("CN-9", "ZZ TEST PARTY B"), [{ number: "CN-9" }], { sameParty: true }) === "CN-9" && documentNumberHeld(cn("CN-9", null), cnHeld, { sameParty: true }) === "CN-9");
    const sw = numberHeldWords({ voucherType: "Credit Note", voucherNumber: "CN-9", partyLedgerName: "ZZ TEST PARTY A" }, "CN-9", true);
    ok("the words for a supplier-numbered type name the party", /^Not sent: Credit Note CN-9 from ZZ TEST PARTY A is already in Tally this year \(as CN-9\)/.test(sw) && !/—/.test(sw));
  }

  console.log("\n  The agent, with a simulated Tally\n");
  {
    const m = memErpQueue(); const sim = new SimTally();
    const base = (n: number, type: string, number: string, party: string) => ({ ...rigPayload("DOCID", n, day), voucherType: type, voucherNumber: number, partyLedgerName: party,
      remoteId: `MKCP|${type}|${number}|2026-27`, label: "ZZ TEST docid" }) as VoucherPayload & { label: string };
    const rid = (n: number, type: string, number: string) => String(base(n, type, number, "x").remoteId);
    const heldDn = m.add(base(1, "Delivery Note", "ZZTESTDN1/1", "ZZ TEST PARTY B"));      // ours, number held for another party
    const freeDn = m.add(base(2, "Delivery Note", "ZZTESTDN2/1", "ZZ TEST PARTY B"));      // free
    const heldSo = m.add(base(3, "Sales Order", "ZZTESTSO3/1", "ZZ TEST PARTY B"));        // ours, held for another party
    const heldPo = m.add(base(4, "Purchase Order", "ZZTESTPO4/1", "ZZ TEST PARTY B"));     // ours, held for another party
    const cnSame = m.add(base(5, "Credit Note", "ZZTESTCN5/1", "ZZ TEST PARTY A"));        // supplier-numbered, held for the SAME party
    const cnOther = m.add(base(6, "Credit Note", "ZZTESTCN6/1", "ZZ TEST PARTY B"));       // supplier-numbered, held for ANOTHER party: free
    const rnOther = m.add(base(7, "Receipt Note", "ZZTESTRN7/1", "ZZ TEST PARTY B"));      // supplier-numbered, held for ANOTHER party: free
    const oldYearDn = m.add(base(8, "Delivery Note", "ZZTESTDN8/1", "ZZ TEST PARTY B"));   // held, but last year
    const unreadRj = m.add(base(9, "Rejections In", "ZZTESTRJ9/1", "ZZ TEST PARTY B"));    // Tally cannot be read
    const alterDn = m.add({ ...base(10, "Delivery Note", "ZZTESTDN10/1", "ZZ TEST PARTY A"), action: "Alter" } as VoucherPayload & { label: string });
    const sameA = m.add(base(11, "Delivery Note", "ZZTESTDN11/1", "ZZ TEST PARTY A"));     // free in Tally; the next job takes the same number
    const sameB = m.add({ ...base(12, "Delivery Note", "ZZTESTDN11/1", "ZZ TEST PARTY B"), remoteId: "MKCP|Delivery Note|ZZTESTDN11/1|2026-27|B" } as VoucherPayload & { label: string });     // refused because the job before it landed (Tally is read again for each job)
    const tally: Record<string, Array<{ number: string; party: string; date: string }>> = {
      "Delivery Note": [
        { number: "ZZTESTDN1/1", party: "ZZ TEST PARTY A", date: day },
        { number: "ZZTESTDN8/1", party: "ZZ TEST PARTY A", date: "2025-02-01" },
        { number: "ZZTESTDN10/1", party: "ZZ TEST PARTY A", date: day },
      ],
      "Sales Order": [{ number: "ZZTESTSO3/1", party: "ZZ TEST PARTY A", date: day }],
      "Purchase Order": [{ number: "ZZTESTPO4/1", party: "ZZ TEST PARTY A", date: day }],
      "Credit Note": [{ number: "ZZTESTCN5/1", party: "ZZ TEST PARTY A", date: day }, { number: "ZZTESTCN6/1", party: "ZZ TEST PARTY A", date: day }],
      "Receipt Note": [{ number: "ZZTESTRN7/1", party: "ZZ TEST PARTY A", date: day }],
    };
    const asked: string[] = [];
    const a = new ErpJobAgent({
      queue: m.queue, journal: new Journal(join(dir, `j${++jn}.jsonl`)), company: COMPANY,
      /* a voucher that lands is in Tally for the next read, as it is in the real one */
      push: async (c, p) => {
        const r = await sim.push("sim", c, p);
        if (r.ok) (tally[p.voucherType] ??= []).push({ number: String(p.voucherNumber), party: String(p.partyLedgerName), date: day });
        return r;
      },
      find: async (_c, p) => Array.from({ length: sim.books.get(String(p.remoteId)) ?? 0 }, (_, i) => ({ masterId: `M${i}` })),
      leaseSeconds: 90, jobLeaseSeconds: 120, wait: noWait,
      taken: async (_c, t) => { asked.push(t); if (t === "Rejections In") throw new Error("simulated: Tally did not answer"); return (tally[t] ?? []).map((x) => ({ ...x })); },
    });
    await a.runOnce(30);
    const st = (id: string) => m.rows.get(id)!;
    ok("a Delivery Note on a number Tally holds for another party is refused before sent, nothing booked",
      st(heldDn).state === "failed" && /already used in Tally/.test(String(st(heldDn).error)) && !sim.books.has(rid(1, "Delivery Note", "ZZTESTDN1/1")), String(st(heldDn).error));
    ok("the refusal says number_taken, so a resend takes a fresh number", (st(heldDn).result as Record<string, unknown> | null)?.number_taken === true && (st(heldDn).result as Record<string, unknown>)?.number === "ZZTESTDN1/1");
    ok("a Delivery Note with a free number is pushed once", st(freeDn).state === "succeeded" && sim.books.get(rid(2, "Delivery Note", "ZZTESTDN2/1")) === 1, `${st(freeDn).state} ${st(freeDn).error ?? ""}`);
    ok("a Sales Order on a number held for another party is refused (a type we number)", st(heldSo).state === "failed" && /Sales Order number ZZTESTSO3\/1 is already used/.test(String(st(heldSo).error)), String(st(heldSo).error));
    ok("a Purchase Order on a number held for another party is refused (a type we number)", st(heldPo).state === "failed" && /Purchase Order number ZZTESTPO4\/1 is already used/.test(String(st(heldPo).error)), String(st(heldPo).error));
    ok("a Credit Note on a number held for the SAME party is refused", st(cnSame).state === "failed" && /Credit Note ZZTESTCN5\/1 from ZZ TEST PARTY A is already in Tally this year/.test(String(st(cnSame).error)), String(st(cnSame).error));
    ok("a Credit Note on a number another party's supplier used is NOT refused (supplier-numbered)", st(cnOther).state === "succeeded", `${st(cnOther).state} ${st(cnOther).error ?? ""}`);
    ok("a Receipt Note on a number another party's supplier used is NOT refused", st(rnOther).state === "succeeded", `${st(rnOther).state} ${st(rnOther).error ?? ""}`);
    ok("last year's number is not in the way this year", st(oldYearDn).state === "succeeded", `${st(oldYearDn).state} ${st(oldYearDn).error ?? ""}`);
    ok("a failed read of Tally's numbers stops the push (could not look is never free)", st(unreadRj).state === "failed" && /could not be read/.test(String(st(unreadRj).error)) && (st(unreadRj).result as Record<string, unknown> | null)?.number_unread === true, String(st(unreadRj).error));
    ok("an Alter is not number-checked (it addresses its own voucher)", !/already used|numbers could not be read/.test(String(st(alterDn).error ?? "")), `${st(alterDn).state} ${st(alterDn).error ?? ""}`);
    ok("Tally's numbers are read for EVERY job that needs them: no list is kept between jobs", asked.filter((x) => x === "Delivery Note").length === 5 && asked.filter((x) => x === "Credit Note").length === 2 && asked.filter((x) => x === "Sales Order").length === 1, asked.join(","));
    ok("a number that landed just before is seen by the next job, because Tally is read again for it",
      st(sameA).state === "succeeded" && st(sameB).state === "failed" && /already used in Tally/.test(String(st(sameB).error)), `${st(sameA).state} / ${st(sameB).state} ${st(sameB).error ?? ""}`);
    ok("nothing is booked twice", sim.doubled().length === 0);

    /* a later run reads Tally again too */
    tally["Delivery Note"]!.push({ number: "ZZTESTDN13/1", party: "ZZ TEST PARTY A", date: day });
    const later = m.add(base(13, "Delivery Note", "ZZTESTDN13/1", "ZZ TEST PARTY B"));
    const before = asked.filter((x) => x === "Delivery Note").length;
    await a.runOnce(30);
    ok("the next run reads Tally again, so a number taken in the meantime is seen", asked.filter((x) => x === "Delivery Note").length === before + 1 && st(later).state === "failed" && /already used/.test(String(st(later).error)), `${st(later).state} ${st(later).error ?? ""}`);
  }

  console.log("\n  Even straight after a push that may have landed, each job reads Tally for itself\n");
  {
    const m = memErpQueue(); const sim = new SimTally();
    const asked: string[] = [];
    const a = new ErpJobAgent({
      queue: m.queue, journal: new Journal(join(dir, `j${++jn}.jsonl`)), company: COMPANY,
      push: async (c, p) => String(p.voucherNumber) === "ZZTESTDN20/1" ? ({ ok: false, stage: "verify", errors: ["simulated: stored but not proven"], warnings: [], differences: [], voucherId: null } as never) : sim.push("sim", c, p),
      find: async () => [],
      leaseSeconds: 90, jobLeaseSeconds: 120, wait: noWait,
      taken: async (_c, t) => { asked.push(t); return []; },
    });
    const mk = (n: number, number: string) => m.add({ ...rigPayload("DOCID", n, day), voucherType: "Delivery Note", voucherNumber: number, partyLedgerName: "ZZ TEST PARTY A", remoteId: `MKCP|Delivery Note|${number}|2026-27`, label: "ZZ TEST docid" } as VoucherPayload & { label: string });
    mk(20, "ZZTESTDN20/1"); mk(21, "ZZTESTDN21/1");
    await a.runOnce(10);
    ok("after a push that may have landed (not proven), the next job reads Tally for itself", asked.filter((x) => x === "Delivery Note").length === 2, asked.join(","));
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
    await seams.taken(COMPANY, "Credit Note");
    ok("a type with no counter series is read with its party and date (the vouchers reader)", /PartyLedgerName/.test(sent[0] ?? "") && /<NATIVEMETHOD>Date<\/NATIVEMETHOD>/.test(sent[0] ?? ""));
    ok("Purchase keeps its party and date reader", /PartyLedgerName/.test(sent[1] ?? ""));
    ok("a counter type still reads numbers only", !/PartyLedgerName/.test(sent[2] ?? ""));
    ok("a supplier-numbered type is read with its party and date too", /PartyLedgerName/.test(sent[3] ?? ""));
    ok("no request carries a wildcard in a fetch list", sent.every((x) => !/\.\*/.test(x)));
  }

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})();
