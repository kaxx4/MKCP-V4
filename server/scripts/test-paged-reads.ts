/**
 * Reads of the mirror that can pass 1,000 rows are read in pages (audit, 22-Dec-2026, item 2): the database returns at most 1,000 per request whatever
 * is asked. OFFLINE: no Tally, no Supabase; the database is a stand-in that has the same cap.
 *
 *   npx tsx scripts/test-paged-reads.ts
 *
 * What it proves:
 *   1  a per-day prune over more than 1,000 rows lists and signals every voucher it removed
 *   2  when a page cannot be read, nothing is pruned
 *   3  a price list of more than 1,000 rows is compared whole: only what differs is written, and nothing is logged as new
 *   4  the pending Cash sales and the push queue's look-up in the mirror see past 1,000 rows
 */
export {};

for (const k of Object.keys(process.env)) if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_/.test(k)) delete process.env[k];
process.env.MKCP_OFFLINE = "true";
process.env.MKCP_TALLY_ROLE = "sandbox";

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
const CAP = 1000;
const guid = (i: number) => `aaaaaaaa-0000-0000-0000-${String(i).padStart(12, "0")}`;

/** A stand-in with the database's cap: a select answers at most 1,000 rows. `failFrom`: a page of that table starting at or past this row fails. */
function fakeDb(tables: Record<string, any[]>, o: { failFrom?: { table: string; from: number } } = {}) {
  const writes: { table: string; op: string; rows: any[] }[] = [];
  const rpcs: string[] = [];
  const from = (table: string) => {
    let op = "select", rows: any[] = [], lo = 0, hi = Number.MAX_SAFE_INTEGER, counted = false, single = false;
    const filters: ((r: any) => boolean)[] = [], orders: string[] = [];
    const b: any = {
      select(_c?: string, opts?: any) { if (opts?.count) counted = true; return b; },
      eq(c: string, v: unknown) { filters.push((r) => r[c] === undefined || r[c] === v); return b; },
      in(c: string, v: unknown[]) { const s = new Set(v); filters.push((r) => s.has(r[c])); return b; },
      is() { return b; }, ilike() { return b; }, gte() { return b; }, lte() { return b; }, lt() { return b; },
      order(c: string) { orders.push(c); return b; },
      range(a: number, z: number) { lo = a; hi = z; return b; }, limit(n: number) { hi = lo + n - 1; return b; },
      single() { single = true; return b; }, maybeSingle() { single = true; return b; },
      insert(r: any) { op = "insert"; rows = [r].flat(); return b; }, upsert(r: any) { op = "upsert"; rows = [r].flat(); return b; },
      update() { op = "update"; return b; }, delete() { op = "delete"; return b; },
      then(res: any, rej: any) {
        if (op !== "select") { writes.push({ table, op, rows }); return Promise.resolve({ data: single ? { id: 1 } : null, error: null }).then(res, rej); }
        if (o.failFrom && o.failFrom.table === table && lo >= o.failFrom.from) return Promise.resolve({ data: null, error: { message: "simulated: page refused" } }).then(res, rej);
        const all = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
        if (orders.length) all.sort((x, y) => { for (const c of orders) { const d = String(x[c]).localeCompare(String(y[c])); if (d) return d; } return 0; });
        const page = all.slice(lo, Math.min(hi + 1, lo + CAP));
        return Promise.resolve({ data: page, error: null, count: counted ? all.length : null }).then(res, rej);
      },
    };
    return b;
  };
  const rpc = async (name: string, args: any) => {
    rpcs.push(name);
    if (name.startsWith("delete_voucher_orphans")) {
      const keep = new Set(args.p_valid_guids), days = new Set(args.p_days);
      const before = tables.tally_vouchers.length;
      tables.tally_vouchers = tables.tally_vouchers.filter((r) => !days.has(r.date) || keep.has(r.guid));
      return { data: before - tables.tally_vouchers.length, error: null };
    }
    return { data: 0, error: null };
  };
  return { client: { from, rpc } as any, writes, rpcs, tables };
}

async function main(): Promise<void> {
  const [{ SupabaseSync }, cash, push] = await Promise.all([
    import("../src/services/supabaseSync.js"), import("../src/services/cashBuyerBackfill.js"), import("../src/services/pushAgent.js"),
  ]);
  const sync = (db: ReturnType<typeof fakeDb>) => { const s: any = new SupabaseSync(); s.client = db.client; return s; };

  /* 1,500 vouchers on one day; Tally no longer has the last 5 (they sort past the first page). */
  const mirror = () => Array.from({ length: 1500 }, (_, i) => ({ guid: guid(i), company: CO, date: "2026-11-01", voucher_type: "Sales", voucher_number: `ZZ/${i}`, party_ledger_name: "ZZ TEST PARTY", ledger_entries: [], alter_id: i + 1 }));
  const pulled = () => Array.from({ length: 1495 }, (_, i) => ({ metadata: { type: "Voucher" }, guid: guid(i), alterid: i + 1, date: "20261101", vouchertypename: "Sales", vouchernumber: `ZZ/${i}`, partyledgername: "ZZ TEST PARTY" }));
  const listed = (db: ReturnType<typeof fakeDb>) => db.writes.filter((w) => w.table === "erp_tally_change_events").flatMap((w) => w.rows).filter((r) => r.op === "deleted").length;
  const signalled = (db: ReturnType<typeof fakeDb>) => db.writes.filter((w) => w.table === "mirror_change_signal").flatMap((w) => w.rows).filter((r) => r.op === "delete").length;

  say("\n  1  A PRUNE OVER MORE THAN 1,000 ROWS");
  let db = fakeDb({ tally_vouchers: mirror() });
  await quiet(() => sync(db).syncVouchers(pulled(), CO, { pruneDays: ["20261101"] }));
  ok("the database function removed the five", db.tables.tally_vouchers.length === 1495, String(db.tables.tally_vouchers.length));
  ok("all five are in the change list", listed(db) === 5, String(listed(db)));
  ok("and all five are signalled as deleted", signalled(db) === 5, String(signalled(db)));

  say("\n  2  A PAGE THAT CANNOT BE READ");
  db = fakeDb({ tally_vouchers: mirror() }, { failFrom: { table: "tally_vouchers", from: 1000 } });
  const out: any = await quiet(() => sync(db).syncVouchers(pulled(), CO, { pruneDays: ["20261101"] }));
  ok("nothing is pruned", db.tables.tally_vouchers.length === 1500 && !db.rpcs.some((n) => n.startsWith("delete_voucher_orphans")), `${db.tables.tally_vouchers.length} ${db.rpcs.join()}`);
  ok("it is said, as a warning", /not pruned|nothing was removed/i.test(String(out?.errors)), String(out?.errors));
  ok("and it is not a failed save", !out?.unsaved, String(out?.unsaved));

  say("\n  3  A PRICE LIST OF MORE THAN 1,000 ROWS");
  const entry = (i: number) => ({ itemName: `ZZ ITEM ${String(i).padStart(5, "0")}`, priceLevel: "DEALER", priceLevelRaw: "Dealer", date: "2026-04-01", rate: 100, unit: "PC", discountPct: 0 });
  const entries = Array.from({ length: 2500 }, (_, i) => entry(i));
  const held = entries.map((e) => ({ company: CO, item_name: e.itemName, price_level: e.priceLevel, price_level_raw: e.priceLevelRaw, effective_from: e.date, rate: e.rate, unit: e.unit, discount_pct: e.discountPct }));
  db = fakeDb({ tally_price_list: held });
  await quiet(() => sync(db).syncPriceList(entries, CO, "test"));
  const wrote = db.writes.filter((w) => w.table === "tally_price_list").flatMap((w) => w.rows).length;
  ok("nothing differs: one freshness row is written, not 2,500", wrote === 1, String(wrote));
  const pull = db.writes.find((w) => w.table === "tally_price_pulls")?.rows[0];
  ok("and nothing is logged as added", pull?.added_count === 0, JSON.stringify(pull));
  db = fakeDb({ tally_price_list: held });
  const { recordPricePull } = await import("../src/services/priceChangeLog.js");
  await quiet(() => recordPricePull(db.client, CO, entries, "test"));
  ok("the log on its own reads the whole list too", db.writes.find((w) => w.table === "tally_price_pulls")?.rows[0]?.added_count === 0, JSON.stringify(db.writes.find((w) => w.table === "tally_price_pulls")?.rows[0]));

  say("\n  4  THE OTHER LONG READS");
  db = fakeDb({ tally_vouchers: Array.from({ length: 1700 }, (_, i) => ({ guid: guid(i), company: CO, date: "2026-11-01" })) });
  const readCash = (cash as any).readBuyerlessCashSales;
  ok("every pending Cash sale is read", typeof readCash === "function" && (await readCash(db.client, CO, "2026-04-01")).length === 1700);
  /* 1,200 other vouchers carry number 1; the one that matters sorts after them. */
  db = fakeDb({ tally_vouchers: [...Array.from({ length: 1200 }, (_, i) => ({ guid: guid(i), voucher_number: "1", voucher_type: "Payment", party_ledger_name: "ZZ OTHER" })),
    { guid: guid(9999), voucher_number: "1", voucher_type: "Purchase", party_ledger_name: "ZZ TEST PARTY" }] });
  const lookup = (push as any).mirrorRowsIn;
  const found = typeof lookup === "function" ? await lookup(db.client, "guid, voucher_number, voucher_type, party_ledger_name", "voucher_number", ["1"]) : [];
  ok("the push queue finds a voucher past the first 1,000 with its number", found.some((r: any) => r.guid === guid(9999)), String(found.length));

  say(`\n  ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
void main();
