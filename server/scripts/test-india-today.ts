/**
 * "Today" is India's date (audit, 22-Dec-2026, item 3). Before 5:30 am in India the UTC date is still yesterday. OFFLINE: no Tally, no Supabase.
 *
 *   npx tsx scripts/test-india-today.ts
 *
 * The clock is fixed at 02:00 India time, on 1 April (so the financial year turns too) and on an ordinary day, with the machine on India time.
 */
export {};

process.env.TZ = "Asia/Kolkata";
for (const k of Object.keys(process.env)) if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_/.test(k)) delete process.env[k];
process.env.MKCP_OFFLINE = "true";
process.env.MKCP_TALLY_ROLE = "sandbox";

const RealDate = Date;
let at = 0;
class FixedDate extends RealDate {
  constructor(...a: any[]) { if (a.length === 0) super(at); else super(...(a as [any])); }
  static now(): number { return at; }
}
const clock = (india: string) => { at = RealDate.parse(`${india}+05:30`); (globalThis as any).Date = FixedDate; };

let pass = 0, fail = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${detail ? `  -  ${detail}` : ""}`); }
};

async function main(): Promise<void> {
  const [bulk, reports, status, prices, masters] = await Promise.all([
    import("../src/services/bulkEntry.js"), import("../src/services/reportRunner.js"), import("../src/services/statusRoutine.js"),
    import("../src/services/priceChangeLog.js"), import("../src/services/tallyMasters.js"),
  ]);

  clock("2026-12-25T02:00:00");
  ok("the clock is 02:00 India time, still the 24th in UTC", new Date().toISOString() === "2026-12-24T20:30:00.000Z" && new Date().getHours() === 2, new Date().toISOString());
  const built = bulk.buildBulkVoucher("receipt", { party: "ZZ TEST PARTY", amount: 10, bankLedger: "Cash" } as any, [], 1);
  ok("a bulk receipt with no date is dated today", built.payload.date === "2026-12-25", String(built.payload.date));
  const period = (reports as any).defaultPeriod?.();
  ok("a report's period runs to today", period?.to === "2026-12-25" && period?.from === "2026-04-01", JSON.stringify(period));
  const iso = (status as any).iso;
  ok("the status check's dates are India's", iso?.(new Date()) === "2026-12-25", String(iso?.(new Date())));
  const rates = prices.effectiveRates([{ itemName: "ZZ ITEM", priceLevel: "DEALER", date: "2026-12-25", rate: 5 } as any]);
  ok("a price dated today is in force", rates.size === 1, String(rates.size));

  clock("2027-04-01T02:00:00");
  const april = (reports as any).defaultPeriod?.();
  ok("at 02:00 on 1 April the new year starts, and ends no earlier than it starts", april?.from === "2027-04-01" && april?.to === "2027-04-01", JSON.stringify(april));

  clock("2026-12-25T02:00:00");
  const block = `<GSTDETAILS.LIST><APPLICABLEFROM>20261225</APPLICABLEFROM><STATEWISEDETAILS.LIST><RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE> 18</GSTRATE></RATEDETAILS.LIST></STATEWISEDETAILS.LIST></GSTDETAILS.LIST>`;
  const gst = (masters as any).gstRates?.(block);
  ok("a GST rate that starts today is today's rate", gst?.igstRate === 18, JSON.stringify(gst && { igst: gst.igstRate, revisions: gst.gstRevisions }));

  console.log(`\n  ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
void main();
