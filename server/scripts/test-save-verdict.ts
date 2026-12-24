/**
 * A sync says it worked only when what it read was also saved (audit, 22-Dec-2026, item 1). OFFLINE: no real Tally, no Supabase. The only socket is a
 * throw-away server on loopback that stands in for Tally's port; the database is a recording stand-in.
 *
 *   npx tsx scripts/test-save-verdict.ts
 *
 * What it proves:
 *   1  masters: one table that fails to save, the price list, the GST rates: each makes success false; all saved, or nothing to save, is as before
 *   2  vouchers: a failed upload and lines that did not land make success false; a refused prune is a warning, not a failed save
 *   3  the full sync: success false with saveFailed; nothing read is still "zero data" and not a save failure
 *   4  callers ask Tally no more often: the nightly run does not try a failed save again the same night; the old mirror keeps the master mark and
 *      tries again no sooner than 30 minutes, unless Tally's masters move again
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";

for (const k of Object.keys(process.env)) {
  if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_(TALLY_ROLE|PRACTICE_|PRIMARY_MODE|ERP_)/.test(k)) delete process.env[k];
}
process.env.MKCP_OFFLINE = "true";
process.env.MKCP_TALLY_ROLE = "sandbox";
process.env.MKCP_PRACTICE_COMPANY = "ZZ TEST CO";
process.env.MKCP_PRACTICE_COMPANY_GUID = "ZZ-TEST-PRACTICE-GUID";

let pass = 0, fail = 0;
const realLog = console.log.bind(console), realWarn = console.warn.bind(console), realErr = console.error.bind(console);
const say = (s: string) => process.stdout.write(s + "\n");
const ok = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; say(`  ok    ${label}`); } else { fail++; say(`  FAIL  ${label}${detail ? `  -  ${detail}` : ""}`); }
};
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.log = realLog; console.warn = realWarn; console.error = realErr; }
};
const CO = "ZZ TEST CO";

/** Recording database stand-in. `failTable`: every write to it is refused. `failRpc`: that function answers an error. `guard`: the prune refuses. */
function fakeDb(o: { failTable?: string; failRpc?: string; guard?: boolean } = {}) {
  const from = (table: string) => {
    let op = "select";
    const b: any = {
      select() { return b; }, eq() { return b; }, in() { return b; }, is() { return b; }, gte() { return b; }, lte() { return b; }, lt() { return b; },
      order() { return b; }, range() { return b; }, limit() { return b; }, single() { return b; }, maybeSingle() { return b; },
      insert() { op = "insert"; return b; }, upsert() { op = "upsert"; return b; }, update() { op = "update"; return b; }, delete() { op = "delete"; return b; },
      then(res: any, rej: any) {
        const bad = op !== "select" && table === o.failTable;
        return Promise.resolve({ data: bad ? null : [], error: bad ? { message: "simulated: write refused" } : null, count: 0 }).then(res, rej);
      },
    };
    return b;
  };
  const rpc = async (name: string) => {
    if (name === o.failRpc) return { data: null, error: { message: "simulated: function refused" } };
    if (o.guard && name.startsWith("delete_voucher_orphans")) return { data: -1, error: null };
    return { data: 0, error: null };
  };
  return { from, rpc } as any;
}

const wrap = (rows: string) => `<ENVELOPE><BODY><DATA><COLLECTION>${rows}</COLLECTION></DATA></BODY></ENVELOPE>`;
const STOCK = `<STOCKITEM NAME="ZZ TEST ITEM"><GUID>aaaaaaaa-0000-0000-0000-000000000001</GUID><NAME>ZZ TEST ITEM</NAME><PARENT>ZZ GROUP</PARENT></STOCKITEM>`;
const LEDGER = `<LEDGER NAME="ZZ TEST PARTY"><GUID>aaaaaaaa-0000-0000-0000-000000000002</GUID><NAME>ZZ TEST PARTY</NAME><PARENT>Sundry Debtors</PARENT></LEDGER>`;
const VOUCHER = `<VOUCHER><GUID>aaaaaaaa-0000-0000-0000-000000000003</GUID><ALTERID>5</ALTERID><DATE>20261101</DATE><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><VOUCHERNUMBER>ZZ/1</VOUCHERNUMBER>` +
  `<PARTYLEDGERNAME>ZZ TEST PARTY</PARTYLEDGERNAME><ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-10.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`;

async function main(): Promise<void> {
  const [{ SyncOrchestrator }, night, { RealtimeSync }] = await Promise.all([
    import("../src/services/syncOrchestrator.js"), import("../src/services/nightlySync.js"), import("../src/services/realtimeSync.js"),
  ]);

  let empty = false;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (/List of Companies/i.test(body)) { res.end(wrap(`<COMPANY NAME="${CO}"><GUID>ZZ-TEST-PRACTICE-GUID</GUID><NAME>${CO}</NAME></COMPANY>`)); return; }
      const rows = empty ? "" : /<TYPE>\s*Stock ?Item\s*<\/TYPE>/i.test(body) ? STOCK : /<TYPE>\s*Ledger\s*<\/TYPE>/i.test(body) ? LEDGER : /<TYPE>\s*Voucher\s*<\/TYPE>/i.test(body) ? VOUCHER : "";
      res.end(wrap(rows));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const orch = (o: Parameters<typeof fakeDb>[0] = {}, break_?: "price" | "gst") => {
    const x: any = new SyncOrchestrator(url, {} as any);
    x.supabase.client = fakeDb(o);
    /* The price list and GST writes are the two the stand-in's empty reads would skip, so they are stubbed: what matters is what a throw does. */
    if (break_ === "price") { x.supabase.syncPriceList = async () => { throw new Error("simulated: price write refused"); }; }
    if (break_ === "gst") { x.supabase.syncGstRates = async () => { throw new Error("simulated: GST write refused"); }; }
    return x;
  };
  const masters = (x: any): Promise<any> => quiet(() => x.syncMastersOnly(CO));
  const vouchers = (x: any): Promise<any> => quiet(() => x.syncVouchersOnly(CO, "20261101", "20261101", "daily"));
  const plan: any = { company: CO, fromDate: "20261101", toDate: "20261101", mode: "full", chunkStrategy: "daily" };
  const all = (x: any): Promise<any> => quiet(() => x.syncAll(plan, () => undefined));

  say("\n  1  MASTERS");
  let r = await masters(orch());
  ok("everything saved: success", r.success === true && !r.saveFailed, JSON.stringify([r.success, r.errors]));
  ok("the stand-in's item and ledger were read", r.stats.stockItems === 1 && r.stats.ledgers === 1, JSON.stringify(r.stats));
  r = await masters(orch({ failTable: "tally_ledgers" }));
  ok("the ledger table did not save: not a success", r.success === false && r.saveFailed === true, JSON.stringify([r.success, r.saveFailed, r.errors]));
  ok("...and the reason is in the answer", /tally_ledgers/.test(String(r.error)) && /tally_ledgers/.test(String(r.errors)), String(r.error));
  r = await masters(orch({}, "price"));
  ok("the price list did not save: not a success", r.success === false && r.saveFailed === true, JSON.stringify([r.success, r.errors]));
  r = await masters(orch({}, "gst"));
  ok("the GST rates did not save: not a success", r.success === false && r.saveFailed === true, JSON.stringify([r.success, r.errors]));

  say("\n  2  VOUCHERS");
  r = await vouchers(orch());
  ok("everything saved: success", r.success === true && !r.saveFailed && r.stats.vouchersUploadOk === true && r.stats.vouchers === 1, JSON.stringify([r.success, r.stats.vouchers, r.errors]));
  r = await vouchers(orch({ failTable: "tally_vouchers" }));
  ok("the upload failed: not a success", r.success === false && r.saveFailed === true && r.stats.vouchersUploadOk === false, JSON.stringify([r.success, r.errors]));
  r = await vouchers(orch({ failRpc: "replace_voucher_children" }));
  ok("the voucher's lines did not land: not a success", r.success === false && r.saveFailed === true && r.stats.vouchersUploadOk === false, JSON.stringify([r.success, r.stats.vouchersUploadOk, r.errors]));
  ok("...the pruned days are still reported (the server did prune them)", Array.isArray(r.stats.succeededDays) && r.stats.succeededDays.length === 1, JSON.stringify(r.stats.succeededDays));
  r = await vouchers(orch({ guard: true }));
  ok("a refused prune is a warning, not a failed save", r.success === true && !r.saveFailed && /guard refused/.test(String(r.errors)), JSON.stringify([r.success, r.errors]));

  say("\n  3  THE FULL SYNC");
  r = await all(orch());
  ok("everything saved: success", r.success === true && !r.saveFailed, JSON.stringify([r.success, r.errors]));
  r = await all(orch({ failTable: "tally_vouchers" }));
  ok("vouchers read but not saved: not a success", r.success === false && r.saveFailed === true, JSON.stringify([r.success, r.saveFailed]));
  ok("...with a plain reason", /not all of it was saved/i.test(String(r.error)), String(r.error));
  r = await all(orch({ failTable: "tally_stock_items" }));
  ok("masters read but not saved: not a success, though the vouchers saved", r.success === false && r.saveFailed === true, JSON.stringify([r.success, r.saveFailed]));
  empty = true;
  r = await all(orch({ failTable: "tally_companies" }));
  ok("nothing read from Tally: still 'zero data', not a save failure", r.success === false && !r.saveFailed && /zero data/.test(String(r.error)), JSON.stringify([r.success, r.saveFailed, r.error]));
  empty = false;
  server.close();

  say("\n  4  THE NIGHTLY RUN");
  const verdict = (night as any).nightVerdict as ((x: any) => string) | undefined;
  ok("a good run is done", verdict?.({ success: true }) === "done");
  ok("nothing read is failed (tried again after 10, then 20 minutes, as before)", verdict?.({ success: false }) === "failed");
  ok("read but not saved is 'unsaved'", verdict?.({ success: false, saveFailed: true }) === "unsaved", String(verdict?.({ success: false, saveFailed: true })));
  ok("...and 'unsaved' closes the night: no second full-year read tonight", (night as any).closesTheNight?.("unsaved") === true && (night as any).closesTheNight?.("done") === true && (night as any).closesTheNight?.("failed") === false && (night as any).closesTheNight?.("busy") === false);

  say("\n  5  THE OLD MIRROR'S MASTERS REFRESH");
  let tallyMark = 10, refreshes = 0, asks = 0, saves = false;
  const detector = {
    mastersChangedSince: async (_u: string, _c: string, cur: any) => { asks++; return tallyMark > cur.masterId; },
    fetchCurrentAlterIds: async () => ({ masterId: tallyMark, transactionId: 100 }),
    whatChanged: async () => ({ vouchers: { count: 0, maxAlterId: 100, voucherNumbers: [] } }),
    updateSnapshot: () => {},
  };
  const stub = { syncMastersOnly: async () => { refreshes++; return saves ? { success: true } : { success: false, saveFailed: true, errors: ["simulated"] }; }, syncChangedVouchers: async () => ({ tallymessage: [] }) };
  const rt: any = new RealtimeSync(url, stub as any, null, { tickMs: 10_000 });
  rt.detector = detector; rt.company = CO; rt.cursor = { masterId: 9, transactionId: 100 };
  const ticks = async (n: number) => { for (let i = 0; i < n; i++) await quiet(() => rt.tickNow()); };
  await ticks(1);
  ok("a move refreshes once", refreshes === 1, String(refreshes));
  ok("not saved: the master mark does not move past it", rt.cursor.masterId === 9, String(rt.cursor.masterId));
  await ticks(170);   // 28 minutes of 10 s ticks
  ok("no second read of the masters inside 30 minutes", refreshes === 1, String(refreshes));
  ok("the cheap masters check still runs once a tick, as before", asks === 171, String(asks));
  await ticks(20);
  ok("after 30 minutes it is tried again", refreshes === 2, String(refreshes));
  tallyMark = 11;
  await ticks(1);
  ok("a NEW move in Tally is refreshed at once, as before", refreshes === 3, String(refreshes));
  saves = true;
  await ticks(200);
  ok("once it saves, the mark moves to what was read and the retrying stops", refreshes === 4 && rt.cursor.masterId === 11, `${refreshes} ${rt.cursor.masterId}`);

  say(`\n  ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
void main();
