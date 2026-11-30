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

// ── Purity: no Supabase, no real sockets ──────────────────────────────────────────
process.env.MKCP_OFFLINE = "true";
for (const k of Object.keys(process.env)) {
  if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_(TALLY_ROLE|PRACTICE_|PRIMARY_MODE|ERP_|ALLOW_BIG_PRUNE)/.test(k) || k === "DELETION_CHECK") delete process.env[k];
}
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
const gid = (n: number) => `ZZ-GUID-${String(n).padStart(3, "0")}`;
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
  ok("DELETION_CHECK unset: OFF (it ships dark, like the change watcher it builds on)", !dc.deletionCheckOn({}));
  ok("empty, off, 1, true, yes, enabled: all off; only `on` turns it on", ["", "off", "1", "true", "yes", "enabled"].every((v) => !dc.deletionCheckOn({ DELETION_CHECK: v })) && dc.deletionCheckOn({ DELETION_CHECK: " ON " }));
  ok("the real environment of this run has it unset, so off", !dc.deletionCheckOn());
  ok("the defaults: a cap of 20, an 80 % floor, a 5-minute interval", OPTS.cap === 20 && OPTS.floor === 0.8 && OPTS.intervalMs === 300_000);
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
    ok("Tally's counter moved while the lists were compared: deferred, nothing pruned", r.state === "deferred" && f.calls.prunes.length === 0 && f.calls.details.length === 0);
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
    const rows = mkRows().concat(Array.from({ length: 5 }, (_, i) => ({ ...mkRows()[0], guid: `ZZ-OLD-${i}`, date: "2026-03-15", voucher_number: `old${i}` })));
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

  const COMPANY_REPLY = (vch: number, name = CO) => `<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION><COMPANY NAME="${name}"><NAME TYPE="String">${name}</NAME><ALTVCHID TYPE="Number">${vch}</ALTVCHID></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>`;
  const LIST_REPLY = (rows: Row[]) => `<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>${rows.map((r) => `<VOUCHER><GUID>${r.guid}</GUID><DATE>${r.date.replace(/-/g, "")}</DATE><ALTERID>${r.alter_id}</ALTERID><VOUCHERTYPENAME>${r.voucher_type}</VOUCHERTYPENAME></VOUCHER>`).join("")}</COLLECTION></DATA></BODY></ENVELOPE>`;
  interface TallyState { rows: Row[]; vch: number; name: string; sent: string[]; failList: boolean; bumpOnList: boolean }
  const installTally = (st: TallyState) => tallyMock.installMock(async (_u, xml) => {
    st.sent.push(xml);
    const id = /<ID>([^<]*)<\/ID>/.exec(xml)?.[1];
    if (id === "MkAlterId") return COMPANY_REPLY(st.vch, st.name);
    if (id === "MKCP_Changed_Voucher") {
      if (st.failList) throw new Error("connect ECONNRESET");
      if (st.bumpOnList) st.vch++;
      return LIST_REPLY(st.rows);
    }
    throw new Error(`the fake Tally was sent something it does not know: ${id}`);
  });
  const newSync = (db: FakeDb) => { const s = new supa.SupabaseSync(); (s as any).client = db; return s; };

  quiet();
  {
    const all = mkRows();
    const old = Array.from({ length: 5 }, (_, i) => ({ ...all[0], guid: `ZZ-OLD-${i}`, date: "2026-03-15", voucher_number: `old${i}` }));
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
        return { state: s, reason: s === "ok" ? null : "scripted", listed: 0, mirrored: 0, missing: 0, lines: [], removed: s === "pruned" ? ["g"] : [], held: [] };
      },
      busy: o.busy ?? (() => false), active: o.active, log: (l) => logs.push(l), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    }, { ...OPTS, ...(o.opts ?? {}) });
    return { c, clock, runs, logs, maxInFlight: () => maxInFlight, hold: (h: boolean) => { hold = h; }, release: () => { gate?.(); gate = null; } };
  };
  {
    const r = checker(); r.c.start();
    r.c.request("scan"); await flush();
    ok("after a counter-triggered scan: one run, at once", r.runs.length === 1 && r.c.status.lastState === "ok");
    r.c.request("scan"); await flush();
    ok("a second scan 0 s later: held back by the minimum gap, not run twice back to back", r.runs.length === 1);
    await r.clock.advance(25_000);
    ok("it runs after the gap (20 s)", r.runs.length === 2, `${r.runs.length}`);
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
    ok("it reads the list through the ERP mirror's tallyMirrorReads and the counter through readCounters", /tallyMirrorReads\(/.test(src) && /readCounters\(/.test(src));
    ok("nothing in it can write to Tally (no Import, no push)", !/Import|safePush|voucherPusher/.test(src));
    ok("the real prune passes no force flag of its own", !/p_force/.test(readFileSync(join(here, "..", "src", "services", "deletionCheck.ts"), "utf8")));
    const index = readFileSync(join(here, "..", "src", "index.ts"), "utf8");
    ok("index.ts starts it only through startDeletionCheck, which returns unless DELETION_CHECK=on", /function startDeletionCheck\(\)[\s\S]{0,200}if \(!deletionCheckOn\(\)\)[\s\S]{0,160}return;/.test(index));
    ok("its busy flag is the watcher's (isTallyBusy, the old mirror scan, the primary loops)", /deletion = new DeletionChecker\(\{[\s\S]{0,260}isTallyBusy\(\) \|\| realtime\.isBusy\(\) \|\| !!primary\?\.isBusy\(\)/.test(index));
    ok("the change watcher module is untouched in what it asks for (still no write, no new request)", cw.changeWatcherOn({}) === false);
  }

  say(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { loud(); console.error(e); process.exit(1); });
