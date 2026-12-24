/**
 * The old mirror's change signals (owner, 4-Dec-2026): what `SupabaseSync.syncVouchers` tells the web, and when. OFFLINE: no Tally, no Supabase,
 * no socket. The REAL syncVouchers runs against a recording stand-in for the Supabase client, which keeps one ordered list of every table write
 * and every database function call, so the order is checked, not assumed.
 *
 *   npx tsx server/scripts/test-sync-signals.ts
 *
 * What it proves:
 *   1  a voucher removed by a scan's per-day prune is announced with a delete signal (live 4-Dec-2026 15:46:04 IST: a Payment was pruned,
 *      tally_sync_history row_counts.deleted=1, no delete signal, so every web tab reloaded about 3.5 MB). Same shape as the deletion check's:
 *      table tally_vouchers, the GUID, op delete, the AlterID it had. Only GUIDs confirmed gone are announced: a refused prune, a prune the
 *      database says it made but the row is still there, an orphan list that could not be read, and a voucher another writer kept are not.
 *      The signal comes after the prune and after the orphan lines are cleaned up.
 *   2  the update signal for an upserted voucher comes AFTER its ledger and inventory lines are written (web live pages patch 400 ms after a
 *      signal and read the lines then), and a voucher whose lines could not be written is not announced (its header is un-stamped and the
 *      next pass re-pulls and announces it)
 */
import { parseTallyBody } from "../src/tally.js";
import { convertVouchers } from "../src/converters/convert.js";

for (const k of Object.keys(process.env)) {
  if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_(TALLY_ROLE|PRACTICE_|PRIMARY_MODE|ERP_)/.test(k)) delete process.env[k];
}
process.env.MKCP_OFFLINE = "true";
delete process.env.MKCP_ALLOW_BIG_PRUNE;

let pass = 0, fail = 0;
const realLog = console.log.bind(console), realWarn = console.warn.bind(console), realErr = console.error.bind(console);
const say = (s: string) => process.stdout.write(s + "\n");
const ok = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; say(`  ok    ${label}`); } else { fail++; say(`  FAIL  ${label}${detail ? `  -  ${detail}` : ""}`); }
};
const section = (s: string) => say(`\n  ${s}\n  ${"-".repeat(66)}`);
const logs: string[] = [];
const quiet = () => { logs.length = 0; const keep = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); }; console.log = keep; console.warn = keep; console.error = keep; };
const loud = () => { console.log = realLog; console.warn = realWarn; console.error = realErr; };

const CO = "ZZ TEST CO";
const DAY = "2026-12-04";
const G = (n: number) => `aaaaaaaa-bbbb-4ccc-8ddd-${String(n).padStart(12, "0")}`;

/** One converted voucher message, as a scan hands it to syncVouchers. Fake names only. */
function message(guid: string, alterId: number, type = "Receipt", number = "ZZTEST1/1"): any {
  const xml = `<VOUCHER REMOTEID="ZZ|${guid}"><GUID>${guid}</GUID><MASTERID>9101</MASTERID><ALTERID>${alterId}</ALTERID><DATE>${DAY.replace(/-/g, "")}</DATE>` +
    `<VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${number}</VOUCHERNUMBER><PARTYLEDGERNAME>PARTY 042 CYCLE STORES</PARTYLEDGERNAME>` +
    `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-100.00</AMOUNT></ALLLEDGERENTRIES.LIST>` +
    `<ALLLEDGERENTRIES.LIST><LEDGERNAME>PARTY 042 CYCLE STORES</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>100.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`;
  const log = console.log; console.log = () => {};
  let m: any[];
  try { m = convertVouchers(parseTallyBody(`<ENVELOPE><BODY><DATA><COLLECTION>${xml}</COLLECTION></DATA></BODY></ENVELOPE>`)).tallymessage; } finally { console.log = log; }
  if (m.length !== 1) throw new Error("the fixture did not convert to one voucher");
  return { ...m[0], alterid: alterId };
}
/** A row the mirror already holds (what an earlier scan wrote). */
const held = (guid: string, alterId: number, type = "Receipt") =>
  ({ guid, company: CO, date: DAY, alter_id: alterId, voucher_type: type, voucher_number: `ZZTEST/${alterId}`, party_ledger_name: "PARTY 042 CYCLE STORES", ledger_entries: [1, 2], inventory_entries: null });

/** A recording stand-in for the Supabase client: enough of the builder and the functions syncVouchers calls, with one ordered list of everything. */
function fakeDb(o: {
  seed?: any[];
  failChildren?: boolean;
  /** The per-day prune: by default deletes the day's rows not in the valid list and returns the count. */
  prune?: (rows: any[], days: string[], valid: string[]) => number;
  failOrphanRead?: boolean;
} = {}) {
  const tables: Record<string, any[]> = { tally_vouchers: JSON.parse(JSON.stringify(o.seed ?? [])) };
  const seq: string[] = [];
  const from = (table: string) => {
    let op = "select"; let rows: any[] | undefined; let values: any; let selectAfter = false;
    const eqs: [string, unknown][] = []; const ins: [string, unknown[]][] = [];
    const b: any = {
      select() { if (op !== "select") selectAfter = true; return b; },
      eq(c: string, v: unknown) { eqs.push([c, v]); return b; }, in(c: string, v: unknown[]) { ins.push([c, v]); return b; }, is() { return b; },
      order() { return b; }, range() { return b; }, limit() { return b; }, lt() { return b; }, gte() { return b; }, lte() { return b; },
      insert(r: any) { op = "insert"; rows = Array.isArray(r) ? r : [r]; return b; },
      upsert(r: any) { op = "upsert"; rows = Array.isArray(r) ? r : [r]; return b; },
      update(v: any) { op = "update"; values = v; return b; }, delete() { op = "delete"; return b; },
      then(res: any, rej: any) {
        seq.push(`${op} ${table}`);
        const matches = (r: any) => eqs.every(([c, v]) => r[c] === v) && ins.every(([c, v]) => v.includes(r[c]));
        if (op === "select") {
          if (o.failOrphanRead && table === "tally_vouchers" && ins.some(([c]) => c === "date")) return Promise.resolve({ data: null, error: { message: "simulated: read refused" } }).then(res, rej);
          return Promise.resolve({ data: (tables[table] ?? []).filter(matches), error: null }).then(res, rej);
        }
        let out: any[] = [];
        if (op === "insert") { (tables[table] ??= []).push(...(rows ?? [])); out = rows ?? []; }
        if (op === "upsert") for (const r of rows ?? []) { const t = (tables[table] ??= []); const at = t.findIndex((x) => x.guid === r.guid); if (at >= 0) t[at] = { ...t[at], ...r }; else t.push(r); out.push(r); }
        if (op === "update") for (const r of (tables[table] ?? []).filter(matches)) { Object.assign(r, values); out.push(r); }
        return Promise.resolve({ data: selectAfter ? out : null, error: null }).then(res, rej);
      },
    };
    return b;
  };
  const rpc = async (name: string, args: any) => {
    seq.push(`rpc ${name}`);
    if (name === "replace_voucher_children") return o.failChildren ? { data: null, error: { message: "simulated: children refused" } } : { data: { ledger: (args.p_ledger ?? []).length, inventory: (args.p_inventory ?? []).length }, error: null };
    if (name === "delete_voucher_orphans_for_days") {
      const t = tables.tally_vouchers;
      if (o.prune) return { data: o.prune(t, args.p_days, args.p_valid_guids), error: null };
      const gone = t.filter((r) => r.company === args.p_company && args.p_days.includes(r.date) && !args.p_valid_guids.includes(r.guid));
      tables.tally_vouchers = t.filter((r) => !gone.includes(r));
      return { data: gone.length, error: null };
    }
    if (name === "cleanup_orphan_voucher_entries") return { data: 0, error: null };
    return { data: null, error: null };
  };
  return { client: { from, rpc } as any, tables, seq };
}

async function main(): Promise<void> {
  const sbs = await import("../src/services/supabaseSync.js");
  const make = (db: ReturnType<typeof fakeDb>) => { quiet(); const s = new sbs.SupabaseSync() as any; loud(); s.client = db.client; return s; };
  const signals = (db: ReturnType<typeof fakeDb>) => db.tables["mirror_change_signal"] ?? [];
  const run = async (db: ReturnType<typeof fakeDb>, msgs: any[], meta?: any) => { const s = make(db); quiet(); try { return await s.syncVouchers(msgs, CO, meta); } finally { loud(); } };

  // ═══ 1. Delete signals from the per-day prune ═══════════════════════════════════
  section("1  A VOUCHER THE PER-DAY PRUNE REMOVES IS ANNOUNCED AS DELETED");
  {
    /* The 4-Dec shape: the day holds a Receipt (unchanged) and a Payment that was deleted in Tally; the day read brings back only the Receipt. */
    const db = fakeDb({ seed: [held(G(1), 10), held(G(2), 11, "Payment")] });
    await run(db, [message(G(1), 10)], { pruneDays: ["20261204"] });
    const sig = signals(db);
    ok("the pruned Payment is gone from the mirror", !db.tables.tally_vouchers.some((r) => r.guid === G(2)) && db.tables.tally_vouchers.some((r) => r.guid === G(1)));
    ok("one delete signal, in the deletion check's shape: tally_vouchers, its GUID, op delete, the AlterID it had, this company",
      sig.length === 1 && sig[0].table_name === "tally_vouchers" && sig[0].pk === G(2) && sig[0].op === "delete" && sig[0].version === 11 && sig[0].company === CO, JSON.stringify(sig));
    ok("the unchanged Receipt is not announced (its AlterID did not move)", !sig.some((x) => x.pk === G(1)));
    const iPrune = db.seq.indexOf("rpc delete_voucher_orphans_for_days"), iClean = db.seq.indexOf("rpc cleanup_orphan_voucher_entries"), iSig = db.seq.lastIndexOf("insert mirror_change_signal");
    ok("the signal comes after the prune and after the orphan lines are cleaned up", iPrune >= 0 && iClean > iPrune && iSig > iClean, db.seq.join(" > "));
    const ev = db.tables["erp_tally_change_events"] ?? [];
    ok("the change list still says it was deleted (as before)", ev.length === 1 && ev[0].op === "deleted" && ev[0].guid === G(2), JSON.stringify(ev));
    const hist = (db.tables["tally_sync_history"] ?? [])[0];
    ok("the history row still counts it (row_counts.deleted 1)", hist?.row_counts?.deleted === 1, JSON.stringify(hist?.row_counts));
  }
  {
    /* An empty day: everything on it was deleted in Tally. */
    const db = fakeDb({ seed: [held(G(3), 21, "Payment"), held(G(4), 22, "Payment")] });
    await run(db, [], { pruneDays: ["20261204"] });
    const sig = signals(db);
    ok("an empty day read (both vouchers deleted): both announced, each with its own AlterID", sig.length === 2 && sig.every((x) => x.op === "delete") && sig.map((x) => `${x.pk}:${x.version}`).sort().join() === `${G(3)}:21,${G(4)}:22`, JSON.stringify(sig));
  }
  {
    const db = fakeDb({ seed: [held(G(1), 10), held(G(2), 11, "Payment")], prune: () => -1 });
    await run(db, [message(G(1), 10)], { pruneDays: ["20261204"] });
    ok("the mass-deletion guard refused the prune: nothing removed, no delete signal", signals(db).length === 0 && db.tables.tally_vouchers.length === 2);
  }
  {
    /* The database says it removed one, but the row is still there: not confirmed, so not announced. */
    const db = fakeDb({ seed: [held(G(1), 10), held(G(2), 11, "Payment")], prune: () => 1 });
    await run(db, [message(G(1), 10)], { pruneDays: ["20261204"] });
    ok("a prune the database reports but the mirror does not show: no delete signal (only GUIDs confirmed gone are announced)", signals(db).length === 0, JSON.stringify(signals(db)));
  }
  {
    /* Two orphans on the day; another writer keeps one (the database removes only the other). Only the one really gone is announced. */
    const db = fakeDb({ seed: [held(G(1), 10), held(G(2), 11, "Payment"), held(G(5), 12, "Payment")],
      prune: (rows) => { const at = rows.findIndex((r) => r.guid === G(2)); rows.splice(at, 1); return 1; } });
    await run(db, [message(G(1), 10)], { pruneDays: ["20261204"] });
    const sig = signals(db);
    ok("two orphans, one really removed: only that one is announced", sig.length === 1 && sig[0].pk === G(2) && sig[0].op === "delete", JSON.stringify(sig));
  }
  {
    const db = fakeDb({ seed: [held(G(1), 10), held(G(2), 11, "Payment")], failOrphanRead: true });
    await run(db, [message(G(1), 10)], { pruneDays: ["20261204"] });
    /* Changed with audit 22-Dec item 2: a read that cannot be finished means nothing is pruned (before, the prune still ran). */
    ok("the orphans could not be read first: nothing is pruned and nothing is announced (the next sync of the day does it)",
      db.tables.tally_vouchers.some((r) => r.guid === G(2)) && signals(db).length === 0 && !db.seq.includes("rpc delete_voucher_orphans_for_days") && logs.some((l) => /were not pruned/.test(l)), logs.filter((l) => /pruned/.test(l)).join(" | "));
  }
  {
    /* A pass with nothing to prune emits no delete and does no extra work. */
    const db = fakeDb({ seed: [held(G(1), 10)] });
    await run(db, [message(G(1), 10)], { pruneDays: ["20261204"] });
    ok("nothing pruned: no delete signal and no extra read of the mirror after the prune", signals(db).length === 0 && !db.seq.includes("rpc cleanup_orphan_voucher_entries"));
  }

  // ═══ 2. The upsert signal comes after the lines ═════════════════════════════════
  section("2  THE UPDATE SIGNAL COMES AFTER THE VOUCHER'S LINES ARE WRITTEN");
  {
    const db = fakeDb({ seed: [held(G(6), 30)] });
    await run(db, [message(G(6), 31), message(G(7), 40)]);
    const sig = signals(db);
    ok("an edited and a new voucher: both announced as update, with their new AlterIDs", sig.length === 2 && sig.every((x) => x.op === "update") && sig.map((x) => `${x.pk}:${x.version}`).sort().join() === `${G(6)}:31,${G(7)}:40`, JSON.stringify(sig));
    const iUp = db.seq.indexOf("upsert tally_vouchers"), iKids = db.seq.indexOf("rpc replace_voucher_children"), iSig = db.seq.indexOf("insert mirror_change_signal");
    ok("order: header upsert, then the lines, then the signal (never a signal before the lines)", iUp >= 0 && iKids > iUp && iSig > iKids, db.seq.join(" > "));
  }
  {
    const db = fakeDb({ seed: [held(G(6), 30)], failChildren: true });
    await run(db, [message(G(6), 31)]);
    const row = db.tables.tally_vouchers.find((r) => r.guid === G(6));
    ok("the lines could not be written: no signal for that voucher", signals(db).length === 0, JSON.stringify(signals(db)));
    ok("...and its header is un-stamped (alter_id null), so the next pass re-pulls it and announces it then", row?.alter_id === null, JSON.stringify(row));
    const db2 = fakeDb({ seed: [{ ...row }] });
    await run(db2, [message(G(6), 31)]);
    ok("the next pass, with the lines written, announces it", signals(db2).length === 1 && signals(db2)[0].pk === G(6) && signals(db2)[0].version === 31, JSON.stringify(signals(db2)));
  }
  {
    const db = fakeDb({ seed: [held(G(6), 30)] });
    await run(db, [message(G(6), 30)]);
    ok("an unchanged voucher is still not announced (the AlterID dedupe is kept)", signals(db).length === 0);
  }

  say(`\n  ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { loud(); console.error(e); process.exit(1); });
