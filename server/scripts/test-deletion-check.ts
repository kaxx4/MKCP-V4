/**
 * P2.2: the deletion check. OFFLINE: no Tally, no Supabase, no socket. A fake Tally answers through the real `tallyPost()` (mock transport), a
 * fake database stands in for the Supabase client (an in-memory tally_vouchers that applies migration 047's own prune rules), and a fake clock
 * drives the timers.
 *
 *   npx tsx server/scripts/test-deletion-check.ts
 *
 * What it proves, one section each:
 *   1  the pieces: OFF unless DELETION_CHECK=on; office hours are 09:00 to 21:00 India time (read from the UTC clock, never the machine's zone)
 *   2  the check on its own (scripted seams): two GUIDs gone gives two prunes, each named from the mirror's row, and nothing else is asked for;
 *      a short list, a read error, an empty list, a voucher with no key, above the cap, a company mismatch (before or after), a moved counter,
 *      an unreadable or unnamed mirror all prune NOTHING; mirror rows outside the dates Tally's list covers are never looked at
 *   3  the whole real path: the real Tally list read (the mirror's own proven request, byte for byte), the real counter read, the real
 *      SupabaseSync prune against an in-memory database: two deleted vouchers go, named, with delete signals and change-list lines, and every
 *      other row is untouched; the mass-deletion guard's refusal is respected and reported; nothing passes the force flag
 *   4  the scheduler: after a scan, on the 5-minute timer in office hours only, after the nightly sync at any hour; never while busy; one at a
 *      time; a refusal cools down; a moved counter is retried
 *   5  the hook in the real RealtimeSync: told after a counter-triggered scan, not in timed mode, not after a failed scan
 *   6  the request: this module builds no Tally request, and the list read is the mirror's mark read, unchanged
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as http from "node:http";
import * as net from "node:net";
/* The four live-sync switches are on by default since 1.5.35 (owner, 4-Dec-2026); this suite was written for the old default, so it sets them off on purpose and turns one on only where a case says so. */

// ── Purity: no Supabase, no real sockets ──────────────────────────────────────────
process.env.MKCP_OFFLINE = "true";
for (const k of Object.keys(process.env)) {
  if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_(TALLY_ROLE|PRACTICE_|PRIMARY_MODE|ERP_|ALLOW_BIG_PRUNE)/.test(k) || k === "DELETION_CHECK") delete process.env[k];
}
for (const k of ["CHANGE_WATCHER", "DELETION_CHECK", "PUSH_HOLD", "PUSH_MIRROR_NOW"]) process.env[k] = "off";
// A laptop set to another zone must not change office hours: the whole run pretends to be in New York, so a local-time shortcut cannot pass.
process.env.TZ = "America/New_York";
const REAL_SOCKET_ERROR = "REAL SOCKET ATTEMPTED: this test must never connect to Tally or Supabase";
const refuseSocket = (): never => { throw new Error(REAL_SOCKET_ERROR); };
(http as any).request = refuseSocket;
(http as any).get = refuseSocket;
(net.Socket.prototype as any).connect = refuseSocket;
(globalThis as any).fetch = refuseSocket;

const here = dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
const realLog = console.log.bind(console), realWarn = console.warn.bind(console), realErr = console.error.bind(console);
const say = (s: string) => process.stdout.write(s + "\n");
const ok = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; say(`  ok    ${label}`); } else { fail++; say(`  FAIL  ${label}${detail ? "  -  " + detail : ""}`); }
};
const section = (s: string) => say(`\n  ${s}\n  ${"-".repeat(66)}`);
const quiet = () => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; };
const loud = () => { console.log = realLog; console.warn = realWarn; console.error = realErr; };
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r)); };

class Clock {
  t = Date.UTC(2026, 10, 12, 6, 0, 0);   // 11:30 India time, a working day
  timers: { due: number; fn: () => void; seq: number }[] = [];
  private seq = 0;
  now = () => new Date(this.t);
  setTimer = (fn: () => void, ms: number): unknown => { const h = { due: this.t + ms, fn, seq: ++this.seq }; this.timers.push(h); return h; };
  clearTimer = (h: unknown): void => { this.timers = this.timers.filter((x) => x !== h); };
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.due <= end).sort((a, b) => a.due - b.due || a.seq - b.seq)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = Math.max(this.t, due.due);
      due.fn();
      await flush();
    }
    this.t = end;
    await flush();
  }
}

const CO = "ZZ TEST CO";
const URL = "http://fake.invalid:9000";

// ── A mirror of 60 vouchers over 6 days (10 a day), and the same list as Tally holds ─────
interface Row { company: string; guid: string; voucher_type: string; voucher_number: string; date: string; party_ledger_name: string; ledger_entries: any[]; alter_id: number }
const gid = (n: number) => `353d02e0-63aa-11d7-8d44-d4bc1970ad56-${n.toString(16).padStart(8, "0")}`;
const oldGid = (i: number) => `353d02e0-63aa-11d7-8d44-d4bc1970ad56-ffff000${i}`;
const dayOf = (n: number) => `2026-11-${String(1 + Math.floor((n - 1) / 10)).padStart(2, "0")}`;
const mkRows = (count = 60): Row[] => Array.from({ length: count }, (_, i) => i + 1).map((n) => ({
  company: CO, guid: gid(n), voucher_type: n % 2 ? "Payment" : "Sales", voucher_number: `${n}/26-27`, date: dayOf(n),
  party_ledger_name: `ZZ TEST PARTY ${n}`, ledger_entries: [{ ispartyledger: true, amount: String(100 * n) }], alter_id: 1000 + n,
}));
/** Rows spread across every day (the first and last day stay present), `n` of them, for a list that is short without being cut at one end. */
const spread = (rows: Row[], n: number): Row[] => {
  const drop = new Set<number>();
  const middle = rows.length - 2;
  for (let k = 0; drop.size < rows.length - n; k++) drop.add(1 + Math.floor((k * middle) / (rows.length - n)));   // evenly spaced inside, never the first or last
  return rows.filter((_, i) => !drop.has(i));
};
/** The `n` rows to treat as deleted: spread over the middle days so the list still covers the first and last day. */
const midGone = (rows: Row[], n: number): string[] => rows.slice(1, rows.length - 1).filter((_, i) => i % 2 === 0).slice(0, n).map((r) => r.guid);
const tallyListOf = (rows: Row[], gone: string[] = []): Array<{ k: string; d: string | null; a: number | null; t: string }> => rows.filter((r) => !gone.includes(r.guid)).map((r) => ({ k: r.guid, d: r.date, a: r.alter_id, t: r.voucher_type }));

async function main(): Promise<void> {
  const [dc, tallyMock, tallyLog, busy, rtMod, supa, xmlBuilder, erpMirror, cw] = await Promise.all([
    import("../src/services/deletionCheck.js"), import("../src/services/tallyMock.js"), import("../src/services/tallyLog.js"),
    import("../src/services/tallyBusy.js"), import("../src/services/realtimeSync.js"), import("../src/services/supabaseSync.js"),
    import("../src/services/xmlBuilder.js"), import("../src/services/erpMirrorSync.js"), import("../src/services/changeWatcher.js"),
  ]);
  tallyLog.configureTallyLog(join(tmpdir(), "mkcp-test-deletion-check-log.jsonl"));
  const OPTS = dc.deletionOptions({});

  // ═══ 1. The pieces ══════════════════════════════════════════════════════════════
  section("1. THE PIECES: OFF BY DEFAULT, OFFICE HOURS IN INDIA TIME");
  /* Owner, 4-Dec-2026 (1.5.35): on by default; only an explicit off turns it off, dryrun stays a dry run. */
  ok("DELETION_CHECK unset: ON (owner, 4-Dec-2026)", dc.deletionCheckOn({}));
  ok("off (any case) is off; empty, 1, true, yes, enabled and on are on", [" off ", "OFF"].every((v) => !dc.deletionCheckOn({ DELETION_CHECK: v })) && ["", "1", "true", "yes", "enabled", " ON "].every((v) => dc.deletionCheckOn({ DELETION_CHECK: v })));
  ok("this run sets it off on purpose, so off", !dc.deletionCheckOn());
  ok("the defaults: a cap of 20, an 80 % floor, a 30-minute interval (office PC lag, 5-Dec-2026)", OPTS.cap === 20 && OPTS.floor === 0.8 && OPTS.intervalMs === 1_800_000);
  const ist = (h: number, m = 0) => new Date(Date.UTC(2026, 10, 12, h, m) - 330 * 60_000);   // the UTC instant that is h:m in India
  ok("08:59 India time is not office hours", !dc.inOfficeHours(ist(8, 59)));
  ok("09:00 India time is", dc.inOfficeHours(ist(9, 0)));
  ok("20:59 is, 21:00 is not", dc.inOfficeHours(ist(20, 59)) && !dc.inOfficeHours(ist(21, 0)));
  ok("midnight and 00:30 (the nightly slot) are not", !dc.inOfficeHours(ist(0, 0)) && !dc.inOfficeHours(ist(0, 30)));
  ok("it reads the UTC clock: 03:30 UTC is 09:00 India (in) and 15:30 UTC is 21:00 India (out), whatever zone the laptop is in", dc.inOfficeHours(new Date("2026-11-12T03:30:00Z")) && !dc.inOfficeHours(new Date("2026-11-12T15:30:00Z")));
  ok("the Activity line reads like the card: Payment 1853/26-27 deleted in Tally", dc.activityLine({ voucher_type: "Payment", voucher_number: "1853/26-27" }) === "Payment 1853/26-27 deleted in Tally");

  // ═══ 2. The check on its own, with scripted seams ═══════════════════════════════
  section("2. THE CHECK, SCRIPTED SEAMS");
  interface Calls { counters: number; list: number; mirrorRows: Array<[string, string]>; details: string[][]; prunes: Array<Array<{ guid: string }>> }
  interface Over {
    rows?: Row[]; list?: ReturnType<typeof tallyListOf> | (() => Promise<any>); gone?: string[]; names?: string[]; counterSeq?: Array<{ vouchers: number | null; name: string | null } | Error>;
    mirrorNull?: boolean; detailsNull?: boolean; dropFromDetails?: string[]; company?: string | null; removed?: (rows: any[]) => string[]; held?: any[];
  }
  const fake = (o: Over = {}) => {
    const rows = o.rows ?? mkRows();
    const calls: Calls = { counters: 0, list: 0, mirrorRows: [], details: [], prunes: [] };
    const logs: string[] = [];
    const seq = o.counterSeq ?? [];
    const deps = {
      company: () => (o.company === undefined ? CO : o.company),
      counters: async () => { const s = seq[Math.min(calls.counters, seq.length - 1)] ?? { vouchers: 500, name: CO }; calls.counters++; if (s instanceof Error) throw s; return s; },
      list: async () => { calls.list++; if (typeof o.list === "function") return o.list(); return o.list ?? tallyListOf(rows, o.gone ?? []); },
      mirrorRows: async (_c: string, from: string, to: string) => { calls.mirrorRows.push([from, to]); return o.mirrorNull ? null : rows.filter((r) => r.date >= from && r.date <= to).map((r) => ({ guid: r.guid, date: r.date })); },
      mirrorDetails: async (_c: string, guids: string[]) => { calls.details.push(guids); return o.detailsNull ? null : rows.filter((r) => guids.includes(r.guid) && !(o.dropFromDetails ?? []).includes(r.guid)); },
      prune: async (_c: string, rs: any[]) => { calls.prunes.push(rs); return { removed: o.removed ? o.removed(rs) : rs.map((r) => r.guid), held: o.held ?? [], note: "" }; },
      log: (l: string) => { logs.push(l); },
    };
    return { deps, calls, logs, rows };
  };
  const GONE2 = [gid(3), gid(25)];

  {
    const f = fake({ gone: GONE2 });
    const r = await dc.runDeletionCheck(f.deps);
    ok("two GUIDs gone: state pruned, two removed", r.state === "pruned" && r.removed.length === 2 && r.removed.join() === GONE2.join(), `${r.state} ${r.removed.join()} ${r.reason ?? ""}`);
    ok("one prune call carrying exactly those two mirror rows, nothing else", f.calls.prunes.length === 1 && f.calls.prunes[0].map((x) => x.guid).join() === GONE2.join());
    ok("each is named from the mirror's own row: type, number", r.lines.join("|") === "Payment 3/26-27 deleted in Tally|Payment 25/26-27 deleted in Tally", r.lines.join("|"));
    ok("the log line adds the date and the party", f.logs.some((l) => l.includes("Payment 3/26-27 deleted in Tally (2026-11-01, ZZ TEST PARTY 3)")));
    ok("the mirror's rows were asked for only for the window Tally's list covers (1 to 6 Nov), the details only for the two", f.calls.mirrorRows.join() === "2026-11-01,2026-11-06" && f.calls.details.length === 1 && f.calls.details[0].join() === GONE2.join());
    ok("one list read, the counter read twice (before and after)", f.calls.list === 1 && f.calls.counters === 2);
    ok("the report counts: 58 listed, 60 mirrored, 2 missing", r.listed === 58 && r.mirrored === 60 && r.missing === 2, `${r.listed}/${r.mirrored}/${r.missing}`);
  }
  {
    const f = fake();
    const r = await dc.runDeletionCheck(f.deps);
    ok("nothing gone: state ok, no details read, no prune", r.state === "ok" && f.calls.prunes.length === 0 && f.calls.details.length === 0);
  }
  {
    // short list: 40 of 60 (67 %): refused, nothing pruned
    const rows = mkRows(); const list = tallyListOf(spread(rows, 40));
    const f = fake({ rows, list });
    const r = await dc.runDeletionCheck(f.deps);
    ok("a short list (40 of the mirror's 60 for the same dates) is refused as a bad read, nothing pruned", r.state === "refused" && f.calls.prunes.length === 0 && /bad read/.test(r.reason ?? ""), `${r.state} ${r.reason}`);
  }
  {
    // the list is just under the floor: 47 of 60 = 78 %: refused; exactly 48 of 60 = 80 %: allowed (12 gone is over the cap? no: 12 < 20)
    const rows = mkRows();
    const f47 = fake({ rows, list: tallyListOf(spread(rows, 47)) });
    const r47 = await dc.runDeletionCheck(f47.deps);
    const f48 = fake({ rows, list: tallyListOf(spread(rows, 48)) });
    const r48 = await dc.runDeletionCheck(f48.deps);
    ok("78 % of the mirror: refused", r47.state === "refused" && f47.calls.prunes.length === 0);
    ok("80 % of the mirror: the floor is met (12 missing, under the cap of 20), so it prunes", r48.state === "pruned" && r48.removed.length === 12, `${r48.state} ${r48.removed.length}`);
  }
  {
    const f = fake({ list: async () => { throw new Error("connect ECONNRESET"); } });
    const r = await dc.runDeletionCheck(f.deps);
    ok("a read error: failed, nothing pruned, nothing else asked for", r.state === "failed" && f.calls.prunes.length === 0 && f.calls.mirrorRows.length === 0 && /ECONNRESET/.test(r.reason ?? ""));
  }
  {
    const f = fake({ counterSeq: [new Error("connect ECONNREFUSED")] });
    const r = await dc.runDeletionCheck(f.deps);
    ok("the counter read failing: failed, the list is never read", r.state === "failed" && f.calls.list === 0 && f.calls.prunes.length === 0);
  }
  {
    const f = fake({ list: [] });
    const r = await dc.runDeletionCheck(f.deps);
    ok("an empty list is a bad read, never 'everything was deleted'", r.state === "refused" && f.calls.prunes.length === 0 && /empty/.test(r.reason ?? ""));
  }
  {
    const rows = mkRows(); const list = tallyListOf(rows); list[5] = { ...list[5], k: "" };
    const f = fake({ rows, list });
    const r = await dc.runDeletionCheck(f.deps);
    ok("a voucher with no GUID in Tally's list: the list is not trusted, nothing pruned", r.state === "refused" && f.calls.prunes.length === 0);
  }
  {
    const rows = mkRows(); const list = tallyListOf(rows).map((v) => ({ ...v, d: null }));
    const f = fake({ rows, list });
    const r = await dc.runDeletionCheck(f.deps);
    ok("a list with no readable date: no window, refused", r.state === "refused" && f.calls.prunes.length === 0);
  }
  {
    // 21 gone: above the cap
    const rows = mkRows(150); const gone = midGone(rows, 21);
    const f = fake({ rows, gone });
    const r = await dc.runDeletionCheck(f.deps);
    ok("21 gone (above the cap of 20): refused loudly, nothing pruned", r.state === "refused" && f.calls.prunes.length === 0 && /limit of 20/.test(r.reason ?? "") && f.logs.some((l) => /REFUSED/.test(l)), `${r.state} ${r.reason}`);
    const f20 = fake({ rows, gone: midGone(rows, 20) });   // 150 vouchers: 20 gone is 13 %, so only the cap decides
    const r20 = await dc.runDeletionCheck(f20.deps);
    ok("exactly 20 gone: allowed", r20.state === "pruned" && r20.removed.length === 20);
    const fc = fake({ rows, gone: midGone(rows, 5) });
    const rc = await dc.runDeletionCheck(fc.deps, { ...OPTS, cap: 4 });
    ok("the cap is the option's: 5 gone against a cap of 4 is refused", rc.state === "refused" && fc.calls.prunes.length === 0);
  }
  {
    const f = fake({ gone: GONE2, counterSeq: [{ vouchers: 500, name: "ZZ OTHER CO" }] });
    const r = await dc.runDeletionCheck(f.deps);
    ok("the counter reply names another company at the start: refused, no list read", r.state === "refused" && f.calls.list === 0 && f.calls.prunes.length === 0 && /another company/.test(r.reason ?? ""));
    const f2 = fake({ gone: GONE2, counterSeq: [{ vouchers: 500, name: CO }, { vouchers: 500, name: "ZZ OTHER CO" }] });
    const r2 = await dc.runDeletionCheck(f2.deps);
    ok("another company after the list read (a switch while it ran): refused, nothing pruned", r2.state === "refused" && f2.calls.prunes.length === 0);
    const f3 = fake({ gone: GONE2, counterSeq: [{ vouchers: 500, name: ` ${CO.toLowerCase()} ` }, { vouchers: 500, name: CO }] });
    const r3 = await dc.runDeletionCheck(f3.deps);
    ok("the same name with other case and spaces is the same company", r3.state === "pruned");
    const f4 = fake({ gone: GONE2, counterSeq: [{ vouchers: null, name: CO }] });
    const r4 = await dc.runDeletionCheck(f4.deps);
    ok("a counter reply with no counter: failed, nothing pruned", r4.state === "failed" && f4.calls.prunes.length === 0);
  }
  {
    const f = fake({ gone: GONE2, counterSeq: [{ vouchers: 500, name: CO }, { vouchers: 501, name: CO }] });
    const r = await dc.runDeletionCheck(f.deps);
    ok("Tally's counter moved while the lists were compared: deferred, nothing pruned", r.state === "deferred" && f.calls.prunes.length === 0);
  }
  {
    // 1-Dec-2026: a delete moves the counter by 2. A move alone must not hold the run back for ever: a missing voucher whose AlterID is at or below the first look was already there.
    const f = fake({ gone: GONE2, counterSeq: [{ vouchers: 5000, name: CO }, { vouchers: 5002, name: CO }] });   // mirror AlterIDs are 1000 + n, all below 5000
    const r = await dc.runDeletionCheck(f.deps);
    ok("the counter moved by 2 (a delete) and every missing voucher was already there at the first look: pruned, not deferred", r.state === "pruned" && r.removed.join() === GONE2.join() && f.calls.prunes.length === 1, `${r.state} ${r.reason ?? ""}`);
    ok("and it says why it did not wait", f.logs.some((l) => /moved \(5000 to 5002\).*not a reason to wait/.test(l)));
    const g = fake({ gone: GONE2, counterSeq: [{ vouchers: 1010, name: CO }, { vouchers: 1011, name: CO }] });   // gid(25) has AlterID 1025 > 1010: it could be newer than the list
    const rg = await dc.runDeletionCheck(g.deps);
    ok("the counter moved and one missing voucher is newer than the first look (a create could look like this): deferred, nothing pruned", rg.state === "deferred" && g.calls.prunes.length === 0, `${rg.state}`);
    const h = fake({ gone: GONE2, counterSeq: [{ vouchers: 5000, name: CO }, { vouchers: 4998, name: CO }] });
    const rh = await dc.runDeletionCheck(h.deps);
    ok("a counter that went BACKWARDS is never explained: deferred, nothing pruned", rh.state === "deferred" && h.calls.prunes.length === 0 && h.calls.details.length === 0);
    const noAlter = mkRows().map((x) => ({ ...x, alter_id: null as any }));
    const k = fake({ rows: noAlter, gone: GONE2, counterSeq: [{ vouchers: 5000, name: CO }, { vouchers: 5002, name: CO }] });
    const rk = await dc.runDeletionCheck(k.deps);
    ok("a mirror row with no AlterID cannot be placed before the first look: a move defers", rk.state === "deferred" && k.calls.prunes.length === 0);
    const zero = mkRows().map((x) => ({ ...x, alter_id: 0 }));
    const kz = fake({ rows: zero, gone: GONE2, counterSeq: [{ vouchers: 5000, name: CO }, { vouchers: 5002, name: CO }] });
    const rz = await dc.runDeletionCheck(kz.deps);
    ok("a mirror row with an AlterID of 0 means not known, like null: a move defers and nothing is pruned", rz.state === "deferred" && kz.calls.prunes.length === 0, `${rz.state}`);
    const neg = mkRows().map((x) => ({ ...x, alter_id: -3 }));
    const kn = fake({ rows: neg, gone: GONE2, counterSeq: [{ vouchers: 5000, name: CO }, { vouchers: 5002, name: CO }] });
    ok("and a negative one is the same", (await dc.runDeletionCheck(kn.deps)).state === "deferred" && kn.calls.prunes.length === 0);
    const oneZero = mkRows().map((x) => (x.guid === GONE2[0] ? { ...x, alter_id: 0 } : x));
    const k1 = fake({ rows: oneZero, gone: GONE2, counterSeq: [{ vouchers: 5000, name: CO }, { vouchers: 5002, name: CO }] });
    ok("one missing voucher with an AlterID of 0 among otherwise old ones holds the whole run back", (await dc.runDeletionCheck(k1.deps)).state === "deferred" && k1.calls.prunes.length === 0);
    const still = fake({ gone: GONE2, counterSeq: [{ vouchers: 5000, name: CO }, { vouchers: 5000, name: CO }] });
    ok("(control) a counter that did not move prunes as before", (await dc.runDeletionCheck(still.deps)).state === "pruned");
  }
  {
    const f = fake({ gone: GONE2, mirrorNull: true });
    ok("the mirror's rows unreadable: failed, nothing pruned", (await dc.runDeletionCheck(f.deps)).state === "failed" && f.calls.prunes.length === 0);
    const g = fake({ gone: GONE2, detailsNull: true });
    ok("the missing vouchers cannot be named: failed, nothing pruned", (await dc.runDeletionCheck(g.deps)).state === "failed" && g.calls.prunes.length === 0);
    const h = fake({ gone: GONE2, dropFromDetails: [gid(25)] });
    ok("one of the two has no row to name it from: refused, nothing pruned (not even the other)", (await dc.runDeletionCheck(h.deps)).state === "refused" && h.calls.prunes.length === 0);
  }
  {
    const f = fake({ company: null });
    const r = await dc.runDeletionCheck(f.deps);
    ok("no company loaded: skipped, no Tally read at all", r.state === "skipped" && f.calls.counters === 0 && f.calls.list === 0);
  }
  {
    // mirror rows outside the dates Tally's list covers are never touched, even though Tally's list does not hold them
    const rows = mkRows().concat(Array.from({ length: 5 }, (_, i) => ({ ...mkRows()[0], guid: oldGid(i), date: "2026-03-15", voucher_number: `old${i}` })));
    const f = fake({ rows, list: tallyListOf(mkRows(), GONE2) });
    const r = await dc.runDeletionCheck(f.deps);
    ok("five old mirror rows from March (outside Tally's list dates): not compared, not pruned; only the two gone ones are", r.state === "pruned" && r.removed.join() === GONE2.join() && r.mirrored === 60, `${r.removed.join()} / ${r.mirrored}`);
  }
  {
    const f = fake({ gone: GONE2, removed: (rs) => [rs[0].guid], held: [{ day: "2026-11-03", guids: [gid(25)], why: "the mass-deletion guard refused it" }] });
    const r = await dc.runDeletionCheck(f.deps);
    ok("when the prune holds one back: one is reported removed, one HELD with the reason, and the held one gets no deleted line", r.removed.length === 1 && r.held.length === 1 && r.lines.length === 1 && f.logs.some((l) => /HELD/.test(l)));
  }
  {
    const f = fake({ gone: GONE2, removed: () => [], held: [{ day: "2026-11-01", guids: [gid(3)], why: "guard" }, { day: "2026-11-03", guids: [gid(25)], why: "guard" }] });
    const r = await dc.runDeletionCheck(f.deps);
    ok("when the prune holds everything back: refused with the reason, nothing removed", r.state === "refused" && r.removed.length === 0 && /guard/.test(r.reason ?? ""));
  }

  // ═══ 3. The whole real path ═════════════════════════════════════════════════════
  section("3. THE REAL PATH: THE MIRROR'S OWN LIST READ, THE COUNTER READ, SupabaseSync AGAINST AN IN-MEMORY DATABASE");

  class FakeDb {
    vouchers: Row[];
    signals: any[] = []; events: any[] = []; rpcs: any[] = []; cleanups = 0; inserts: string[] = []; deletesDirect = 0; failReads = false;
    /** A writer that gets in between the prune's read of the day and its delete (finding 1): runs once, just before the delete is applied. */
    beforeDelete: (() => void) | null = null;
    constructor(rows: Row[]) { this.vouchers = rows.map((r) => ({ ...r })); }
    from(table: string): any {
      const db = this;
      if (table === "tally_vouchers") {
        const filters: Array<(r: any) => boolean> = []; let cols = "*"; let rng: [number, number] | null = null;
        const q: any = {
          select(c: string) { cols = c; return q; },
          eq(c: string, v: unknown) { filters.push((r) => r[c] === v); return q; },
          gte(c: string, v: string) { filters.push((r) => String(r[c]) >= v); return q; },
          lte(c: string, v: string) { filters.push((r) => String(r[c]) <= v); return q; },
          in(c: string, vs: unknown[]) { filters.push((r) => vs.includes(r[c])); return q; },
          order() { return q; },
          range(a: number, b: number) { rng = [a, b]; return q; },
          delete() { db.deletesDirect++; return q; },
          then(res: (v: any) => any, rej?: (e: any) => any) {
            if (db.failReads) return Promise.resolve({ data: null, error: { message: "boom" } }).then(res, rej);
            let out = db.vouchers.filter((r) => filters.every((f) => f(r)));
            if (rng) out = out.slice(rng[0], rng[1] + 1);
            const names = cols.split(",").map((s) => s.trim());
            const data = names[0] === "*" ? out : out.map((r: any) => Object.fromEntries(names.map((n) => [n, r[n]])));
            return Promise.resolve({ data, error: null }).then(res, rej);
          },
        };
        return q;
      }
      return {
        insert: async (rows: any[]) => { db.inserts.push(table); if (table === "mirror_change_signal") db.signals.push(...rows); else if (table === "erp_tally_change_events") db.events.push(...rows); return { error: null }; },
      };
    }
    // migration 047's own rules
    async rpc(name: string, a: any): Promise<{ data: any; error: any }> {
      this.rpcs.push({ name, a });
      if (name === "delete_voucher_orphans_for_days" && this.beforeDelete) { const h = this.beforeDelete; this.beforeDelete = null; h(); }
      if (name === "cleanup_orphan_voucher_entries") { this.cleanups++; return { data: 0, error: null }; }
      if (name !== "delete_voucher_orphans_for_days") return { data: null, error: { message: `fake database: unexpected rpc ${name}` } };
      const days: string[] = a.p_days, valid: string[] = a.p_valid_guids ?? [];
      const existing = this.vouchers.filter((v) => v.company === a.p_company && days.includes(v.date));
      if (existing.length === 0) return { data: 0, error: null };
      if (!a.p_force && valid.length === 0) return { data: -1, error: null };
      const would = existing.filter((v) => !valid.includes(v.guid));
      const pct = (would.length / existing.length) * 100;
      const cap = days.length === 1 ? 20 : 40;
      if (!a.p_force && pct > cap) return { data: -1, error: null };
      const dead = new Set(would.map((v) => v.guid));
      this.vouchers = this.vouchers.filter((v) => !(v.company === a.p_company && dead.has(v.guid) && days.includes(v.date)));
      return { data: would.length, error: null };
    }
  }

  const xmlEsc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const COMPANY_REPLY = (vch: number, name = CO) => `<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION><COMPANY NAME="${xmlEsc(name)}"><NAME TYPE="String">${xmlEsc(name)}</NAME><ALTVCHID TYPE="Number">${vch}</ALTVCHID></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>`;
  const LIST_REPLY = (rows: Row[]) => "<ENVELOPE>\r\n <HEADER>\r\n  <VERSION>1</VERSION>\r\n  <STATUS>1</STATUS>\r\n </HEADER>\r\n <BODY>\r\n  <DESC>\r\n   <CMPINFO>\r\n    <COMPANY>0</COMPANY>\r\n    <VOUCHERTYPE>38</VOUCHERTYPE>\r\n   </CMPINFO>\r\n  </DESC>\r\n  <DATA>\r\n   <COLLECTION>\r\n"
    + rows.map((r) => `    <VOUCHER REMOTEID="${r.guid}" VCHKEY="${r.guid.slice(0, 36)}-0000b4c2:00000008" VCHTYPE="${xmlEsc(r.voucher_type)}" OBJVIEW="Invoice Voucher View">\r\n     <DATE TYPE="Date">${r.date.replace(/-/g, "")}</DATE>\r\n     <GUID>${r.guid}</GUID>\r\n     <VOUCHERTYPENAME>${xmlEsc(r.voucher_type)}</VOUCHERTYPENAME>\r\n     <ALTERID TYPE="Number"> ${r.alter_id}</ALTERID>\r\n    </VOUCHER>\r\n`).join("")
    + "   </COLLECTION>\r\n  </DATA>\r\n </BODY>\r\n</ENVELOPE>";
  interface TallyState { rows: Row[]; vch: number; name: string; sent: string[]; failList: boolean; bumpOnList: boolean; bumpBy?: number }
  const installTally = (st: TallyState) => tallyMock.installMock(async (_u, xml) => {
    st.sent.push(xml);
    const id = /<ID>([^<]*)<\/ID>/.exec(xml)?.[1];
    if (id === "MkAlterId") return COMPANY_REPLY(st.vch, st.name);
    if (id === "MKCP_Changed_Voucher") {
      if (st.failList) throw new Error("connect ECONNRESET");
      if (st.bumpOnList) st.vch += st.bumpBy ?? 1;
      return LIST_REPLY(st.rows);
    }
    throw new Error(`the fake Tally was sent something it does not know: ${id}`);
  });
  const newSync = (db: FakeDb) => { const s = new supa.SupabaseSync(); (s as any).client = db; return s; };

  quiet();
  {
    const all = mkRows();
    const old = Array.from({ length: 5 }, (_, i) => ({ ...all[0], guid: oldGid(i), date: "2026-03-15", voucher_number: `old${i}` }));
    const db = new FakeDb([...all, ...old]);
    const before = JSON.stringify(db.vouchers.filter((v) => !GONE2.includes(v.guid)));
    const st: TallyState = { rows: all.filter((r) => !GONE2.includes(r.guid)), vch: 700, name: CO, sent: [], failList: false, bumpOnList: false };
    installTally(st);
    const sync = newSync(db);
    const deps = dc.realDeletionDeps(URL, sync, () => CO, () => {});
    const r = await dc.runDeletionCheck(deps);
    loud();
    ok("the real path: two vouchers deleted in Tally leave the mirror, named", r.state === "pruned" && r.removed.join() === GONE2.join() && r.lines.join("|") === "Payment 3/26-27 deleted in Tally|Payment 25/26-27 deleted in Tally", `${r.state} ${r.reason ?? ""} ${r.lines.join("|")}`);
    ok("the mirror lost exactly those two rows", db.vouchers.length === 65 - 2 && GONE2.every((g) => !db.vouchers.some((v) => v.guid === g)));
    ok("every other row is untouched, field for field (including the five old March rows Tally's list does not cover)", JSON.stringify(db.vouchers) === before);
    const pr = db.rpcs.filter((x) => x.name === "delete_voucher_orphans_for_days");
    ok("through the existing per-day prune, one day at a time (two days, two calls), never a range or a table delete", pr.length === 2 && pr.every((x) => x.a.p_days.length === 1) && db.deletesDirect === 0 && !db.rpcs.some((x) => /range|delete_orphans/.test(x.name)));
    ok("the force flag is never set (the mass-deletion guard stands)", pr.every((x) => x.a.p_force === false));
    ok("each call's valid list is the mirror's own GUIDs of that day minus the named one (9 of 10), so the database can delete nothing else",
      pr.every((x) => x.a.p_valid_guids.length === 9 && !x.a.p_valid_guids.some((g: string) => GONE2.includes(g))) && pr.map((x) => x.a.p_days[0]).join() === "2026-11-01,2026-11-03");
    ok("delete signals, after the commit: two, op delete, tally_vouchers, pk = the GUID, version = its AlterID", db.signals.length === 2 && db.signals.every((s) => s.op === "delete" && s.table_name === "tally_vouchers" && s.company === CO) && db.signals.map((s) => s.pk).join() === GONE2.join() && db.signals[0].version === 1003, JSON.stringify(db.signals[0]));
    ok("two change-list lines (op deleted) with type, number, date, party and the old total, for the Activity page", db.events.length === 2 && db.events.every((e) => e.op === "deleted")
      && db.events[0].voucher_type === "Payment" && db.events[0].voucher_number === "3/26-27" && db.events[0].voucher_date === "2026-11-01" && db.events[0].party === "ZZ TEST PARTY 3" && db.events[0].total_before === 300, JSON.stringify(db.events[0]));
    ok("the orphan child rows are cleaned once", db.cleanups === 1);
    ok("no sync-history row was written (it would make every open browser reload everything)", !db.inserts.includes("tally_sync_history"));

    // the requests that went to Tally
    const ids = st.sent.map((x) => /<ID>([^<]*)<\/ID>/.exec(x)?.[1]);
    ok("Tally was sent exactly: counter, voucher list, counter", ids.join() === "MkAlterId,MKCP_Changed_Voucher,MkAlterId", ids.join());
    const expected = xmlBuilder.buildChangedVoucherXml(erpMirror.ERP_MIRROR_MARK_DEF, CO, 0);
    ok("the list request is the ERP mirror's mark read, byte for byte (a request Tally has always answered)", st.sent[1] === expected);
    ok("it names only Guid, Date, AlterID, VoucherTypeName: no entry blocks, no wildcard", [...st.sent[1].matchAll(/<NATIVEMETHOD>([^<]*)<\/NATIVEMETHOD>/g)].map((m) => m[1]).sort().join() === "AlterID,Date,Guid,VoucherTypeName" && !/\*|ENTRIES/i.test(st.sent[1]));
    ok("its AlterID filter is escaped (an unescaped > silently returns zero rows)", /\$AlterID &gt; 0</.test(st.sent[1]) && !/\$AlterID > /.test(st.sent[1]));
    ok("and no write was sent", st.sent.every((x) => /<TALLYREQUEST>Export/.test(x)));
    tallyMock.uninstallMock();
    quiet();

    // same Tally, run again: nothing left to find
    installTally({ ...st, sent: [] });
    const r2 = await dc.runDeletionCheck(deps);
    loud();
    ok("run again: nothing missing, nothing touched", r2.state === "ok" && db.vouchers.length === 63 && db.signals.length === 2);
    tallyMock.uninstallMock();
    quiet();
  }
  {
    // the guard: three on one day of ten (30 %) is over the 20 % a single day may lose; it is held, not forced
    const all = mkRows(); const three = [gid(1), gid(2), gid(3)];
    const db = new FakeDb(all); const before = JSON.stringify(db.vouchers);
    installTally({ rows: all.filter((r) => !three.includes(r.guid)), vch: 9, name: CO, sent: [], failList: false, bumpOnList: false });
    const r = await dc.runDeletionCheck(dc.realDeletionDeps(URL, newSync(db), () => CO, () => {}));
    loud();
    ok("three gone from one day of ten: the mass-deletion guard refuses, so the check reports it HELD and removes nothing", r.state === "refused" && r.removed.length === 0 && r.held.length === 1 && r.held[0].guids.length === 3 && /guard/.test(r.held[0].why) && JSON.stringify(db.vouchers) === before, `${r.state} ${JSON.stringify(r.held)}`);
    ok("no signal and no change-list line for what was not removed", db.signals.length === 0 && db.events.length === 0);
    quiet();
    // two on one day of ten (20 %) is allowed
    const db2 = new FakeDb(all);
    installTally({ rows: all.filter((r) => ![gid(1), gid(2)].includes(r.guid)), vch: 9, name: CO, sent: [], failList: false, bumpOnList: false });
    const r2 = await dc.runDeletionCheck(dc.realDeletionDeps(URL, newSync(db2), () => CO, () => {}));
    loud();
    ok("two gone from the same day of ten (20 %, at the guard's limit): both go, one call", r2.state === "pruned" && r2.removed.length === 2 && db2.rpcs.filter((x) => x.name === "delete_voucher_orphans_for_days").length === 1);
    quiet();
  }
  {
    const all = mkRows(); const db = new FakeDb(all); const before = JSON.stringify(db.vouchers);
    const sync = newSync(db);
    const deps = dc.realDeletionDeps(URL, sync, () => CO, () => {});
    // a read error on the list
    installTally({ rows: all, vch: 9, name: CO, sent: [], failList: true, bumpOnList: false });
    const e = await dc.runDeletionCheck(deps);
    // Tally answers for another company
    installTally({ rows: all.slice(0, 3), vch: 9, name: "ZZ OTHER CO", sent: [], failList: false, bumpOnList: false });
    const o = await dc.runDeletionCheck(deps);
    // a short list (a reply cut short)
    installTally({ rows: spread(all, 30), vch: 9, name: CO, sent: [], failList: false, bumpOnList: false });
    const s = await dc.runDeletionCheck(deps);
    // an empty collection
    installTally({ rows: [], vch: 9, name: CO, sent: [], failList: false, bumpOnList: false });
    const em = await dc.runDeletionCheck(deps);
    // counter moves during the list read
    installTally({ rows: all.slice(2), vch: 9, name: CO, sent: [], failList: false, bumpOnList: true });
    const m = await dc.runDeletionCheck(deps);
    // the mirror cannot be read
    installTally({ rows: all.slice(2), vch: 9, name: CO, sent: [], failList: false, bumpOnList: false });
    db.failReads = true;
    const mr = await dc.runDeletionCheck(deps);
    db.failReads = false;
    loud();
    ok("real path, a Tally read error: failed", e.state === "failed");
    ok("real path, Tally answering for another company: refused", o.state === "refused");
    ok("real path, a short list: refused", s.state === "refused");
    ok("real path, an empty list: refused", em.state === "refused");
    ok("real path, the counter moving during the read: deferred", m.state === "deferred");
    ok("real path, an unreadable mirror: failed", mr.state === "failed");
    ok("after all of those the mirror is exactly as it was, and no signal or change-list line went out", JSON.stringify(db.vouchers) === before && db.signals.length === 0 && db.events.length === 0 && db.rpcs.length === 0);
    tallyMock.uninstallMock();
    quiet();
  }
  {
    // a DELETE moves the counter by 2 while the lists are compared (the counter is above every mirror AlterID): the run is not held back for it
    const all = mkRows();
    const db = new FakeDb(all);
    installTally({ rows: all.filter((r) => !GONE2.includes(r.guid)), vch: 5000, name: CO, sent: [], failList: false, bumpOnList: true, bumpBy: 2 });
    const dm = await dc.runDeletionCheck(dc.realDeletionDeps(URL, newSync(db), () => CO, () => {}));
    tallyMock.uninstallMock();
    loud();
    ok("real path, a delete that moves the counter by 2 during the read (every missing voucher older than the first look): pruned, not deferred", dm.state === "pruned" && dm.removed.join() === GONE2.join(), `${dm.state} ${dm.reason ?? ""}`);
    ok("and the mirror lost exactly those two rows", db.vouchers.length === 60 - 2 && GONE2.every((g) => !db.vouchers.some((v) => v.guid === g)));
    quiet();
  }
  loud();

  // ═══ 4. The scheduler ═══════════════════════════════════════════════════════════
  section("4. THE SCHEDULER (fake clock)");
  const checker = (o: { busy?: () => boolean; active?: () => boolean; states?: any[]; clock?: Clock; opts?: Partial<typeof OPTS> } = {}) => {
    const clock = o.clock ?? new Clock();
    const runs: number[] = []; const logs: string[] = [];
    const states = o.states ?? [];
    let inFlight = 0, maxInFlight = 0, gate: (() => void) | null = null, hold = false;
    const c = new dc.DeletionChecker({
      run: async () => {
        inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); runs.push(clock.t);
        if (hold) await new Promise<void>((r) => { gate = r; });
        inFlight--;
        const s = states[Math.min(runs.length - 1, states.length - 1)] ?? "ok";
        return { state: s, reason: s === "ok" ? null : "scripted", listed: 0, mirrored: 0, missing: 0, lines: [], removed: s === "pruned" ? ["g"] : [], held: [], wouldRemove: [], byType: {}, collateral: [], reread: [], skippedNonGuid: 0 };
      },
      busy: o.busy ?? (() => false), active: o.active, log: (l) => logs.push(l), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    /* The timer and gap tests below check the mechanism at the old 5-minute and 60 s settings; the defaults themselves (30 minutes, 10 minutes since
       5-Dec-2026) are checked at the top. */
    }, { ...OPTS, intervalMs: 300_000, minGapMs: 60_000, ...(o.opts ?? {}) });
    return { c, clock, runs, logs, maxInFlight: () => maxInFlight, hold: (h: boolean) => { hold = h; }, release: () => { gate?.(); gate = null; } };
  };
  {
    const r = checker(); r.c.start();
    r.c.request("scan"); await flush();
    ok("after a counter-triggered scan: one run, at once", r.runs.length === 1 && r.c.status.lastState === "ok");
    r.c.request("scan"); await flush();
    ok("a second scan 0 s later: held back by the minimum gap, not run twice back to back", r.runs.length === 1);
    await r.clock.advance(65_000);
    ok("it runs after the gap (60 s)", r.runs.length === 2, `${r.runs.length}`);
    r.c.stop();
  }
  {
    const r = checker({ busy: () => true }); r.c.start();
    r.c.request("scan"); await r.clock.advance(60_000);
    ok("busy (a push, a person's sync, a mirror run or a scan holds Tally): no run, however long", r.runs.length === 0 && r.c.status.skippedBusy > 5);
    r.c.stop();
    let b = true;
    const r2 = checker({ busy: () => b }); r2.c.start();
    r2.c.request("scan"); await r2.clock.advance(30_000);
    b = false; await r2.clock.advance(6_000);
    ok("the flag clears: the wanted run happens, once", r2.runs.length === 1);
    r2.c.stop();
  }
  {
    const r = checker(); r.hold(true); r.c.start();
    r.c.request("scan"); await flush();
    r.c.request("nightly"); r.c.request("scan"); await flush();
    ok("one at a time: requests while a run is in flight do not start a second", r.runs.length === 1 && r.maxInFlight() === 1);
    r.hold(false); r.release(); await flush(); await r.clock.advance(30_000);
    ok("and the request that arrived meanwhile is served after it", r.runs.length === 2 && r.maxInFlight() === 1);
    r.c.stop();
  }
  {
    // the timer: office hours only
    const r = checker(); r.c.start();            // clock starts 11:30 India
    await r.clock.advance(5 * 60_000 + 1000);
    ok("11:30 India time (office hours): the 5-minute timer asks for a run", r.runs.length === 1, `${r.runs.length}`);
    await r.clock.advance(12 * 60_000);
    ok("and then about every 5 minutes (3 more in the next 12)", r.runs.length >= 3 && r.runs.length <= 4, `${r.runs.length}`);
    r.c.stop();
    const night = new Clock(); night.t = Date.UTC(2026, 10, 12, 17, 0, 0);     // 22:30 India
    const n = checker({ clock: night }); n.c.start();
    await night.advance(60 * 60_000);
    ok("22:30 India time: the timer asks for nothing for an hour", n.runs.length === 0);
    n.c.request("nightly"); await flush();
    ok("but the nightly request runs at any hour", n.runs.length === 1);
    n.c.stop();
    const edge = new Clock(); edge.t = Date.UTC(2026, 10, 12, 15, 20, 0);       // 20:50 India: 21:00 is 10 minutes away
    const ed = checker({ clock: edge }); ed.c.start();
    await edge.advance(5 * 60_000 + 1000);
    const atEdge = ed.runs.length;
    await edge.advance(10 * 60_000);
    ok("at 20:55 the timer still runs; after 21:00 it stops", atEdge === 1 && ed.runs.length === 1, `${atEdge} then ${ed.runs.length}`);
    ed.c.stop();
  }
  {
    // a run after a scan counts as the last run: the timer does not add another straight away
    const r = checker(); r.c.start();
    await r.clock.advance(4 * 60_000); r.c.request("scan"); await flush();
    const n0 = r.runs.length;
    await r.clock.advance(2 * 60_000);
    ok("a run made after a scan 4 minutes in: the timer at 5 minutes does not add another", n0 === 1 && r.runs.length === 1, `${n0} then ${r.runs.length}`);
    r.c.stop();
  }
  {
    // refusal cools down; nightly ignores it
    const r = checker({ states: ["refused", "ok"] }); r.c.start();
    r.c.request("scan"); await flush(); await r.clock.advance(60_000);
    r.c.request("scan"); await flush(); await r.clock.advance(60_000);
    ok("after a refusal an automatic run waits out the cool-down (10 minutes), it does not hammer Tally with the same bad read", r.runs.length === 1 && r.c.status.refusals === 1);
    r.c.request("nightly"); await flush();
    ok("the nightly request is never held by it", r.runs.length === 2);
    r.c.stop();
  }
  {
    // a moved counter is retried soon, a few times, then left for the timer
    const r = checker({ states: ["deferred", "deferred", "ok"] }); r.c.start();
    r.c.request("scan"); await flush(); await r.clock.advance(60_000);
    ok("a run deferred because the counter moved is tried again within seconds, until it works", r.runs.length === 3 && r.c.status.lastState === "ok", `${r.runs.length}`);
    r.c.stop();
    const r2 = checker({ states: ["deferred"] }); r2.c.start();
    r2.c.request("scan"); await flush(); await r2.clock.advance(10 * 60_000);
    ok("never deferring forever: 1 run plus 6 retries, then it waits for the timer", r2.runs.length >= 7 && r2.runs.length <= 9, `${r2.runs.length}`);
    r2.c.stop();
  }
  {
    // P2.1 push hold: the checker's run is background work (it waits while a push holds Tally), and the real wiring asks the push flag too
    let bg: boolean | null = null; let heldCtx: boolean | null = null;
    const holdWas = process.env.PUSH_HOLD; process.env.PUSH_HOLD = "on";   // the background mark exists only while PUSH_HOLD is on (it is off by default)
    const bgc = new dc.DeletionChecker({
      run: async () => { const c = busy.tallyCtx(); bg = !!c?.background; heldCtx = !!c?.hold; return { state: "ok", reason: null, listed: 0, mirrored: 0, missing: 0, lines: [], removed: [], held: [], wouldRemove: [], byType: {}, collateral: [], reread: [], skippedNonGuid: 0 } as any; },
      busy: () => false, now: () => new Date(), setTimer: () => 0, clearTimer: () => {}, log: () => {},
    }, OPTS);
    bgc.start(); bgc.request("scan"); await flush(); bgc.stop();
    process.env.PUSH_HOLD = holdWas ?? "off";
    const idx = readFileSync(join(here, "..", "src", "index.ts"), "utf8");
    loud();
    ok("the deletion check runs as background work, never inside a push's hold", bg === true && heldCtx === false, `bg=${bg} hold=${heldCtx}`);
    ok("index.ts: its busy flag includes a push being held", /new DeletionChecker\(\{[\s\S]{0,500}busy: \(\) => isTallyBusy\(\) \|\| isPushHeld\(\)/.test(idx));
    ok("its counter reads use the shared 30 s timeout (no shorter one of its own)", /counters: \(co\) => readCounters\(tallyUrl, co\)\)?,/.test(readFileSync(join(here, "..", "src", "services", "deletionCheck.ts"), "utf8")) && (await import("../src/services/tallyCounters.js")).COUNTER_READ_TIMEOUT_MS === 30_000);
    quiet();
  }
  {
    const r = checker({ active: () => false }); r.c.start();
    r.c.request("scan"); await r.clock.advance(10 * 60_000);
    ok("nothing listening (no company, no database): no run", r.runs.length === 0);
    r.c.stop();
    const s = checker(); s.c.request("scan"); await flush();
    ok("never started (the flag is off): a request does nothing", s.runs.length === 0 && !s.c.status.running);
    const t = checker(); t.c.start(); t.c.stop(); t.c.request("nightly"); await t.clock.advance(10 * 60_000);
    ok("stopped: no run, no timer left", t.runs.length === 0 && t.clock.timers.length === 0);
  }
  {
    const r = checker({ states: ["pruned"] }); r.c.start();
    r.c.request("scan"); await flush();
    ok("the status counts what was removed", r.c.status.removed === 1 && r.c.status.runs === 1 && r.c.status.lastRunAt !== null);
    r.c.stop();
  }

  // ═══ 5. The hook in the real RealtimeSync ════════════════════════════════════════
  section("5. THE HOOK IN THE REAL OLD MIRROR LOOP");
  {
    const mkRt = (whatChanged: () => Promise<any>) => {
      const orch = { syncChangedVouchers: async () => ({ tallymessage: [] }), syncMastersOnly: async () => ({ success: true }) } as never;
      const rt: any = new rtMod.RealtimeSync(URL, orch, null, { tickMs: 30_000, safetyMs: 1e12 });
      rt.company = CO; rt.cursor = { masterId: 1, transactionId: 1, fetchedAt: "x" }; rt.timer = {};
      rt.detector = { mastersChangedSince: async () => false, whatChanged, updateSnapshot: () => {}, fetchCurrentAlterIds: async () => ({ masterId: 1, transactionId: 1 }) };
      return rt;
    };
    const none = async () => ({ vouchers: { count: 0, maxAlterId: 1, voucherNumbers: [] } });
    quiet();
    {
      const rt = mkRt(none); let told = 0; rt.setScanListener(() => { told++; });
      rt.setWatched(true); await rt.tick();           // watched, nothing asked for: nothing scanned, nobody told
      const idle = told;
      rt.nudge("vouchers"); await flush();
      loud();
      ok("watched: a nudge (a counter move) runs one scan and then tells the deletion check", idle === 0 && told === 1 && rt.getStatus().voucherChecksBy.trigger === 1, `${idle} then ${told}`);
      quiet();
      rt.nudge("masters"); await flush();
      loud();
      ok("a masters-only nudge is not a voucher scan: nobody told", told === 1);
      quiet();
    }
    {
      const rt = mkRt(none); let told = 0; rt.setScanListener(() => { told++; });
      rt.nudge("vouchers"); await rt.tick(); await flush();
      loud();
      ok("timed mode (the watcher off): the hook is never called", told === 0);
      quiet();
    }
    {
      const rt = mkRt(async () => { throw new Error("tally down"); }); let told = 0; rt.setScanListener(() => { told++; });
      rt.setWatched(true); rt.nudge("vouchers"); await flush();
      loud();
      ok("a scan that failed: nobody told", told === 0 && /tally down/.test(rt.getStatus().lastError ?? ""));
      quiet();
    }
    {
      const rt = mkRt(none); rt.setScanListener(() => { throw new Error("listener bug"); });
      rt.setWatched(true); rt.nudge("vouchers"); await flush();
      loud();
      ok("a listener that throws never breaks the loop", rt.getStatus().lastError === null);
      quiet();
    }
    loud();
  }

  // ═══ 6. The request ═════════════════════════════════════════════════════════════
  section("6. THE REQUEST: NONE OF ITS OWN");
  {
    const src = readFileSync(join(here, "..", "src", "services", "deletionCheck.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    ok("deletionCheck.ts writes no Tally request of its own (no envelope, no collection, no tallyPost)", !/<ENVELOPE>|<NATIVEMETHOD>|<COLLECTION|tallyPost\(/.test(src));
    ok("it reads the list through the neutral readVoucherList and the counter through readCounters, and does not import the ERP mirror sync", /readVoucherList\(/.test(src) && /readCounters\(/.test(src) && !/erpMirrorSync/.test(src));
    // the neutral module is read-only: one read request, built by the existing builder, and nothing that writes
    const neutral = readFileSync(join(here, "..", "src", "services", "tally", "mirrorListRead.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/^import .*$/gm, "");
    ok("tally/mirrorListRead.ts is read-only: no Import, no push, no safePush, no database client, no fetch of its own, no hand-written envelope", !/Import|safePush|voucherPusher|supabase|\.rpc\(|\.insert\(|\.upsert\(|\.update\(|\.delete\(|fetch\(|<ENVELOPE>|<NATIVEMETHOD>|ACTION=|<TALLYMESSAGE/i.test(neutral));
    ok("and its only Tally call is the one tallyPost default of the list read, with the request built by buildChangedVoucherXml", (neutral.match(/tallyPost\(/g) ?? []).length === 1 && (neutral.match(/buildChangedVoucherXml\(/g) ?? []).length === 1 && /ERP_MIRROR_MARK_DEF/.test(neutral));
    const neutralFull = readFileSync(join(here, "..", "src", "services", "tally", "mirrorListRead.ts"), "utf8");
    ok("and its imports are only the types, tallyPost, the request builder and the converter", [...neutralFull.matchAll(/^import .* from "([^"]+)";/gm)].map((m) => m[1]).sort().join() === "../../converters/convert.js,../../tally.js,../../types.js,../xmlBuilder.js");
    // the ERP mirror still gets the same answer, through the moved code
    {
      const reply = { ENVELOPE: { BODY: { DATA: { COLLECTION: { VOUCHER: [
        { GUID: "g-1", DATE: "20261101", ALTERID: "7", VOUCHERTYPENAME: "Sales" }, { GUID: "g-2", DATE: "20261103", ALTERID: "9", VOUCHERTYPENAME: "Payment" } ] } } } } };
      const viaMirror = await erpMirror.tallyMirrorReads("http://x", CO, async () => reply).highest();
      const viaNeutral = await (await import("../src/services/tally/mirrorListRead.js")).readVoucherList("http://x", CO, async () => reply);
      ok("the ERP mirror's tallyMirrorReads().highest() and the neutral readVoucherList() give the same answer, and erpMirrorSync still exports the mark definition", JSON.stringify(viaMirror) === JSON.stringify(viaNeutral) && viaNeutral.alterId === 9 && viaNeutral.count === 2 && erpMirror.ERP_MIRROR_MARK_DEF === (await import("../src/services/tally/mirrorListRead.js")).ERP_MIRROR_MARK_DEF, JSON.stringify(viaNeutral).slice(0, 120));
    }
    ok("nothing in it can write to Tally (no Import, no push)", !/Import|safePush|voucherPusher/.test(src));
    ok("the real prune passes no force flag of its own", !/p_force/.test(readFileSync(join(here, "..", "src", "services", "deletionCheck.ts"), "utf8")));
    const index = readFileSync(join(here, "..", "src", "index.ts"), "utf8");
    ok("index.ts starts it only through startDeletionCheck, which returns unless DELETION_CHECK is on or dryrun", /function startDeletionCheck\(\)[\s\S]{0,200}if \(mode === "off"\)[\s\S]{0,160}return;/.test(index));
    ok("its busy flag is the watcher's (isTallyBusy, a held push, the old mirror scan, the primary loops)", /deletion = new DeletionChecker\(\{[\s\S]{0,520}isTallyBusy\(\) \|\| isPushHeld\(\) \|\| realtime\.isBusy\(\) \|\| !!primary\?\.isBusy\(\)/.test(index));
    ok("the change watcher module's switch reads only CHANGE_WATCHER (off is off, unset is on since 4-Dec-2026)", cw.changeWatcherOn({ CHANGE_WATCHER: "off" }) === false && cw.changeWatcherOn({}) === true);
  }

  // ═══ 7. The review's findings ═══════════════════════════════════════════════════
  section("7. REVIEW FIXES: DRY RUN, GUID SHAPE, NO INHERITED FORCE, A WRITER DURING THE PRUNE, THE HELD FLAG, REAL SHAPES");
  const sink = (): { lines: string[]; log: (l: string) => void } => { const lines: string[] = []; return { lines, log: (l) => { lines.push(l); } }; };
  const tallyOf = (rows: Row[], extra: Partial<TallyState> = {}): TallyState => ({ rows, vch: 9, name: CO, sent: [], failList: false, bumpOnList: false, ...extra });

  // 5. dry run
  ok("DELETION_CHECK modes: off is off; `dryrun` is a dry run; unset, empty, on and anything else are on", dc.deletionCheckMode({ DELETION_CHECK: " Off " }) === "off" && ["", "1", "true", "dry", "enabled", " ON "].every((v) => dc.deletionCheckMode({ DELETION_CHECK: v }) === "on") && dc.deletionCheckMode({ DELETION_CHECK: "DryRun" }) === "dryrun" && dc.deletionCheckMode({}) === "on");
  ok("dryrun is not `on`: deletionCheckOn stays false for it (it never prunes)", !dc.deletionCheckOn({ DELETION_CHECK: "dryrun" }));
  {
    const f = fake({ gone: GONE2 });
    const r = await dc.runDeletionCheck(f.deps, OPTS, "dryrun");
    ok("dry run, scripted: state dryrun, the prune is never called, nothing removed", r.state === "dryrun" && f.calls.prunes.length === 0 && r.removed.length === 0 && r.lines.length === 0);
    ok("it says exactly which rows it WOULD remove, by voucher type, and logs each", r.wouldRemove.join("|") === "Payment 3/26-27 deleted in Tally|Payment 25/26-27 deleted in Tally" && r.byType.Payment === 2
      && f.logs.some((l) => /DRY RUN, nothing removed\. It WOULD remove 2 mirror row\(s\): Payment x2/.test(l)) && f.logs.some((l) => l.includes("DRY RUN would remove: Payment 3/26-27 deleted in Tally (2026-11-01, ZZ TEST PARTY 3)")), f.logs.join(" || "));
    const g = fake({ gone: GONE2, list: [] });
    ok("dry run keeps every refusal (an empty list is still refused)", (await dc.runDeletionCheck(g.deps, OPTS, "dryrun")).state === "refused");
  }
  quiet();
  {
    const all = mkRows(); const db = new FakeDb(all); const before = JSON.stringify(db.vouchers); const lg = sink();
    installTally(tallyOf(all.filter((r) => !GONE2.includes(r.guid))));
    const r = await dc.runDeletionCheck(dc.realDeletionDeps(URL, newSync(db), () => CO, lg.log), OPTS, "dryrun");
    tallyMock.uninstallMock();
    loud();
    ok("dry run, real path: the mirror is exactly as it was, no prune call, no signal, no change-list line, no cleanup", r.state === "dryrun" && JSON.stringify(db.vouchers) === before && db.rpcs.length === 0 && db.signals.length === 0 && db.events.length === 0 && db.cleanups === 0);
    ok("and it names the two with their type", r.wouldRemove.length === 2 && lg.lines.filter((l) => l.startsWith("DRY RUN would remove")).length === 2);
    quiet();
  }
  loud();

  // 3. GUID shape
  ok("a real Tally GUID has the shape; the synthetic key and a name do not", supa.isRealGuidShape(gid(7)) && supa.isRealGuidShape("353d02e0-63aa-11d7-8d44-d4bc1970ad56-0003c8af")
    && !supa.isRealGuidShape(`${CO}|Payment|2026-11-02|77|ZZ TEST PARTY 77`) && !supa.isRealGuidShape("ZZ TEST PARTY") && !supa.isRealGuidShape("") && !supa.isRealGuidShape(null));
  {
    const synthetic = (i: number): Row => ({ ...mkRows()[0], guid: `${CO}|Payment|2026-11-02|${i}|ZZ TEST PARTY ${i}`, voucher_number: String(i), date: "2026-11-02" });
    const rows = mkRows().concat([1, 2, 3, 4].map(synthetic));
    const f = fake({ rows, list: tallyListOf(mkRows(), GONE2) });
    const r = await dc.runDeletionCheck(f.deps);
    ok("four mirror rows with a synthetic key (never in Tally's list): not compared, not counted, not removed; only the two real ones go", r.state === "pruned" && r.removed.join() === GONE2.join() && r.mirrored === 60 && r.skippedNonGuid === 4 && f.calls.details[0].every((g) => supa.isRealGuidShape(g)), `${r.state} ${r.mirrored} ${r.skippedNonGuid}`);
    const f2 = fake({ rows: mkRows(60).slice(0, 0).concat([1, 2, 3, 4, 5].map(synthetic)), list: tallyListOf(mkRows()) });
    const r2 = await dc.runDeletionCheck(f2.deps);
    ok("a mirror holding only synthetic keys: nothing to compare, nothing pruned", r2.state === "ok" && f2.calls.prunes.length === 0);
  }
  quiet();
  {
    // the prune itself refuses a synthetic key even if a caller hands it one
    const all = mkRows(); const syn: Row = { ...all[0], guid: `${CO}|Payment|2026-11-02|77|ZZ TEST PARTY 77`, date: "2026-11-02" };
    const db = new FakeDb([...all, syn]); const before = JSON.stringify(db.vouchers);
    const out = await newSync(db).pruneDeletedVouchers(CO, [syn]);
    loud();
    ok("SupabaseSync.pruneDeletedVouchers itself never touches a row whose key is not a real GUID (held with the reason, no database call)", out.removed.length === 0 && out.held.length === 1 && /not a real Tally GUID/.test(out.held[0].why) && JSON.stringify(db.vouchers) === before && db.rpcs.length === 0, JSON.stringify(out.held));
    quiet();
  }
  loud();

  // 4. force is never inherited
  {
    process.env.MKCP_ALLOW_BIG_PRUNE = "1";
    quiet();
    const all = mkRows(); const three = [gid(1), gid(2), gid(3)];
    const db = new FakeDb(all); const before = JSON.stringify(db.vouchers);
    installTally(tallyOf(all.filter((r) => !three.includes(r.guid))));
    const r = await dc.runDeletionCheck(dc.realDeletionDeps(URL, newSync(db), () => CO, () => {}));
    tallyMock.uninstallMock();
    // the old path, for contrast: it inherits the operator's override
    const db2 = new FakeDb(all);
    await (newSync(db2) as any).deleteVoucherOrphansForDays(CO, ["20261101"], all.slice(5, 10).map((x) => x.guid));
    loud();
    delete process.env.MKCP_ALLOW_BIG_PRUNE;
    ok("MKCP_ALLOW_BIG_PRUNE=1 in the environment: the deletion check still passes force=false, so the guard still holds three gone from a day of ten", r.state === "refused" && r.held.length === 1 && JSON.stringify(db.vouchers) === before && db.rpcs.filter((x) => x.name === "delete_voucher_orphans_for_days").every((x) => x.a.p_force === false));
    ok("(for contrast, the old sync's own prune, untouched, does inherit the operator's override)", db2.rpcs.some((x) => x.name === "delete_voucher_orphans_for_days" && x.a.p_force === true));
    quiet();
  }
  loud();

  // 1b. a writer between the prune's read of the day and its delete
  {
    const all = mkRows(); const target = gid(15);                       // day 2 (rows 11 to 20)
    const newcomer = (): Row => ({ ...all[0], guid: gid(500), voucher_type: "Sales", voucher_number: "500/26-27", date: "2026-11-02", party_ledger_name: "ZZ TEST PARTY 500", alter_id: 2000 });
    const errors: string[] = [];
    quiet();
    const db = new FakeDb(all);
    db.beforeDelete = () => { db.vouchers.push(newcomer()); };           // the quick sync / a push write-back lands on the day at the worst moment
    const rereads: string[] = [];
    const rereadDay = async (_c: string, day: string) => { rereads.push(day); if (!db.vouchers.some((v) => v.guid === gid(500))) db.vouchers.push(newcomer()); };   // Tally's one-day read puts the row back
    installTally(tallyOf(all.filter((r) => r.guid !== target).concat([newcomer()])));
    console.error = (l: any) => { errors.push(String(l)); };
    const lg = sink();
    const r = await dc.runDeletionCheck(dc.realDeletionDeps(URL, newSync(db), () => CO, lg.log, rereadDay));
    tallyMock.uninstallMock();
    loud();
    ok("a row written to the day between the read and the delete is deleted with the named one (the weakness) ...", r.state === "pruned" && r.removed.join() === target && r.collateral.length === 1 && r.collateral[0].day === "2026-11-02" && r.collateral[0].extra === 1, JSON.stringify(r.collateral));
    ok("... and it is caught: a loud error line, and the day is re-read from Tally at once, which puts the row back", errors.some((e) => /COLLATERAL on 2026-11-02/.test(e)) && rereads.join() === "2026-11-02" && r.reread.join() === "2026-11-02" && db.vouchers.some((v) => v.guid === gid(500)));
    ok("the log line says so too", lg.lines.some((l) => /COLLATERAL: the prune took/.test(l) && /Re-reading that day from Tally now/.test(l)));
    ok("afterwards the mirror is the original minus the named voucher, plus the writer's row, nothing else changed", db.vouchers.length === 60 && !db.vouchers.some((v) => v.guid === target) && JSON.stringify(db.vouchers.filter((v) => v.guid !== gid(500))) === JSON.stringify(all.filter((v) => v.guid !== target)));
    ok("the delete signal went out for the named voucher only", db.signals.length === 1 && db.signals[0].pk === target);
    quiet();
    // the checker records it in its status
    const checker2 = new dc.DeletionChecker({ run: async () => r, busy: () => false, now: () => new Date(), setTimer: () => 0, clearTimer: () => {}, log: () => {} }, OPTS);
    checker2.start(); checker2.request("scan"); await flush();
    loud();
    ok("the status (GET /api/realtime/status, `deletion`) records the collateral: a count and what the last one was", checker2.status.collateralRows === 1 && checker2.status.lastCollateral?.[0]?.day === "2026-11-02" && checker2.status.removed === 1);
    checker2.stop();
    quiet();
  }
  {
    // another writer DELETES a different row of the day meanwhile: it is named in the report and the day is re-read
    const all = mkRows(); const target = gid(15), other = gid(14);
    quiet();
    const db = new FakeDb(all); const gone: Row[] = [];
    db.beforeDelete = () => { const i = db.vouchers.findIndex((v) => v.guid === other); gone.push(db.vouchers.splice(i, 1)[0]); };
    const rereads: string[] = [];
    installTally(tallyOf(all.filter((r) => r.guid !== target)));
    const r = await dc.runDeletionCheck(dc.realDeletionDeps(URL, newSync(db), () => CO, () => {}, async (_c, day) => { rereads.push(day); db.vouchers.push(gone[0]); }));
    tallyMock.uninstallMock();
    loud();
    ok("an unnamed row that vanished from the day is named in the report and the day is re-read", r.collateral.length === 1 && r.collateral[0].guids.join() === other && rereads.join() === "2026-11-02" && db.vouchers.some((v) => v.guid === other));
    quiet();
  }
  {
    // a re-read that fails is logged, never thrown
    const all = mkRows(); const target = gid(15);
    const db = new FakeDb(all); db.beforeDelete = () => { db.vouchers.push({ ...all[0], guid: gid(501), date: "2026-11-02" }); };
    installTally(tallyOf(all.filter((r) => r.guid !== target).concat([{ ...all[0], guid: gid(501), date: "2026-11-02" }])));
    const lg = sink();
    const r = await dc.runDeletionCheck(dc.realDeletionDeps(URL, newSync(db), () => CO, lg.log, async () => { throw new Error("tally busy"); }));
    tallyMock.uninstallMock();
    loud();
    ok("a failing re-read is logged, the run still reports (and does not throw)", r.state === "pruned" && r.reread.length === 0 && lg.lines.some((l) => /the re-read of 2026-11-02 failed: tally busy/.test(l)));
    quiet();
  }
  loud();

  // 2. the held flag
  {
    const busyFlag = busy;
    let gate: (() => void) | null = null; let during = false, duringBusy = false; let nowRt = 0;
    const clock = new Clock();
    const c = new dc.DeletionChecker({
      run: async () => { during = true; duringBusy = busyFlag.isTallyBusy(); await new Promise<void>((r) => { gate = r; }); during = false; return { state: "ok", reason: null, listed: 0, mirrored: 0, missing: 0, lines: [], removed: [], held: [], wouldRemove: [], byType: {}, collateral: [], reread: [], skippedNonGuid: 0 }; },
      hold: { begin: busyFlag.beginTallyWork, end: busyFlag.endTallyWork }, busy: () => busyFlag.isTallyBusy(),
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => {},
    }, OPTS);
    c.start();
    ok("before a run nothing holds the flag", !busyFlag.isTallyBusy());
    c.request("scan"); await flush();
    ok("during a run the flag a push or a person's sync respects (isTallyBusy) is held", during && duringBusy && busyFlag.isTallyBusy());

    // the push agent, a person's sync and the old mirror scan all stand down on that same flag
    quiet();
    let scans = 0;
    const orch = { syncChangedVouchers: async () => { scans++; return { tallymessage: [] }; }, syncMastersOnly: async () => ({ success: true }) } as never;
    const rt: any = new rtMod.RealtimeSync(URL, orch, null, { tickMs: 30_000, safetyMs: 1e12, now: () => nowRt });
    rt.company = CO; rt.cursor = { masterId: 1, transactionId: 1, fetchedAt: "x" }; rt.timer = {};
    rt.detector = { mastersChangedSince: async () => false, whatChanged: async () => { scans++; return { vouchers: { count: 0, maxAlterId: 1, voucherNumbers: [] } }; }, updateSnapshot: () => {}, fetchCurrentAlterIds: async () => ({ masterId: 1, transactionId: 1 }) };
    rt.setWatched(true); rt.nudge("vouchers"); await flush();
    loud();
    ok("the old mirror's scan, nudged mid-run, waits (it is skipped as busy, nothing read)", scans === 0 && rt.getStatus().skipped.busy >= 1);
    quiet();

    // the change watcher: skipped reads while the run holds the flag are not failures and do not push it toward its fall back
    const wclock = new Clock(); let reads = 0; const health: boolean[] = [];
    const w = new cw.ChangeWatcher({
      read: async () => { reads++; return { vouchers: 100, name: CO }; }, expectName: () => CO, nudge: () => {}, busy: () => busyFlag.isTallyBusy(), onHealth: (h) => { health.push(h); },
      log: () => {}, now: () => wclock.t, setTimer: wclock.setTimer, clearTimer: wclock.clearTimer,
    }, cw.watcherOptions({}));
    w.start();
    (gate as (() => void) | null)?.(); await flush(); c.stop();                                       // let the first run end so the watcher can read once and become healthy
    await wclock.advance(10_000);
    const readsBefore = reads;
    ok("the watcher read normally before the held run: healthy", w.status.healthy && readsBefore >= 1);
    const c2 = new dc.DeletionChecker({
      run: async () => { await new Promise<void>((r) => { gate = r; }); return { state: "ok", reason: null, listed: 0, mirrored: 0, missing: 0, lines: [], removed: [], held: [], wouldRemove: [], byType: {}, collateral: [], reread: [], skippedNonGuid: 0 }; },
      hold: { begin: busyFlag.beginTallyWork, end: busyFlag.endTallyWork }, busy: () => busyFlag.isTallyBusy(), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => {},
    }, OPTS);
    c2.start(); c2.request("nightly"); await flush();
    await wclock.advance(10 * 60_000);                                       // far past the watcher's 5-minute fall-back
    loud();
    ok("ten minutes of a held run: the watcher sent no counter read (it stands down, the same as for a push)", reads === readsBefore, `${reads - readsBefore} reads`);
    ok("and counted no failure: fails 0, still healthy, no fall back, the mirrors keep their watched mode", w.status.fails === 0 && w.status.healthy && w.status.fallbacks === 0 && w.status.fellBackAt === null && health.join() === "true", JSON.stringify({ f: w.status.fails, h: w.status.healthy, fb: w.status.fallbacks, health }));
    ok("it counted the skips as busy", w.status.skipped.busy > 50);
    (gate as (() => void) | null)?.(); await flush();
    ok("the run ends: the flag is released", !busyFlag.isTallyBusy());
    await wclock.advance(10_000);
    ok("and the watcher reads again at once", reads > readsBefore && w.status.fails === 0);
    w.stop(); c2.stop();
    quiet();
    // a run that throws still lets go
    const c3 = new dc.DeletionChecker({ run: async () => { throw new Error("boom"); }, hold: { begin: busyFlag.beginTallyWork, end: busyFlag.endTallyWork }, busy: () => busyFlag.isTallyBusy(), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => {} }, OPTS);
    c3.start(); c3.request("nightly"); await flush();
    loud();
    ok("a run that throws releases the flag (never left held)", !busyFlag.isTallyBusy() && c3.status.lastState === "failed");
    c3.stop();
    ok("the 10-minute minimum gap is the default for scan-triggered runs (office PC lag, 5-Dec-2026)", OPTS.minGapMs === 600_000);
    quiet();
  }
  loud();

  // 6. the real mark-read shape, entities, order voucher types
  {
    const CO2 = "ZZ TEST & SONS (P) LTD. - (from 1-Apr-26)";
    const types = ["Sales Order Note", "Delivery Note", "Purchase Order", "ZZ TEST Sales & Dispatch", "Sales", "Payment"];
    const rows: Row[] = mkRows().map((r, i) => ({ ...r, company: CO2, voucher_type: types[i % types.length], voucher_number: i % 6 === 0 ? `${i + 1}/QUOTE-26-27` : r.voucher_number, party_ledger_name: `ZZ TEST A & B (P) LTD. ${i + 1}` }));
    const gone = [rows[6].guid, rows[28].guid];                               // a "Sales Order Note" (index 6) and a "ZZ TEST Sales & Dispatch" (index 28 is 28 % 6 = 4: Sales; pick by type below)
    const goneRows = [rows[6], rows.find((r) => r.voucher_type === "ZZ TEST Sales & Dispatch" && r.guid !== rows[6].guid && r.date >= "2026-11-03")!];
    const goneGuids = goneRows.map((r) => r.guid);
    void gone;
    quiet();
    const db = new FakeDb(rows); const before = JSON.stringify(db.vouchers.filter((v) => !goneGuids.includes(v.guid)));
    const st = tallyOf(rows.filter((r) => !goneGuids.includes(r.guid)), { name: CO2 });
    installTally(st);
    const dry = await dc.runDeletionCheck(dc.realDeletionDeps(URL, newSync(db), () => CO2, () => {}), OPTS, "dryrun");
    loud();
    ok("the list in the real mark-read shape (attributes on VOUCHER, TYPE attributes, CRLF, a padded AlterID, an entity in a voucher type and in the company name) reads: 58 vouchers", dry.listed === 58 && dry.mirrored === 60, `${dry.listed}/${dry.mirrored} ${dry.reason ?? ""}`);
    ok("dry run groups by voucher type, order types and an entity-bearing custom type included", dry.state === "dryrun" && dry.byType["Sales Order Note"] === 1 && dry.byType["ZZ TEST Sales & Dispatch"] === 1, JSON.stringify(dry.byType));
    quiet();
    const real = await dc.runDeletionCheck(dc.realDeletionDeps(URL, newSync(db), () => CO2, () => {}));
    loud();
    ok("the company name with an & matches the entity-escaped name in Tally's reply, so the run goes ahead and removes exactly the two", real.state === "pruned" && real.removed.join() === goneGuids.join(), `${real.state} ${real.reason ?? ""}`);
    ok("each is named with its type and number: a Sales Order Note keeps its quote number", real.lines.some((l) => l === `Sales Order Note ${goneRows[0].voucher_number} deleted in Tally` && /QUOTE-26-27/.test(l)) && real.lines.some((l) => l.startsWith("ZZ TEST Sales & Dispatch ")), real.lines.join(" | "));
    ok("the request to Tally carries the company name entity-escaped, once", st.sent.every((x) => !/<SVCURRENTCOMPANY>[^<]*&(?!amp;|lt;|gt;)/.test(x)) && st.sent.some((x) => x.includes("ZZ TEST &amp; SONS (P) LTD. - (from 1-Apr-26)")));
    ok("every other row is untouched", JSON.stringify(db.vouchers) === before);
    ok("the change list carries the type and the party with its &", db.events.length === 2 && db.events.some((e) => e.voucher_type === "ZZ TEST Sales & Dispatch" && /A & B/.test(e.party)), JSON.stringify(db.events.map((e) => [e.voucher_type, e.party])));
    tallyMock.uninstallMock();
    quiet();
  }
  loud();


  say(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { loud(); console.error(e); process.exit(1); });
