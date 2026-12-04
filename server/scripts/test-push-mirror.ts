/**
 * P2.7: a pushed voucher shows at once (services/pushMirror.ts, the hook in safePush, ChangeWatcher.nudge). OFFLINE: no real Tally, no Supabase.
 * The only sockets are to a throw-away server on this machine's loopback, which stands in for Tally's port and is answered by the existing
 * guardrails SimTally, so the REAL safePush, tallyPost and withTally run and every request that reaches "Tally" is counted.
 *
 *   npx tsx server/scripts/test-push-mirror.ts
 *
 * What it proves:
 *   1  the pieces: the switch is OFF unless PUSH_MIRROR_NOW=on; the read-back block becomes the message a scan would make (alterid null, never
 *      0), and a block with no GUID, no voucher or two vouchers is refused, never written with a made-up key
 *   2  through safePush into a stand-in for Tally's port: with the switch off nothing is written; on, the ONE voucher is written from the
 *      read-back (its GUID came from Tally's reply, not from what was sent), the watcher is nudged and told it landed; a failing write, a
 *      write that hangs and a company the mirror does not keep never change the push's answer; an edit (Alter), a Create that Tally turned
 *      into an alteration and a push the guard refuses write nothing
 *   3  no extra request: the requests that reach the stand-in are the same with the switch on and off, and pushMirror.ts has no transport
 *   4  through the REAL SupabaseSync one-voucher path with a recording client: the tally_vouchers row, its lines, the change signal and the
 *      change-list line all land; a failing upsert is a logged failure and no signal, and the push is still good
 *   5  the watcher: a move that is only our own written push asks no scan of the old mirror (the ERP mirror is still kicked); a foreign edit in
 *      the same burst, a failed write, a counter that went back, an old credit, a push already covered by a scan and no nudge at all each
 *      give the scan as before; the scan is held while a write is in flight, and released on failure
 */
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { guardScriptWrites } from "../src/services/scriptWriteGuard.js";
/* The four live-sync switches are on by default since 1.5.35 (owner, 4-Dec-2026); this suite was written for the old default, so it sets them off on purpose and turns one on only where a case says so. */

for (const k of Object.keys(process.env)) {
  if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_(TALLY_ROLE|PRACTICE_|PRIMARY_MODE|ERP_)/.test(k) || k === "CHANGE_WATCHER" || k === "PUSH_MIRROR_NOW") delete process.env[k];
}
for (const k of ["CHANGE_WATCHER", "DELETION_CHECK", "PUSH_HOLD", "PUSH_MIRROR_NOW"]) process.env[k] = "off";
process.env.MKCP_OFFLINE = "true";
process.env.MKCP_PRACTICE_COMPANY = "ZZ TEST CO";
process.env.MKCP_PRACTICE_COMPANY_GUID = "ZZ-TEST-PRACTICE-GUID";
process.env.MKCP_TALLY_ROLE = "sandbox";
guardScriptWrites("test-push-mirror");   // writes only on a sandbox role against a loopback port (the stand-in), never a real Tally

const here = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const realLog = console.log.bind(console), realWarn = console.warn.bind(console), realErr = console.error.bind(console);
const say = (s: string) => process.stdout.write(s + "\n");
const ok = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; say(`  ok    ${label}`); } else { fail++; say(`  FAIL  ${label}${detail ? `  -  ${detail}` : ""}`); }
};
const section = (s: string) => say(`\n  ${s}\n  ${"-".repeat(66)}`);
const quiet = () => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; };
const loud = () => { console.log = realLog; console.warn = realWarn; console.error = realErr; };
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise<void>((r) => setImmediate(r)); };

// ── A fake clock for the watcher section ────────────────────────────────────────
class Clock {
  t = 1_800_000_000_000;
  timers: { due: number; fn: () => void; seq: number }[] = [];
  private seq = 0;
  now = () => this.t;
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

/** A recording stand-in for the Supabase client: enough of the builder for SupabaseSync.syncVouchers, with filters, update, insert-or-ignore and "where alter_id is null". */
function fakeDb(o: { failUpsert?: boolean; failChildren?: boolean; seed?: Record<string, any[]>; beforeVoucherWrite?: (tables: Record<string, any[]>) => void } = {}) {
  const tables: Record<string, any[]> = JSON.parse(JSON.stringify(o.seed ?? {}));
  const calls: { table: string; op: string; rows?: any[]; ignoreDuplicates?: boolean; isNull?: string[] }[] = [];
  const rpcs: { name: string; args: any }[] = [];
  let hooked = false;
  const from = (table: string) => {
    let op = "select"; let rows: any[] | undefined; let values: any; let upsertFailed = false; let ignore = false; let selectAfter = false;
    const eqs: [string, unknown][] = []; const ins: [string, unknown[]][] = []; const nulls: string[] = [];
    const b: any = {
      select() { if (op !== "select") selectAfter = true; return b; },
      eq(c: string, v: unknown) { eqs.push([c, v]); return b; }, in(c: string, v: unknown[]) { ins.push([c, v]); return b; }, is(c: string, _v: null) { nulls.push(c); return b; },
      order() { return b; }, range() { return b; }, limit() { return b; }, lt() { return b; },
      insert(r: any) { op = "insert"; rows = Array.isArray(r) ? r : [r]; return b; },
      upsert(r: any, opts?: any) { op = "upsert"; rows = Array.isArray(r) ? r : [r]; ignore = !!opts?.ignoreDuplicates; if (o.failUpsert) upsertFailed = true; return b; },
      update(v: any) { op = "update"; values = v; return b; }, delete() { op = "delete"; return b; },
      then(res: any, rej: any) {
        calls.push({ table, op, rows, ignoreDuplicates: ignore, isNull: [...nulls] });
        const matches = (r: any) => eqs.every(([c, v]) => r[c] === v) && ins.every(([c, v]) => v.includes(r[c])) && nulls.every((c) => r[c] == null);
        if (table === "tally_vouchers" && (op === "upsert" || op === "update") && !hooked && o.beforeVoucherWrite) { hooked = true; o.beforeVoucherWrite(tables); }   // "a scan lands right here"
        if (op === "select") return Promise.resolve({ data: (tables[table] ?? []).filter(matches), error: null }).then(res, rej);
        if (upsertFailed) return Promise.resolve({ data: null, error: { message: "simulated: upsert refused" } }).then(res, rej);
        let out: any[] = [];
        if (op === "insert") { (tables[table] ??= []).push(...(rows ?? [])); out = rows ?? []; }
        if (op === "upsert") {
          for (const r of rows ?? []) {
            const at = (tables[table] ??= []).findIndex((x) => x.guid === r.guid);
            if (at >= 0 && ignore) continue;                          // ON CONFLICT DO NOTHING: nothing inserted, nothing returned
            if (at >= 0) tables[table][at] = { ...tables[table][at], ...r }; else tables[table].push(r);
            out.push(r);
          }
        }
        if (op === "update") { for (const r of (tables[table] ?? []).filter(matches)) { Object.assign(r, values); out.push(r); } }
        return Promise.resolve({ data: selectAfter ? out : null, error: null }).then(res, rej);
      },
    };
    return b;
  };
  const rpc = async (name: string, args: any) => { rpcs.push({ name, args }); if (o.failChildren && name === "replace_voucher_children") return { data: null, error: { message: "simulated: children refused" } }; return { data: { ledger: (args.p_ledger ?? []).length, inventory: (args.p_inventory ?? []).length }, error: null }; };
  return { client: { from, rpc } as any, tables, calls, rpcs };
}

/** SimTally (task 1-3 predates) reads the day from the END of the formula; the type filter added since sits after it. Cut the filter off for the stand-in only. */
const forSim = (body: string): string => body.replace(/=\s*(\d{8})\)[\s\S]*?<\/SYSTEM>/, "= $1</SYSTEM>");

async function main(): Promise<void> {
  const [pm, safe, sim, fx, masters, gate, tallyMod, tallyLog, cw, sbs] = await Promise.all([
    import("../src/services/pushMirror.js"), import("../src/services/safePush.js"), import("./guardrails/simulate.js"), import("./guardrails/fixtures.js"),
    import("../src/services/tallyMasters.js"), import("../src/services/tallyGate.js"), import("../src/tally.js"), import("../src/services/tallyLog.js"),
    import("../src/services/changeWatcher.js"), import("../src/services/supabaseSync.js"),
  ]);
  const tmp = mkdtempSync(join(tmpdir(), "mkcp-test-push-mirror-"));
  tallyLog.configureTallyLog(join(tmp, "log.jsonl"));
  const CO = "ZZ TEST CO";

  // ═══ 1. The pieces ══════════════════════════════════════════════════════════════
  section("1  THE PIECES: THE SWITCH AND THE READ-BACK AS A MESSAGE");
  /* Owner, 4-Dec-2026 (1.5.35): on by default; only an explicit off turns it off. */
  ok("PUSH_MIRROR_NOW unset: ON (owner, 4-Dec-2026)", pm.pushMirrorOn({}));
  ok("off is off; empty, 1, true, yes are on", !pm.pushMirrorOn({ PUSH_MIRROR_NOW: " OFF " }) && ["", "1", "true", "yes"].every((v) => pm.pushMirrorOn({ PUSH_MIRROR_NOW: v })));
  ok("PUSH_MIRROR_NOW=on and ' ON ': on", pm.pushMirrorOn({ PUSH_MIRROR_NOW: "on" }) && pm.pushMirrorOn({ PUSH_MIRROR_NOW: " ON " }));
  ok("this run sets it off on purpose, so off", !pm.pushMirrorOn());

  const block = (guid: string | null, extra = "") => `<VOUCHER REMOTEID="ZZ|1">${guid ? `<GUID>${guid}</GUID><MASTERID>9101</MASTERID>` : ""}<DATE>20261101</DATE><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME>` +
    `<VOUCHERNUMBER>ZZTEST1/1</VOUCHERNUMBER><PARTYLEDGERNAME>PARTY 042 CYCLE STORES</PARTYLEDGERNAME><NARRATION>ZZ TEST</NARRATION>` +
    `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-100.00</AMOUNT></ALLLEDGERENTRIES.LIST>` +
    `<ALLLEDGERENTRIES.LIST><LEDGERNAME>PARTY 042 CYCLE STORES</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>100.00</AMOUNT></ALLLEDGERENTRIES.LIST>${extra}</VOUCHER>`;
  quiet();
  const good = pm.pushedMessage(block("ZZ-GUID-A"));
  const noGuid = pm.pushedMessage(block(null));
  const two = pm.pushedMessage(block("ZZ-GUID-A") + block("ZZ-GUID-B"));
  const junk = pm.pushedMessage("not a voucher");
  const emptyLine = pm.pushedMessage(block("ZZ-GUID-A", "").replace("<LEDGERNAME>Cash</LEDGERNAME>", "<LEDGERNAME></LEDGERNAME>"));
  loud();
  ok("a good read-back block becomes one message of type Voucher", "message" in good && good.message.metadata?.type === "Voucher", JSON.stringify(good).slice(0, 120));
  ok("its GUID, number, type and ledger lines are Tally's", "message" in good && good.message.guid === "ZZ-GUID-A" && good.message.vouchernumber === "ZZTEST1/1" && good.message.vouchertypename === "Receipt" && good.message.allledgerentries?.length === 2);
  ok("the AlterID is null, not the converter's 0 (not in the reply is not zero)", "message" in good && good.message.alterid === null);
  ok("no GUID: refused, never a made-up key", "problem" in noGuid && /GUID/.test(noGuid.problem), JSON.stringify(noGuid));
  ok("two vouchers in the block: refused", "problem" in two && /2 vouchers/.test(two.problem), JSON.stringify(two));
  ok("not a voucher at all: refused", "problem" in junk);
  ok("an empty ledger line (a placeholder): refused", "problem" in emptyLine, JSON.stringify(emptyLine));

  // ═══ 2. Through the real safePush into a stand-in for Tally's port ═════════════
  section("2  THROUGH safePush, INTO A STAND-IN FOR TALLY'S PORT");
  const m = { ...fx.fixtureMasters(), company: CO } as ReturnType<typeof fx.fixtureMasters>;
  const st = new sim.SimTally(fx.fixtureOpenBills());
  const requests: string[] = [];
  const guidOf = new Map<string, string>();
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const id = /<ID[^>]*>([^<]+)<\/ID>/i.exec(body)?.[1]?.trim() ?? (/<TALLYREQUEST>\s*Import/i.test(body) ? "Import" : "?");
      requests.push(id);
      if (id === "List of Companies") { res.end(`<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="${CO}"><GUID>ZZ-TEST-PRACTICE-GUID</GUID><NAME>${CO}</NAME></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>`); return; }
      try {
        let out = await st.transport()("", forSim(body));
        if (id === "MkVerify") {
          /* Hand-built, like P2.8's fixtures: real Tally returns the GUID and MASTERID in this read without being asked (probe-readback-alterid.ts) and
             no ALTERID. The stand-in adds exactly that, nothing else. */
          out = out.replace(/<VOUCHER REMOTEID="([^"]*)">/g, (_a, rid: string) => {
            if (!guidOf.has(rid)) guidOf.set(rid, `ZZTEST-GUID-${guidOf.size + 1}`);
            return `<VOUCHER REMOTEID="${rid}"><GUID>${guidOf.get(rid)}</GUID><MASTERID>${9000 + guidOf.size}</MASTERID>`;
          });
        }
        res.end(out);
      } catch (e) { res.statusCode = 500; res.end(`<ENVELOPE><LINEERROR>${(e as Error).message}</LINEERROR></ENVELOPE>`); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  let n = 0;
  const payload = () => { n++; const p = fx.receipt(`ZZTEST-PM/${n}`, fx.PARTY_LOCAL, 500 + n); p.remoteId = `MKCP|ZZPM|Receipt|ZZTEST-PM/${n}`; p.narration = "ZZ TEST push mirror"; return p; };
  const push = async (p: ReturnType<typeof payload>, o: { wait?: boolean } = {}) => {
    masters.primeMastersForTest(m); gate.resetGate(); tallyMod.resetListingCache();
    const before = requests.length;
    quiet();
    try { const r = await safe.safePush(url, CO, p); const returnedAt = Date.now(); if (o.wait !== false) await pm.pushMirrorIdle(); return { r, asked: requests.slice(before), returnedAt }; } finally { loud(); }
  };
  const deps = (o: { failWrite?: boolean; hang?: boolean; mirrors?: boolean } = {}) => {
    const d = { writes: [] as { messages: any[]; company: string }[], nudges: 0, ats: [] as number[], settled: [] as boolean[], logs: [] as string[] };
    const dep: import("../src/services/pushMirror.js").PushMirrorDeps = {
      write: async (messages, company) => { d.writes.push({ messages, company }); if (o.failWrite) throw new Error("simulated: database down"); if (o.hang) await new Promise(() => {}); },
      mirrors: () => o.mirrors !== false,
      nudge: (at) => { d.nudges++; d.ats.push(at); return (okk) => { d.settled.push(okk); }; },
      log: (l) => d.logs.push(l), timeoutMs: o.hang ? 1500 : 300,
    };
    return { d, dep };
  };

  pm.setPushMirror(null);
  const off = await push(payload());
  ok("switch off: the push is good and the stand-in saw the push and the read-back", off.r.ok && off.r.stage === "done", JSON.stringify(off.r.errors));
  const baseline = off.asked;
  say(`        requests that reached the stand-in with the switch off: ${baseline.join(" | ")}`);
  ok("the baseline holds a push (Import) and one read-back (MkVerify), and no read of masters", baseline.filter((x) => x === "Import").length === 1 && baseline.filter((x) => x === "MkVerify").length === 1 && !baseline.includes("MkBills"), baseline.join());

  const on = deps(); pm.setPushMirror(on.dep);
  const tStart = Date.now();
  const a = await push(payload());
  ok("switch on: the push is good and says exactly what it said with the switch off", a.r.ok === off.r.ok && a.r.stage === off.r.stage && a.r.errors.length === 0 && a.r.differences.length === 0 && a.r.warnings.join() === off.r.warnings.join());
  ok("ONE voucher was written, once, for this company", on.d.writes.length === 1 && on.d.writes[0].messages.length === 1 && on.d.writes[0].company === CO);
  const msg = on.d.writes[0]?.messages[0];
  ok("it is the voucher Tally read back: its GUID is the one Tally's reply carried (the payload has none)", msg?.guid === guidOf.get(`MKCP|ZZPM|Receipt|ZZTEST-PM/${n}`) && !!msg?.guid);
  ok("its number, type and amount match; MASTERID is Tally's; AlterID is null", msg?.vouchernumber === `ZZTEST-PM/${n}` && msg?.vouchertypename === "Receipt" && msg?.allledgerentries?.some((e: any) => Math.abs(parseFloat(e.amount)) === 500 + n) && msg?.masterid > 9000 && msg?.alterid === null, JSON.stringify(msg)?.slice(0, 200));
  ok("the watcher was nudged once, and told the write landed", on.d.nudges === 1 && on.d.settled.join() === "true", `${on.d.nudges} ${on.d.settled.join()}`);
  ok("the watcher got the time of the READ-BACK (not the time the nudge was made): after the push began, no later than the push's return", on.d.ats.length === 1 && on.d.ats[0] >= tStart && on.d.ats[0] <= a.returnedAt, `${on.d.ats[0]} ${tStart} ${a.returnedAt}`);
  ok("NO extra request: the same requests as with the switch off", a.asked.join() === baseline.join(), `${a.asked.join()} vs ${baseline.join()}`);

  // a failing write never changes the push
  const bad = deps({ failWrite: true }); pm.setPushMirror(bad.dep);
  const b = await push(payload());
  ok("a write that FAILS: the push is still good, same stage and no errors", b.r.ok && b.r.stage === "done" && b.r.errors.length === 0 && b.r.differences.length === 0);
  ok("it was tried once, logged, and the watcher was told it did not land", bad.d.writes.length === 1 && bad.d.logs.some((l) => /write failed.*simulated: database down.*next scan/.test(l)) && bad.d.settled.join() === "false", bad.d.logs.join(" | "));
  ok("and no extra request either", b.asked.join() === baseline.join());

  const hang = deps({ hang: true }); pm.setPushMirror(hang.dep);
  const t0 = Date.now();
  const h = await push(payload(), { wait: false });
  const returnedIn = h.returnedAt - t0;
  ok("a write that HANGS is NOT waited for: the push returns at once (well inside the 1.5 s cap), good, same answer", h.r.ok && h.r.stage === "done" && h.r.errors.length === 0 && returnedIn < 1000 && hang.d.settled.length === 0, `${returnedIn} ms`);
  ok("...and the watcher was nudged BEFORE the push returned (the scan is held while the write runs)", hang.d.nudges === 1 && hang.d.ats.length === 1);
  await pm.pushMirrorIdle();
  ok("after the cap the hung write is logged and the watcher told it did not land", hang.d.logs.some((l) => /took over/.test(l)) && hang.d.settled.join() === "false", hang.d.logs.join(" | "));

  const other = deps({ mirrors: false }); pm.setPushMirror(other.dep);
  const o2 = await push(payload());
  ok("a company the mirror does not keep: pushed, nothing written, the watcher not nudged", o2.r.ok && other.d.writes.length === 0 && other.d.nudges === 0 && other.d.logs.some((l) => /does not keep/.test(l)));

  // what must NOT be written
  const none = deps(); pm.setPushMirror(none.dep);
  const p1 = payload();
  const created = await push(p1);
  ok("(control) a Create writes one", created.r.ok && none.d.writes.length === 1);
  const again = await push({ ...p1 });               // same REMOTEID: Tally updates, CREATED=0 ALTERED=1
  ok("a Create whose REMOTEID Tally already held (it became an alteration): good, but written NOT again", again.r.ok && none.d.writes.length === 1, `${none.d.writes.length}`);
  const alter = await push({ ...p1, action: "Alter", narration: "ZZ TEST edited" });
  ok("an Alter (an edit): good, nothing written (its change-list line needs the new AlterID; the scan brings it)", alter.r.ok && none.d.writes.length === 1, `${none.d.writes.length}`);
  const refused = await push({ ...payload(), remoteId: undefined, action: "Alter" });
  ok("a push the guard refuses: not written, nothing nudged", !refused.r.ok && refused.r.stage === "guard" && none.d.writes.length === 1 && none.d.nudges === 1);
  const differs = deps(); pm.setPushMirror(differs.dep);
  st.drop = ["ALLLEDGERENTRIES.LIST"];                // Tally 'does not store' the lines: the read-back differs
  const dp = await push(payload());
  st.drop = [];
  ok("a read-back that DIFFERS from what was sent: reported as before, nothing written", !dp.r.ok && dp.r.stage === "verify" && differs.d.writes.length === 0, `${dp.r.stage} ${differs.d.writes.length}`);

  // ═══ 2b. The queue, a clean exit, the drain ═══════════════════════════════════
  section("2b  AT MOST 2 WRITES AT ONCE, NO UNHANDLED REJECTION, A SHORT DRAIN");
  {
    const gates: (() => void)[] = []; let started = 0, running = 0, peak = 0; const settled: boolean[] = []; let nudged = 0;
    pm.setPushMirror({
      write: async () => { started++; running++; peak = Math.max(peak, running); await new Promise<void>((res) => gates.push(res)); running--; },
      mirrors: () => true, nudge: () => { nudged++; return (okk) => { settled.push(okk); }; }, log: () => {}, timeoutMs: 5000,
    });
    quiet();
    const outs = [1, 2, 3, 4, 5].map((i) => pm.afterReadBack({ company: CO, voucherType: "Receipt", voucherNumber: `ZZTEST-Q/${i}`, readBackBlock: block(`ZZ-GUID-Q${i}`), at: Date.now() }));
    loud();
    await flush();
    ok("five pushes at once: the watcher was nudged for ALL of them straight away (no scan can slip past while they wait)", nudged === 5, String(nudged));
    ok("...but only 2 writes are on the wire", started === 2 && running === 2, `${started} started`);
    gates.shift()!(); await flush();
    ok("one finishes: the next waiting one starts (still never more than 2)", started === 3 && running === 2 && peak === 2, `${started} ${running} ${peak}`);
    while (gates.length || started < 5) { gates.shift()?.(); await flush(); }
    const res = await Promise.all(outs);
    ok("all five land, one at a time at the back; the peak was 2", res.every((x) => x.state === "written") && peak === 2 && settled.length === 5 && settled.every(Boolean), `${res.map((x) => x.state).join()} peak ${peak}`);
    pm.setPushMirror(null);
  }
  {
    const seen: unknown[] = []; const onRej = (e: unknown) => { seen.push(e); }; process.on("unhandledRejection", onRej);
    pm.setPushMirror({ write: async () => { throw new Error("simulated: database down"); }, mirrors: () => true, nudge: () => () => { throw new Error("simulated: settle blew up"); }, log: () => { throw new Error("simulated: the log blew up"); }, timeoutMs: 300 });
    quiet(); void pm.afterReadBack({ company: CO, voucherType: "Receipt", voucherNumber: "ZZTEST-R/1", readBackBlock: block("ZZ-GUID-R1"), at: Date.now() }); loud();
    await pm.pushMirrorIdle(); await flush(); await new Promise<void>((r) => setTimeout(r, 50));
    process.off("unhandledRejection", onRej);
    pm.setPushMirror(null);
    ok("a write, a settle and a log that all throw: nothing is left as an unhandled rejection (the push path starts it with `void`)", seen.length === 0, String(seen[0]));
  }
  {
    pm.setPushMirror({ write: async () => { await new Promise((r) => setTimeout(r, 400)); }, mirrors: () => true, log: () => {}, timeoutMs: 1000 });
    quiet(); const pr = pm.afterReadBack({ company: CO, voucherType: "Receipt", voucherNumber: "ZZTEST-D/1", readBackBlock: block("ZZ-GUID-D1"), at: Date.now() }); loud();
    const t1 = Date.now(); await pm.pushMirrorDrain(5_000);
    ok("the drain waits for a write on the wire and returns when it is done", (await pr).state === "written" && Date.now() - t1 >= 300 && Date.now() - t1 < 2000, `${Date.now() - t1} ms`);
    pm.setPushMirror({ write: async () => { await new Promise(() => {}); }, mirrors: () => true, log: () => {}, timeoutMs: 3000 });
    quiet(); void pm.afterReadBack({ company: CO, voucherType: "Receipt", voucherNumber: "ZZTEST-D/2", readBackBlock: block("ZZ-GUID-D2"), at: Date.now() }); loud();
    const t2 = Date.now(); await pm.pushMirrorDrain(200);
    ok("a write that hangs is waited for only up to the cap", Date.now() - t2 >= 150 && Date.now() - t2 < 1500, `${Date.now() - t2} ms`);
    await pm.pushMirrorIdle(); pm.setPushMirror(null);
    const t3 = Date.now(); await pm.pushMirrorDrain(5_000);
    ok("with nothing in flight the drain returns at once", Date.now() - t3 < 100);
  }

  // ═══ 3. No extra request ════════════════════════════════════════════════════════
  section("3  NO EXTRA REQUEST TO TALLY'S PORT");
  const src = readFileSync(join(here, "..", "src", "services", "pushMirror.ts"), "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  ok("pushMirror.ts sends nothing: no tallyPost, no withTally, no transport", !/tallyPost\b|withTally|http\.request|fetch\(/.test(code));
  ok("it imports only the pure parser from tally.ts", [...code.matchAll(/import\s+\{([^}]*)\}\s+from\s+"\.\.\/tally\.js"/g)].map((x) => x[1].trim()).join() === "parseTallyBody");
  ok("across the pushes above (switch on, write failing, write hanging, company not kept, control), each sent exactly what the switch-off push sent", [a, b, h, o2, created].every((x) => x.asked.join() === baseline.join()), [a, b, h, o2, created].map((x) => x.asked.join("+")).join(" | "));
  pm.setPushMirror(null);
  await new Promise<void>((r) => server.close(() => r()));

  // ═══ 4. The real one-voucher path with a recording client ═════════════════════
  section("4  THROUGH THE REAL SupabaseSync ONE-VOUCHER PATH");
  const server2 = http.createServer((req, res) => { let body = ""; req.on("data", (c) => { body += c; }); req.on("end", async () => {
    const id = /<ID[^>]*>([^<]+)<\/ID>/i.exec(body)?.[1]?.trim() ?? "Import";
    if (id === "List of Companies") { res.end(`<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="${CO}"><GUID>ZZ-TEST-PRACTICE-GUID</GUID><NAME>${CO}</NAME></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>`); return; }
    let out = await st.transport()("", forSim(body));
    if (id === "MkVerify") out = out.replace(/<VOUCHER REMOTEID="([^"]*)">/g, (_a, rid: string) => `<VOUCHER REMOTEID="${rid}"><GUID>ZZTEST-GUID-REAL-${rid.replace(/\W/g, "")}</GUID><MASTERID>9555</MASTERID>`);
    res.end(out);
  }); });
  await new Promise<void>((r) => server2.listen(0, "127.0.0.1", r));
  const url2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;
  const wired = { settled: [] as boolean[], logs: [] as string[] };
  const wire = (db: ReturnType<typeof fakeDb>) => {
    quiet(); const s = new sbs.SupabaseSync() as any; loud();
    s.client = db.client; wired.settled = []; wired.logs = [];
    pm.setPushMirror({ write: (messages, company) => s.syncVouchers(messages, company, { afterPush: true }), mirrors: () => true,
      nudge: () => (okk) => { wired.settled.push(okk); }, log: (l) => wired.logs.push(l), timeoutMs: 2000 });
  };
  const push2 = async (p: ReturnType<typeof payload>) => { masters.primeMastersForTest(m); gate.resetGate(); tallyMod.resetListingCache(); quiet(); try { const r = await safe.safePush(url2, CO, p); await pm.pushMirrorIdle(); return r; } finally { loud(); } };
  const guidFor = (p: ReturnType<typeof payload>) => `ZZTEST-GUID-REAL-${String(p.remoteId).replace(/\W/g, "")}`;
  {
    const db = fakeDb(); wire(db);
    const p = payload();
    const r = await push2(p);
    const row = db.tables["tally_vouchers"]?.[0];
    ok("the push is good and the mirror row exists", r.ok && !!row, JSON.stringify(r.errors));
    ok("the row is Tally's: its GUID is from the reply, the number and party match, AlterID null, this company", row?.guid?.startsWith("ZZTEST-GUID-REAL-") && row?.voucher_number === p.voucherNumber && row?.party_ledger_name === p.partyLedgerName && row?.alter_id === null && row?.company === CO && row?.master_id === 9555, JSON.stringify(row)?.slice(0, 240));
    const rpc = db.rpcs.find((x) => x.name === "replace_voucher_children");
    ok("its ledger lines were written in the same call (2 lines, same voucher)", !!rpc && rpc.args.p_ledger.length === 2 && rpc.args.p_ledger.every((l: any) => l.voucher_guid === row?.guid), JSON.stringify(rpc?.args?.p_ledger?.length));
    const sig = db.tables["mirror_change_signal"] ?? [];
    ok("the change signal for that voucher was emitted, after the row", sig.length === 1 && sig[0].table_name === "tally_vouchers" && sig[0].pk === row?.guid && sig[0].op === "update" && sig[0].company === CO,
      JSON.stringify(sig));
    const idxRow = db.calls.findIndex((c) => c.table === "tally_vouchers" && c.op === "upsert"), idxSig = db.calls.findIndex((c) => c.table === "mirror_change_signal");
    ok("the signal came AFTER the row was committed", idxRow >= 0 && idxSig > idxRow);
    const ev = db.tables["erp_tally_change_events"] ?? [];
    ok("the change list says it is new", ev.length === 1 && ev[0].op === "new" && ev[0].guid === row?.guid, JSON.stringify(ev));
    ok("NO tally_sync_history row (it would make every client's freshness chip look just-synced)", !db.calls.some((c) => c.table === "tally_sync_history"), JSON.stringify(db.calls.filter((c) => c.table === "tally_sync_history")));
    ok("the watcher was told it landed", wired.settled.join() === "true", wired.settled.join());
    // control: the same call WITHOUT the option still writes its history row (so the option is what suppresses it)
    const ctl = fakeDb(); quiet(); const s2 = new sbs.SupabaseSync() as any; loud(); s2.client = ctl.client;
    const ctlBlock = `<VOUCHER REMOTEID="x"><GUID>ZZ-CTL</GUID><DATE>20261101</DATE><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><VOUCHERNUMBER>ZZCTL/1</VOUCHERNUMBER><PARTYLEDGERNAME>PARTY 042 CYCLE STORES</PARTYLEDGERNAME><ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-1.00</AMOUNT></ALLLEDGERENTRIES.LIST><ALLLEDGERENTRIES.LIST><LEDGERNAME>PARTY 042 CYCLE STORES</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>1.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`;
    quiet(); const cm: any = pm.pushedMessage(ctlBlock); await s2.syncVouchers([cm.message], CO); loud();
    ok("(control) a normal syncVouchers call does write its history row", ctl.calls.some((c) => c.table === "tally_sync_history" && c.op === "insert"));
  }
  {
    // the scan won the race: a row with a real AlterID is already there
    const p = payload();
    const db = fakeDb({ seed: { tally_vouchers: [{ guid: guidFor(p), company: CO, alter_id: 77, ledger_entries: [1, 2], inventory_entries: null, voucher_number: p.voucherNumber }] } }); wire(db);
    const r = await push2(p);
    ok("a scan landed first (row held with a numeric AlterID): the push is good", r.ok && r.stage === "done");
    ok("the push write leaves that row ALONE: no upsert, no children, no signal, no change line, no history", !db.calls.some((c) => c.op === "upsert" && c.table === "tally_vouchers") && db.rpcs.length === 0 && (db.tables["mirror_change_signal"] ?? []).length === 0 && (db.tables["erp_tally_change_events"] ?? []).length === 0 && !db.calls.some((c) => c.table === "tally_sync_history"));
    ok("the row is exactly as the scan left it", db.tables["tally_vouchers"].length === 1 && db.tables["tally_vouchers"][0].alter_id === 77);
    ok("the watcher is told it did NOT land (nothing is credited; the scan that wrote it was asked for anyway)", wired.settled.join() === "false" && wired.logs.some((l) => /scan already holds it/.test(l)), wired.logs.join(" | "));
  }
  {
    // an earlier provisional row (null AlterID) may be written again
    const p = payload();
    const db = fakeDb({ seed: { tally_vouchers: [{ guid: guidFor(p), company: CO, alter_id: null, ledger_entries: null, inventory_entries: null }] } }); wire(db);
    const r = await push2(p);
    ok("a held row with NO AlterID (provisional or un-stamped) is written again, by an update filtered on alter_id is null", r.ok && db.calls.some((c) => c.op === "update" && c.table === "tally_vouchers" && c.isNull?.includes("alter_id")) && db.tables["tally_vouchers"][0].voucher_number === p.voucherNumber && wired.settled.join() === "true");
  }
  {
    // the scan lands BETWEEN the pre-image read and the push's write, for a voucher the mirror did not hold: the push's insert is ignored
    const p = payload();
    const db = fakeDb({ beforeVoucherWrite: (t) => { (t["tally_vouchers"] ??= []).push({ guid: guidFor(p), company: CO, alter_id: 88, ledger_entries: [1, 2, 3], voucher_number: p.voucherNumber }); } }); wire(db);
    const r = await push2(p);
    const rows = db.tables["tally_vouchers"] ?? [];
    ok("a scan landed between the check and the write (new row): the push is good", r.ok && r.stage === "done");
    ok("the write was an insert-or-ignore, and the scan's row is exactly as the scan left it (AlterID 88, not null)", db.calls.some((c) => c.table === "tally_vouchers" && c.op === "upsert" && c.ignoreDuplicates) && rows.length === 1 && rows[0].alter_id === 88 && rows[0].ledger_entries.length === 3, JSON.stringify(rows));
    ok("its lines were NOT replaced, and no signal, change line or history came from the push", db.rpcs.length === 0 && (db.tables["mirror_change_signal"] ?? []).length === 0 && (db.tables["erp_tally_change_events"] ?? []).length === 0 && !db.calls.some((c) => c.table === "tally_sync_history"));
    ok("the watcher is told it did not land", wired.settled.join() === "false", wired.settled.join());
  }
  {
    // the same race for a provisional row (null AlterID): the update is `where alter_id is null`, so a stamped row is untouched
    const p = payload();
    const db = fakeDb({ seed: { tally_vouchers: [{ guid: guidFor(p), company: CO, alter_id: null, ledger_entries: null, inventory_entries: null }] },
      beforeVoucherWrite: (t) => { t["tally_vouchers"][0].alter_id = 99; t["tally_vouchers"][0].ledger_entries = [1, 2, 3]; } }); wire(db);
    const r = await push2(p);
    const row = db.tables["tally_vouchers"][0];
    ok("a scan stamped the provisional row between the check and the write: the push is good", r.ok && r.stage === "done");
    ok("the update was filtered on alter_id is null, matched nothing, and the scan's row is untouched", db.calls.some((c) => c.table === "tally_vouchers" && c.op === "update" && c.isNull?.includes("alter_id")) && row.alter_id === 99 && row.ledger_entries.length === 3, JSON.stringify(row));
    ok("no lines, signal or change line from the push; watcher told did not land", db.rpcs.length === 0 && (db.tables["mirror_change_signal"] ?? []).length === 0 && wired.settled.join() === "false");
  }
  {
    // a child-row failure inside syncVouchers does not throw: it must still count as failure
    const db = fakeDb({ failChildren: true }); wire(db);
    const r = await push2(payload());
    ok("the lines could not be written (syncVouchers does not throw for that): the push is still good", r.ok && r.stage === "done" && r.errors.length === 0);
    ok("...but the write counts as a FAILURE: logged, and the watcher told it did not land (so the scan is not skipped)", wired.settled.join() === "false" && wired.logs.some((l) => /write failed.*children/i.test(l)), wired.logs.join(" | ") + " " + wired.settled.join());
    ok("...and no history row either", !db.calls.some((c) => c.table === "tally_sync_history"));
  }
  {
    const db = fakeDb({ failUpsert: true }); wire(db);
    const r = await push2(payload());
    ok("a mirror write that is REFUSED by the database: the push is still good", r.ok && r.stage === "done" && r.errors.length === 0);
    ok("no row and no signal came out of it", (db.tables["tally_vouchers"] ?? []).length === 0 && (db.tables["mirror_change_signal"] ?? []).length === 0);
  }
  {
    // A DELETE is not a Create (dummy run, 1-Dec-2026: a Create moves the counter by exactly 1, an Alter by 1, a Delete by 2). Only a Create is
    // ever credited, so a delete, an alter and a cancel push write nothing into the mirror and tell the watcher nothing: their move is scanned.
    const db = fakeDb(); wire(db);
    const p = payload();
    const created = await push2(p);
    const afterCreate = wired.settled.length;
    ok("(setup) the Create is credited once", created.ok && afterCreate === 1 && wired.settled.join() === "true", wired.settled.join());
    const calls0 = db.calls.length;
    const altered = await push2({ ...p, narration: "ZZ TEST altered" } as typeof p & { action?: string });
    ok("an Alter push is good but credits nothing and writes nothing to the mirror", altered.ok && wired.settled.length === afterCreate && db.calls.length === calls0, `${wired.settled.length} ${db.calls.length - calls0}`);
    const deleted = await push2({ ...p, action: "Delete" } as typeof p & { action?: string });
    ok("a Delete push credits nothing and writes nothing to the mirror (its counter move is for the watcher to scan)", deleted.ok && wired.settled.length === afterCreate && db.calls.length === calls0, `${deleted.errors.join("|")} ${wired.settled.length} ${db.calls.length - calls0}`);
  }
  {
    // The push-to-mirror write is fire-and-forget work started INSIDE safePush's held stretch. When it runs on, the stretch is over: it must not
    // keep the stretch's pass (it would bypass the gate's chain), and a withTally of its own must queue like anyone's.
    const tb = await import("../src/services/tallyBusy.js");
    const db = fakeDb(); wire(db);
    const seenCtx: { hold: boolean; gate: string | null; heldNow: boolean; queued: string }[] = [];
    pm.setPushMirror({
      write: async (messages, company) => {
        await new Promise<void>((r) => setTimeout(r, 450));                 // runs on well after safePush returned and the stretch ended
        const c = tb.tallyCtx();
        let queued = "queued";
        try { await gate.withTally(url2, "late", async () => 1); } catch (e) { queued = (e as Error).message; }
        seenCtx.push({ hold: !!c?.hold, gate: c?.gate ?? null, heldNow: tb.isPushHeld(), queued });
        return { ok: true } as never;
      },
      mirrors: () => true, nudge: () => () => {}, log: () => {}, timeoutMs: 5000,
    });
    const r = await push2(payload());
    ok("a push whose mirror write runs on after the stretch: the push is good", r.ok && r.stage === "done");
    ok("the late write sees no hold, no gate step, and nothing held; its own withTally queues without a 'nested' error", seenCtx.length === 1 && !seenCtx[0].hold && seenCtx[0].gate === null && !seenCtx[0].heldNow && seenCtx[0].queued === "queued", JSON.stringify(seenCtx));
  }
  pm.setPushMirror(null);
  await new Promise<void>((r) => server2.close(() => r()));

  // ═══ 5. The watcher ═════════════════════════════════════════════════════════════
  section("5  THE WATCHER: OUR OWN MOVE IS NOT SCANNED TWICE, EVERY DOUBT IS");
  const { ChangeWatcher, watcherOptions, OWN_WRITE_TTL_MS } = cw;
  const OPTS = watcherOptions({});
  const rig = () => {
    const clock = new Clock();
    const r: any = { clock, s: { v: 100, busy: false }, nudges: [] as string[], kicks: 0 };
    r.w = new ChangeWatcher({
      read: async () => ({ vouchers: r.s.v, name: CO }), expectName: () => CO,
      nudge: (side) => { r.nudges.push(side); }, kickMirror: () => { r.kicks++; }, busy: () => r.s.busy,
      log: () => {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    }, OPTS);
    return r as { clock: Clock; s: { v: number; busy: boolean }; nudges: string[]; kicks: number; w: InstanceType<typeof ChangeWatcher> };
  };
  const warm = async (r: ReturnType<typeof rig>) => { r.w.start(); await r.clock.advance(10_000); };
  {
    const r = rig(); await warm(r);
    const settle = r.w.nudge(); r.s.v += 1; settle(true);
    await r.clock.advance(15_000);
    ok("our own written push moved the counter by one: NO scan of the old mirror asked for", r.nudges.length === 0, r.nudges.join());
    ok("…but the ERP mirror loop is still kicked (nothing writes erp_mirror_rows from a push)", r.kicks === 1);
    ok("…and the status counts it as absorbed, not as a trigger skipped silently", r.w.status.absorbed === 1 && r.w.status.triggers === 1);
    r.s.v += 1; await r.clock.advance(15_000);
    ok("a LATER edit by someone else is scanned as always", r.nudges.join() === "vouchers" && r.kicks === 2, r.nudges.join());
  }
  {
    const r = rig(); await warm(r);
    const settle = r.w.nudge(); settle(true); r.s.v += 1;
    await r.clock.advance(15_000);
    ok("the nudge may come before the move is seen: same answer", r.nudges.length === 0 && r.w.status.absorbed === 1);
  }
  {
    const r = rig(); await warm(r);
    const settle = r.w.nudge(); r.s.v += 2; settle(true);
    await r.clock.advance(15_000);
    ok("our push plus a foreign edit in the same burst (two steps, one credit): scanned", r.nudges.join() === "vouchers" && r.w.status.absorbed === 0, r.nudges.join());
  }
  {
    const r = rig(); await warm(r);
    r.s.v += 2;                                            // a DELETE in Tally: the counter moves by 2, and nothing of ours is credited
    await r.clock.advance(15_000);
    ok("a delete (counter +2, no credit) is scanned, never absorbed", r.nudges.join() === "vouchers" && r.w.status.absorbed === 0 && r.kicks === 1, r.nudges.join());
  }
  {
    const r = rig(); await warm(r);
    const settle = r.w.nudge(); r.s.v += 3; settle(true);   // our Create (+1) and a delete in Tally (+2) in one burst
    await r.clock.advance(15_000);
    ok("our Create plus a delete in the same burst (three steps, one credit): scanned, not absorbed", r.nudges.join() === "vouchers" && r.w.status.absorbed === 0, r.nudges.join());
  }
  {
    const r = rig(); await warm(r);
    const s1 = r.w.nudge(), s2 = r.w.nudge(); r.s.v += 2; s1(true); s2(true);
    await r.clock.advance(15_000);
    ok("two of our Creates (two credits, two steps): still absorbed (the +2 of a delete is never mistaken for them, only counted ones are)", r.nudges.length === 0 && r.w.status.absorbed === 1, r.nudges.join());
  }
  {
    const r = rig(); await warm(r);
    const settle = r.w.nudge(); r.s.v += 1; settle(false);
    await r.clock.advance(15_000);
    ok("the write FAILED: the scan goes ahead (that is the catch-up)", r.nudges.join() === "vouchers" && r.w.status.absorbed === 0);
  }
  {
    const r = rig(); await warm(r);
    r.s.v += 1;
    await r.clock.advance(15_000);
    ok("(control) no nudge at all: the scan, exactly as before this change", r.nudges.join() === "vouchers" && r.kicks === 1);
  }
  {
    const r = rig(); await warm(r);
    const settle = r.w.nudge(); r.s.v -= 5; settle(true);
    await r.clock.advance(15_000);
    ok("a counter that went BACK is never read as ours: scanned", r.nudges.join() === "vouchers" && r.w.status.absorbed === 0);
  }
  {
    const r = rig(); await warm(r);
    const settle = r.w.nudge(); settle(true);
    await r.clock.advance(OWN_WRITE_TTL_MS + 5_000);
    r.s.v += 1; await r.clock.advance(15_000);
    ok("a credit that waited too long for its move is dropped: the later move is scanned", r.nudges.join() === "vouchers" && r.w.status.absorbed === 0);
  }
  {
    const r = rig(); await warm(r);
    const finished = r.clock.now();
    r.s.v += 1; await r.clock.advance(20_000);               // a scan is asked for
    const late = r.w.nudge(finished);                         // a push that finished BEFORE that scan: the scan already covered it
    late(true);
    r.s.v += 1; await r.clock.advance(15_000);
    ok("a push already covered by a scan asked for since: its credit is not counted, so a later edit is scanned", r.nudges.length === 2 && r.w.status.absorbed === 0, r.nudges.join());
  }
  {
    const r = rig(); await warm(r);
    const settle = r.w.nudge(); r.s.v += 1;
    await r.clock.advance(9_000);
    ok("while the write is still in flight the scan is HELD (it is not skipped, not asked for)", r.nudges.length === 0 && r.w.status.triggers === 0);
    settle(false);
    await r.clock.advance(3_000);
    ok("the write fails: the held scan is asked for at once", r.nudges.join() === "vouchers" && r.kicks === 1, r.nudges.join());
  }
  {
    const r = rig(); await warm(r);
    r.w.nudge(); r.s.v += 1;                                  // never settled: a lost callback must not hold scans for ever
    await r.clock.advance(40_000);
    ok("a write that never reports back holds the scan only for the hold cap, then the scan goes ahead", r.nudges.join() === "vouchers", r.nudges.join());
  }
  {
    const r = rig();
    const settle = r.w.nudge(); settle(true);
    ok("a watcher that is not running takes no notes and never throws", true);
    await warm(r); r.s.v += 1; await r.clock.advance(15_000);
    ok("(and so scans as always)", r.nudges.join() === "vouchers");
  }

  {
    ok("the follow-up scan defaults to 3 minutes", OPTS.ownRescanMs === 180_000);
    const r = rig(); await warm(r);
    const settle = r.w.nudge(r.clock.now()); r.s.v += 1; settle(true);
    await r.clock.advance(15_000);
    ok("an absorbed move is not scanned now", r.nudges.length === 0 && r.w.status.absorbed === 1);
    await r.clock.advance(150_000);
    ok("...and still not 2.5 minutes later", r.nudges.length === 0);
    await r.clock.advance(60_000);
    ok("...but ONE real voucher scan is asked for about 3 minutes after the push (the pushed row is provisional)", r.nudges.join() === "vouchers", r.nudges.join());
    await r.clock.advance(600_000);
    ok("...once, not again", r.nudges.length === 1);
  }
  {
    // the follow-up scan counts as a scan asked for, and sets the covered-by-a-scan time
    const r = rig(); await warm(r);
    const readBackAt = r.clock.now();
    const settle = r.w.nudge(readBackAt); r.s.v += 1; settle(true);
    await r.clock.advance(15_000);
    ok("(N3) after the absorbed push: one trigger counted, no scan yet", r.w.status.triggers === 1 && r.nudges.length === 0);
    await r.clock.advance(180_000);
    ok("(N3) the follow-up scan is counted in status.triggers like any other", r.nudges.join() === "vouchers" && r.w.status.triggers === 2, `${r.nudges.length} ${r.w.status.triggers}`);
    r.w.nudge(readBackAt)(true);                              // a push whose read-back came before that scan: the scan covered it
    r.s.v += 1; await r.clock.advance(15_000);
    ok("(N3) a late credit from before that scan is ignored, so a foreign edit right after is scanned, not absorbed", r.nudges.length === 2 && r.w.status.absorbed === 1, `${r.nudges.length} ${r.w.status.absorbed}`);
  }
  {
    const r = rig(); await warm(r);
    const settle = r.w.nudge(r.clock.now()); r.s.v += 1; settle(true);
    await r.clock.advance(15_000);
    r.s.v += 1; await r.clock.advance(15_000);   // someone else edits: a normal scan, which reads the pushed voucher too
    ok("a scan asked for sooner (a foreign edit) happens as always", r.nudges.length === 1);
    await r.clock.advance(600_000);
    ok("...and it covers the provisional row, so the follow-up scan is cancelled (no second one)", r.nudges.length === 1, r.nudges.join());
  }
  {
    const r = rig(); await warm(r);
    const settle = r.w.nudge(r.clock.now()); r.s.v += 1; settle(true);
    await r.clock.advance(15_000);
    r.w.stop();
    await r.clock.advance(600_000);
    ok("a stopped watcher asks for no follow-up scan", r.nudges.length === 0);
  }
  {
    // a late nudge, through the real pushMirror path with the read-back time
    const r = rig(); await warm(r);
    let release!: () => void; const gateP = new Promise<void>((res) => { release = res; });
    let seenAt = -1;
    const readBackAt = r.clock.now();
    r.s.v += 1; await r.clock.advance(20_000);        // a scan is asked for BEFORE the mirror write even starts
    pm.setPushMirror({ write: async () => { await gateP; }, mirrors: () => true, nudge: (at) => { seenAt = at; return r.w.nudge(at); }, log: () => {} });
    quiet(); const pr = pm.afterReadBack({ company: CO, voucherType: "Receipt", voucherNumber: "ZZTEST-LATE/1", readBackBlock: block("ZZ-GUID-LATE"), at: readBackAt });
    release(); await pr; loud();
    pm.setPushMirror(null);
    ok("the watcher was given the read-back time, not the time of the nudge", seenAt === readBackAt, `${seenAt} ${readBackAt}`);
    r.s.v += 1; await r.clock.advance(15_000);
    ok("a late nudge after a scan does not linger: a foreign edit right after is SCANNED, not absorbed", r.nudges.length === 2 && r.w.status.absorbed === 0, r.nudges.join());
  }

  rmSync(tmp, { recursive: true, force: true });
  say(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { loud(); console.error(e); process.exit(1); });
