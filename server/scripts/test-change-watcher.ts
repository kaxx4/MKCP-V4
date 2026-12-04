/**
 * P2.1: the change watcher. OFFLINE: no Tally, no Supabase, no socket. A fake Tally answers through the real `tallyPost()` (mock transport),
 * and a fake clock drives every timer, so the whole suite runs in a few seconds and is exact, not "about".
 *
 *   npx tsx server/scripts/test-change-watcher.ts
 *
 * What it proves, one section each:
 *   1  the pieces on their own: the flag (OFF unless CHANGE_WATCHER=on), the back-off schedule
 *   2  the watcher alone: a baseline triggers nothing; a move triggers exactly one scan after the quiet time; moves inside the window still
 *      give one; the 15 s cap; a busy flag defers (and no read is sent while busy); a read error never triggers and backs off 3, 6, 12 ...
 *      60 s; a move made during an outage is still seen; a reply about another company is a failed read, not a move; health: healthy after
 *      the first good read, falls back after 5 minutes of failed reads (one log line, visible in the status), re-arms when reads work again
 *   3  the real RealtimeSync + ChangeDetector + the counter read against the fake Tally: an edit gives one scan within 6 s; a burst gives one;
 *      a busy flag pauses reads; an outage gives no scan, then the fall back puts the timed scans back, then recovery re-arms; masters keep
 *      their own per-tick poll; an idle hour gives no voucher scan but the safety tick; AltMstId is never asked for
 *   4  the flag off (the default): today's timed scans, request for request, against the same schedule the old code kept; the ERP mirror
 *      loop's timing identical (no 2 s retry, no gating)
 *   5  the ERP mirror loop while the watcher is healthy: a nudge runs one pass now; a failed nudged pass is retried at the loop's own timer;
 *      an Owner-accepted drop, a queued re-pull and the night check still run within the old 5-minute bound; the safety interval; not lost
 *      while the queue loop is busy
 *   6  the counter request itself: byte-identical to the proven one, no AltMstId, the probe is written but never called; quiet logging
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as http from "node:http";
import * as net from "node:net";

// ── Purity: no Supabase, no real sockets ──────────────────────────────────────────
process.env.MKCP_OFFLINE = "true";
for (const k of Object.keys(process.env)) {
  if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_(TALLY_ROLE|PRACTICE_|PRIMARY_MODE|ERP_)/.test(k) || k === "CHANGE_WATCHER") delete process.env[k];
}
/* The four live-sync switches are on by default since 1.5.35 (owner, 4-Dec-2026); this suite was written for the old default, so it sets them off on purpose and turns one on only where a case says so. */
for (const k of ["CHANGE_WATCHER", "DELETION_CHECK", "PUSH_HOLD", "PUSH_MIRROR_NOW"]) process.env[k] = "off";
const REAL_SOCKET_ERROR = "REAL SOCKET ATTEMPTED: this test must never connect to Tally or Supabase";
const refuseSocket = (): never => { throw new Error(REAL_SOCKET_ERROR); };
(http as any).request = refuseSocket;
(http as any).get = refuseSocket;
(net.Socket.prototype as any).connect = refuseSocket;
(globalThis as any).fetch = refuseSocket;

const here = dirname(fileURLToPath(import.meta.url));

// ── Tiny assertion kit; console noise from the code under test is muted ──────────
let pass = 0, fail = 0;
const realLog = console.log.bind(console);
const say = (s: string) => process.stdout.write(s + "\n");
const ok = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; say(`  ok    ${label}`); } else { fail++; say(`  FAIL  ${label}${detail ? "  -  " + detail : ""}`); }
};
const section = (s: string) => say(`\n  ${s}\n  ${"-".repeat(66)}`);
const quiet = () => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; };
const loud = () => { console.log = realLog; };
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise<void>((r) => setImmediate(r)); };

// ── A fake clock: timers fire in order as time is advanced ──────────────────────
class Clock {
  t = 1_800_000_000_000;
  timers: { due: number; fn: () => void; seq: number }[] = [];
  delays: number[] = [];
  private seq = 0;
  now = () => this.t;
  setTimer = (fn: () => void, ms: number): unknown => {
    const h = { due: this.t + ms, fn, seq: ++this.seq };
    this.delays.push(ms);
    this.timers.push(h);
    return h;
  };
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

async function main(): Promise<void> {
  const [
    cw, tc, rtMod, tallyMock, tallyLog, busy, pr, statusRoutine,
  ] = await Promise.all([
    import("../src/services/changeWatcher.js"), import("../src/services/tallyCounters.js"), import("../src/services/realtimeSync.js"),
    import("../src/services/tallyMock.js"), import("../src/services/tallyLog.js"), import("../src/services/tallyBusy.js"),
    import("../src/services/primaryRunner.js"), import("../src/services/statusRoutine.js"),
  ]);
  const LOG_PATH = join(tmpdir(), "mkcp-test-change-watcher-log.jsonl");
  tallyLog.configureTallyLog(LOG_PATH);
  const { ChangeWatcher, changeWatcherOn, watcherBackoffMs, watcherOptions } = cw;
  const OPTS = watcherOptions({});   // 3 s poll, 3 s quiet, 15 s cap, 60 s back-off ceiling, 5 minutes to fall back

  // ═══ 1. The pieces on their own ═════════════════════════════════════════════════
  section("1. THE PIECES: THE FLAG (OFF BY DEFAULT) AND THE BACK-OFF");
  /* Owner, 4-Dec-2026 (1.5.35): on by default; only an explicit off turns it off. */
  ok("CHANGE_WATCHER unset: ON (owner, 4-Dec-2026)", changeWatcherOn({}));
  ok("CHANGE_WATCHER empty: on", changeWatcherOn({ CHANGE_WATCHER: "" }));
  ok("CHANGE_WATCHER=off: off", !changeWatcherOn({ CHANGE_WATCHER: "off" }));
  ok("CHANGE_WATCHER=on: on", changeWatcherOn({ CHANGE_WATCHER: "on" }));
  ok("CHANGE_WATCHER=ON with spaces: on", changeWatcherOn({ CHANGE_WATCHER: " ON " }));
  ok("anything but off is on (1, true, yes, enabled)", ["1", "true", "yes", "enabled"].every((v) => changeWatcherOn({ CHANGE_WATCHER: v })));
  ok("this run sets it off on purpose (the timed-scan cases below are the old behaviour), so off", !changeWatcherOn());
  /* Owner, 4-Dec-2026 (1.5.36): the old mirror loop starts whenever the watcher is on, unless REALTIME_SYNC_ENABLED says no; never on a copy. */
  {
    const rs = rtMod.realtimeSyncStart;
    ok("old mirror loop: REALTIME_SYNC_ENABLED=true starts it, as before (even with the watcher off)", rs({ REALTIME_SYNC_ENABLED: "true", CHANGE_WATCHER: "off" }).start);
    ok("old mirror loop: unset with the watcher on (the default): started", rs({}).start && rs({ CHANGE_WATCHER: "on" }).start);
    ok("old mirror loop: REALTIME_SYNC_ENABLED=false, off, 0 or no keeps it off although the watcher is on", ["false", "off", "0", "no", " FALSE "].every((v) => !rs({ REALTIME_SYNC_ENABLED: v }).start));
    ok("old mirror loop: unset with the watcher off: not started (exactly as before)", !rs({ CHANGE_WATCHER: "off" }).start);
    ok("old mirror loop: a sandbox copy or an offline machine is never started on the watcher's say-so", !rs({ MKCP_TALLY_ROLE: "sandbox" }).start && !rs({ MKCP_OFFLINE: "true" }).start && /sandbox/.test(rs({ MKCP_TALLY_ROLE: "sandbox" }).why));
    const idx = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/index.ts"), "utf8");
    ok("index.ts asks realtimeSyncStart at boot, and the old \"only when =true\" test is gone", /const rs = realtimeSyncStart\(\);\s*if \(rs\.start\) void realtime\.start\(\);/.test(idx) && !/process\.env\.REALTIME_SYNC_ENABLED === "true"/.test(idx));
  }
  ok("back-off is 3, 6, 12, 24, 48, 60, 60 s", [1, 2, 3, 4, 5, 6, 7].map((n) => watcherBackoffMs(n, 3000, 60_000)).join() === "3000,6000,12000,24000,48000,60000,60000");
  ok("no failures: the normal 3 s gap", watcherBackoffMs(0, 3000, 60_000) === 3000);
  ok("the options default to 3 s poll, 3 s quiet, 15 s cap, 5 minutes to fall back", OPTS.pollMs === 3000 && OPTS.debounceMs === 3000 && OPTS.capMs === 15_000 && OPTS.fallbackMs === 300_000);

  // ═══ 2. The watcher alone, with a scripted reader ═══════════════════════════════
  section("2. THE WATCHER ALONE (scripted counter, fake clock)");
  interface Rig { clock: Clock; w: InstanceType<typeof ChangeWatcher>; s: { v: number; name: string; fail: boolean; timeout: boolean; noVoucher: boolean; busy: boolean; active: boolean }; nudges: string[]; kicks: number; reads: number; health: boolean[]; logs: string[] }
  const rig = (): Rig => {
    const clock = new Clock();
    const r = { clock, s: { v: 100, name: "ZZ TEST CO", fail: false, timeout: false, noVoucher: false, busy: false, active: true }, nudges: [] as string[], kicks: 0, reads: 0, health: [] as boolean[], logs: [] as string[] } as Rig;
    r.w = new ChangeWatcher({
      read: async () => { r.reads++; if (r.s.fail) throw new Error("connect ECONNREFUSED"); if (r.s.timeout) throw new Error("Tally timeout: MkAlterId took longer than 30s"); return { vouchers: r.s.noVoucher ? null : r.s.v, name: r.s.name }; },
      expectName: () => "ZZ TEST CO",
      nudge: (side) => { r.nudges.push(side); },
      kickMirror: () => { r.kicks++; },
      busy: () => r.s.busy,
      active: () => r.s.active,
      onHealth: (h) => { r.health.push(h); },
      log: (l) => { r.logs.push(l); }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    }, OPTS);
    return r;
  };

  {
    const r = rig(); r.w.start();
    await r.clock.advance(60_000);
    ok("a quiet minute: about 20 reads, no scan asked for, the first read is only the baseline", r.reads >= 19 && r.reads <= 21 && r.nudges.length === 0 && r.kicks === 0, `reads ${r.reads}`);
    ok("health: not healthy before the first good read, healthy after it, announced once", r.health.join() === "true" && r.w.status.healthy);
  }
  {
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.v++;
    await r.clock.advance(2_900);
    ok("a counter move: nothing yet inside the quiet time", r.nudges.length === 0);
    await r.clock.advance(7_000);
    ok("then exactly one scan of the vouchers, and the ERP mirror kicked once", r.nudges.join() === "vouchers" && r.kicks === 1, r.nudges.join());
    ok("the status shows the trigger", r.w.status.triggers === 1 && r.w.status.pending === null);
    await r.clock.advance(60_000);
    ok("and nothing more while it stays quiet", r.nudges.length === 1 && r.kicks === 1);
  }
  {
    // moves 3 s apart: each is seen at a poll, the quiet time restarts each time, so ONE scan 3 s after the last
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.v++; await r.clock.advance(3000);
    r.s.v++; await r.clock.advance(3000);
    r.s.v++; await r.clock.advance(2500);
    ok("repeated moves inside the window: no scan while edits keep coming", r.nudges.length === 0, r.nudges.join());
    await r.clock.advance(10_000);
    ok("then exactly one scan, not three", r.nudges.length === 1 && r.kicks === 1, `${r.nudges.length}`);
  }
  {
    // an edit every 3 s for a minute: the 15 s cap forces a scan; the rest forms the next burst
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    const times: number[] = [];
    const orig = r.w["deps"].nudge;
    r.w["deps"].nudge = (side) => { times.push(r.clock.t); orig(side); };
    const start = r.clock.t;
    for (let i = 0; i < 20; i++) { r.s.v++; await r.clock.advance(3000); }
    ok("a non-stop stream of edits: the first scan comes by the 15 s cap, not never", times.length >= 1 && times[0] - start <= 15_000 + 3000, `first at +${times[0] - start} ms`);
    ok("and the stream is cut into a few scans, not one per edit", times.length >= 2 && times.length <= 5, `${times.length} scans for 20 edits`);
  }
  {
    // busy at fire time defers; no read is sent while busy
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.v++; await r.clock.advance(3100);            // moved and seen; quiet time running
    r.s.busy = true;
    const readsBefore = r.reads;
    await r.clock.advance(20_000);
    ok("a busy flag at fire time: the scan waits", r.nudges.length === 0, r.nudges.join());
    ok("and no counter read is sent while busy", r.reads === readsBefore, `${r.reads - readsBefore} reads`);
    ok("the skips are counted", r.w.status.skipped.busy > 0);
    r.s.busy = false;
    await r.clock.advance(2_000);
    ok("the flag clears: the deferred scan is asked for, once", r.nudges.join() === "vouchers" && r.kicks === 1, r.nudges.join());
  }
  {
    // a move made while busy is seen afterwards (the comparison is with the last value seen, not a clock)
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.busy = true; r.s.v += 3;
    await r.clock.advance(30_000);
    ok("a move made during a busy spell: nothing while busy", r.nudges.length === 0);
    r.s.busy = false;
    await r.clock.advance(8_000);
    ok("seen after it, and one scan follows the quiet time", r.nudges.join() === "vouchers", r.nudges.join());
  }
  {
    // read errors: no trigger, back-off 3 6 12 24 48 60 60
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.fail = true;
    r.clock.delays.length = 0;
    await r.clock.advance(250_000);                  // under the 5 minutes: still healthy, no fall back
    const gaps = r.clock.delays.filter((d) => d > 0);
    ok("read errors never trigger a scan", r.nudges.length === 0 && r.kicks === 0);
    ok("the waits between failed reads are 3, 6, 12, 24, 48 s then 60 s", gaps.slice(0, 7).join() === "3000,6000,12000,24000,48000,60000,60000", gaps.slice(0, 7).join());
    ok("the failure is on the status", r.w.status.fails >= 6 && /ECONNREFUSED/.test(r.w.status.lastError ?? ""));
    ok("under 5 minutes of failures it is still healthy (no fall back yet)", r.w.status.healthy && r.health.join() === "true");
    // and a move made during the outage is still seen when it ends
    r.s.v += 2; r.s.fail = false;
    await r.clock.advance(70_000);
    ok("the outage ends: the move made during it is seen, one scan", r.nudges.join() === "vouchers", r.nudges.join());
    ok("the failure count is cleared", r.w.status.fails === 0 && r.w.status.lastError === null && r.w.status.fallbacks === 0);
  }
  {
    // the fall back after 5 minutes of failures, and the re-arm
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.fail = true;
    await r.clock.advance(4 * 60_000);
    ok("4 minutes of failed reads: still healthy", r.w.status.healthy && r.w.status.fallbacks === 0);
    await r.clock.advance(2 * 60_000);
    ok("past 5 minutes: it falls back, once (the mirrors are told it is not healthy)", !r.w.status.healthy && r.w.status.fallbacks === 1 && r.health.join() === "true,false", r.health.join());
    ok("one log line says so, and the status says when", r.logs.filter((l) => /falling back/.test(l)).length === 1 && !!r.w.status.fellBackAt);
    await r.clock.advance(10 * 60_000);
    ok("it keeps trying, but falls back only once and asks for nothing", r.w.status.fallbacks === 1 && r.health.join() === "true,false" && r.nudges.length === 0);
    r.s.fail = false;
    await r.clock.advance(70_000);
    ok("reads work again: it is healthy again, announced (re-armed)", r.w.status.healthy && r.health.join() === "true,false,true", r.health.join());
    r.w.stop();
    ok("stop(): the mirrors are handed back to their own timers", !r.w.status.healthy && r.health.join() === "true,false,true,false", r.health.join());
  }
  {
    // A DELETE moves the counter too (dummy run, 1-Dec-2026: by 2; a Create or an Alter by 1). The watcher sees it as a move and asks for a scan.
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.v += 2;                                        // a delete
    await r.clock.advance(12_000);
    ok("a delete (the counter moves by 2) is a move: exactly one scan asked for, not absorbed", r.nudges.join() === "vouchers" && r.kicks === 1, r.nudges.join());
    r.s.v += 1;                                        // a create or an alter
    await r.clock.advance(12_000);
    ok("a create or an alter (by 1) is one more", r.nudges.length === 2 && r.kicks === 2);
    r.w.stop();
  }
  {
    // Slow Tally is not broken Tally: reads that time out do not flip the mirrors to blind scans for 15 minutes; real errors still do at 5
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.timeout = true;
    await r.clock.advance(6 * 60_000);
    ok("6 minutes of reads that only time out: still healthy, no fall back yet (Tally is slow, not wrong)", r.w.status.healthy && r.w.status.fallbacks === 0 && r.w.status.slowReads > 0 && r.nudges.length === 0, `${r.w.status.fallbacks} ${r.w.status.slowReads}`);
    ok("...but the status says slow from the first timeout (a frozen Tally must be visible within minutes), with when", r.w.status.slow && !!r.w.status.lastSlowAt);
    ok("the first one was logged as slow, once, and after 2 minutes of only timeouts a warning says slow or frozen, once", r.logs.filter((l) => /too slow/.test(l)).length === 1 && r.logs.filter((l) => /slow or frozen/.test(l)).length === 1, r.logs.join(" / "));
    await r.clock.advance(3 * 60_000);
    ok("after 8 minutes of nothing but timeouts it does fall back (a stuck Tally must not leave the mirrors waiting for ever)", !r.w.status.healthy && r.w.status.fallbacks === 1, `${r.w.status.fallbacks}`);
    r.s.timeout = false;
    await r.clock.advance(70_000);
    ok("a read that answers, however late, is good: healthy again, and no longer slow", r.w.status.healthy && r.w.status.fails === 0 && !r.w.status.slow);
    r.w.stop();
  }
  {
    // a timeout run that turns into real errors falls back at 5 minutes, counted from the first failure
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.timeout = true;
    await r.clock.advance(3 * 60_000);
    r.s.timeout = false; r.s.fail = true;
    await r.clock.advance(3 * 60_000);
    ok("timeouts followed by real errors: falls back once 5 minutes have passed since the first failure", !r.w.status.healthy && r.w.status.fallbacks === 1);
    r.w.stop();
  }
  {
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.noVoucher = true;
    await r.clock.advance(60_000);
    ok("a reply with no voucher counter is an error, never a 'no change'", r.nudges.length === 0 && r.w.status.fails > 0 && /no voucher counter/.test(r.w.status.lastError ?? ""));
  }
  {
    // a company switch in Tally: the reply names another company, whose counter is a different number
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.name = "ZZ OTHER CO"; r.s.v = 5;
    await r.clock.advance(30_000);
    ok("a reply about another company is a failed read, never a move", r.nudges.length === 0 && r.w.status.fails > 0 && /another company/.test(r.w.status.lastError ?? ""), r.w.status.lastError ?? "");
    r.s.name = "zz test co "; r.s.v = 100;               // back to ours (case and stray spaces do not matter), unchanged
    await r.clock.advance(70_000);
    ok("back on our company with the same counter: no scan", r.nudges.length === 0 && r.w.status.fails === 0);
    r.s.name = ""; r.s.v = 101;
    await r.clock.advance(12_000);
    ok("a reply that carries no name cannot be checked and is read as before", r.nudges.join() === "vouchers");
  }
  {
    const r = rig(); r.s.active = false; r.w.start();
    await r.clock.advance(60_000);
    ok("nothing listening: no read at all", r.reads === 0 && r.w.status.skipped.idle > 0);
    r.s.active = true;
    await r.clock.advance(4_000);
    ok("someone starts listening: reading begins", r.reads > 0);
  }
  {
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.v++; await r.clock.advance(3100);
    r.w.stop();
    await r.clock.advance(60_000);
    ok("stop() cancels a scan that was waiting for the quiet time", r.nudges.length === 0 && r.clock.timers.length === 0);
  }

  // ═══ 3. Real RealtimeSync + ChangeDetector + counter read, against a fake Tally ═══
  section("3. THE REAL OLD MIRROR LOOP, DRIVEN BY THE WATCHER, AGAINST A FAKE TALLY");
  interface Req { at: number; id: string; type?: string; since?: number; xml: string }
  const mkTally = (clock: Clock) => {
    const st = { seq: 100, vch: 100, mst: 90, vouchers: [{ alter: 100, no: "ZZ-1" }], ledgers: [{ alter: 90 }], failCounters: false, log: [] as Req[] };
    const COMPANY = "ZZ TEST CO";
    const head = `<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>`;
    const tail = `</COLLECTION></DATA></BODY></ENVELOPE>`;
    tallyMock.installMock(async (_url, xml) => {
      const id = /<ID>([^<]*)<\/ID>/.exec(xml)?.[1] ?? "";
      const type = /<COLLECTION\b[^>]*>\s*<TYPE>([^<]*)<\/TYPE>/.exec(xml)?.[1];
      const since = /\$AlterID &gt; (\d+)/.exec(xml)?.[1];
      st.log.push({ at: clock.t, id, type, since: since === undefined ? undefined : Number(since), xml });
      if (id === "List of Companies") return `${head}<COMPANY NAME="${COMPANY}"><STARTINGFROM>20260401</STARTINGFROM></COMPANY>${tail}`;
      if (id === "MkAlterId") {
        if (st.failCounters) throw new Error("connect ECONNREFUSED 127.0.0.1:9000");
        // like the real thing: only what was asked for comes back (the proven request names Name and AltVchId, not AltMstId)
        return `${head}<COMPANY NAME="${COMPANY}"><NAME TYPE="String">${COMPANY}</NAME><ALTVCHID TYPE="Number">${st.vch}</ALTVCHID>${/AltMstId/i.test(xml) ? `<ALTMSTID>${st.mst}</ALTMSTID>` : ""}</COMPANY>${tail}`;
      }
      if (id === "MkChanged") {
        const above = Number(since ?? 0);
        if (type === "Voucher") return head + st.vouchers.filter((v) => v.alter > above).map((v) => `<VOUCHER><ALTERID>${v.alter}</ALTERID><VOUCHERNUMBER>${v.no}</VOUCHERNUMBER></VOUCHER>`).join("") + tail;
        if (type === "Ledger") return head + st.ledgers.filter((l) => l.alter > above).map((l) => `<LEDGER><ALTERID>${l.alter}</ALTERID></LEDGER>`).join("") + tail;
        return head + tail;
      }
      throw new Error(`the fake Tally was sent something it does not know: ${id}`);
    });
    return {
      st,
      editVoucher() { st.seq++; st.vch = st.seq; st.vouchers.push({ alter: st.seq, no: `ZZ-${st.seq}` }); },
      editMaster() { st.seq++; st.mst = st.seq; st.ledgers.push({ alter: st.seq }); },
      voucherScans: () => st.log.filter((r) => r.id === "MkChanged" && r.type === "Voucher" && (r.since ?? 0) > 0),
      /* A voucher scan (ChangeDetector.whatChanged) asks for vouchers, ledgers and items together; the masters poll asks for ledgers and items. So the
         masters-only polls are the ledger reads that did not come with a voucher read. */
      mastersPolls: () => st.log.filter((r) => r.id === "MkChanged" && r.type === "Ledger" && (r.since ?? 0) > 0).length - st.log.filter((r) => r.id === "MkChanged" && r.type === "Voucher" && (r.since ?? 0) > 0).length,
      counterReads: () => st.log.filter((r) => r.id === "MkAlterId"),
    };
  };
  const fakeOrch = () => {
    const calls = { vouchers: 0, masters: 0 };
    return {
      calls,
      orch: {
        syncChangedVouchers: async () => { calls.vouchers++; return { tallymessage: [] }; },
        syncMastersOnly: async () => { calls.masters++; return { success: true }; },
      } as never,
    };
  };

  quiet();
  {
    const clock = new Clock();
    const tally = mkTally(clock);
    const { orch, calls } = fakeOrch();
    const rt = new rtMod.RealtimeSync("http://fake.invalid:9000", orch, null, { tickMs: 30_000, now: clock.now });
    await rt.start();
    let kicks = 0;
    const w = new ChangeWatcher({
      read: () => statusRoutine.readCounters("http://fake.invalid:9000", "ZZ TEST CO"),
      expectName: () => "ZZ TEST CO",
      nudge: (s) => rt.nudge(s), kickMirror: () => { kicks++; },
      busy: () => busy.isTallyBusy() || rt.isBusy(), onHealth: (h) => rt.setWatched(h),
      log: () => {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    }, OPTS);
    const interval = async (n: number) => { for (let i = 0; i < n; i++) await (rt as any).tick(); };   // the 30 s timer, by hand

    loud();
    ok("before the watcher has read anything the old mirror is NOT watched (timed scans as before)", !rt.getStatus().watched);
    quiet();
    w.start();
    await clock.advance(10_000);
    loud();
    ok("after the first good counter read it is watched", rt.getStatus().watched && w.status.healthy);
    quiet();
    await interval(1);                                  // the start-up catch-up: one voucher scan, because nothing has been scanned yet
    loud();
    ok("start-up: one catch-up voucher scan (edits made while the agent was down are above the cursor)", tally.voucherScans().length === 1 && rt.getStatus().voucherChecksBy.safety === 1, `${tally.voucherScans().length}`);
    quiet();
    const base = { v: tally.voucherScans().length, c: tally.counterReads().length };

    // an edit
    const editAt = clock.t;
    tally.editVoucher();
    await clock.advance(12_000);
    const scans = tally.voucherScans().slice(base.v);
    loud();
    ok("an edit gives exactly one voucher scan", scans.length === 1 && calls.vouchers === 1 && kicks === 1, `scans ${scans.length}, orchestrator ${calls.vouchers}, kicks ${kicks}`);
    ok("within 6 s of the edit", scans.length === 1 && scans[0].at - editAt <= 6_000, scans[0] ? `${scans[0].at - editAt} ms` : "no scan");
    ok("the scan read above the cursor and found the edited voucher", scans.length === 1 && (scans[0].since ?? 0) === 100 && rt.getStatus().cursor?.transactionId === tally.st.vch, `cursor ${rt.getStatus().cursor?.transactionId}`);
    quiet();

    // a burst: three edits two seconds apart, one scan
    const b0 = tally.voucherScans().length;
    tally.editVoucher(); await clock.advance(2_000);
    tally.editVoucher(); await clock.advance(2_000);
    tally.editVoucher(); await clock.advance(15_000);
    loud();
    ok("a burst of three edits two seconds apart gives one scan", tally.voucherScans().length - b0 === 1, `${tally.voucherScans().length - b0}`);
    ok("and it caught all three (the cursor is at Tally's counter)", rt.getStatus().cursor?.transactionId === tally.st.vch);
    quiet();

    // busy: a push holds Tally for 20 s; no counter reads, no scan; then one scan
    const c0 = tally.counterReads().length, b1 = tally.voucherScans().length;
    busy.beginTallyWork();
    tally.editVoucher();
    await clock.advance(20_000);
    loud();
    ok("while a push or sync holds Tally: no counter read and no scan", tally.counterReads().length === c0 && tally.voucherScans().length === b1);
    quiet();
    busy.endTallyWork();
    await clock.advance(10_000);
    loud();
    ok("it ends: the edit made meanwhile is seen and scanned once", tally.voucherScans().length - b1 === 1, `${tally.voucherScans().length - b1}`);
    quiet();

    // an outage that outlasts the fall back
    const b2 = tally.voucherScans().length;
    tally.st.failCounters = true;
    tally.editVoucher();
    await clock.advance(120_000);
    loud();
    ok("Tally not answering the counter read: no scan, however long", tally.voucherScans().length === b2 && w.status.fails > 0);
    const gapsMs = tally.counterReads().filter((r) => r.at > clock.t - 119_000).map((r, i, a) => (i ? r.at - a[i - 1].at : 0)).filter(Boolean);
    ok("and the reads back off (gaps grow to 60 s)", gapsMs.length >= 4 && gapsMs[gapsMs.length - 1] >= 48_000 && gapsMs[0] <= 12_000, gapsMs.join());
    ok("two minutes in: still watched", rt.getStatus().watched);
    quiet();
    await clock.advance(4 * 60_000);
    loud();
    ok("past 5 minutes of failed reads: the old mirror is handed back to its timed scans (and says so)", !rt.getStatus().watched && !w.status.healthy && w.status.fallbacks === 1);
    quiet();
    const timedBefore = rt.getStatus().voucherChecksBy.timed;
    await interval(4);
    loud();
    ok("and with the fall back its timed scans work again, finding the edit the counter read could not tell it about", rt.getStatus().voucherChecksBy.timed > timedBefore && rt.getStatus().cursor?.transactionId === tally.st.vch, `timed ${rt.getStatus().voucherChecksBy.timed}`);
    quiet();
    tally.st.failCounters = false;
    await clock.advance(70_000);
    loud();
    ok("Tally answers again: watched again", rt.getStatus().watched && w.status.healthy);
    quiet();

    // masters: still their own per-tick poll, no master counter involved
    const v3 = tally.voucherScans().length, m3 = tally.mastersPolls(), mc = calls.masters;
    tally.editMaster();
    await interval(1);
    loud();
    ok("a masters edit is found by the old per-tick masters poll (one refresh), with no voucher scan", tally.mastersPolls() - m3 === 1 && calls.masters - mc === 1 && tally.voucherScans().length === v3,
      `polls ${tally.mastersPolls() - m3}, refreshes ${calls.masters - mc}, vouchers ${tally.voucherScans().length - v3}`);
    quiet();

    /* Owner, 4-Dec-2026: a scan the voucher counter asked for goes straight to the vouchers; the masters check before it only delayed it. */
    const v6 = tally.voucherScans().length, m6 = tally.mastersPolls(), mc6 = calls.masters;
    tally.editMaster(); tally.editVoucher();
    await clock.advance(12_000);
    loud();
    ok("a voucher-counter nudge runs its voucher scan with NO masters check before it (no masters poll, no refresh)",
      tally.voucherScans().length - v6 === 1 && tally.mastersPolls() === m6 && calls.masters === mc6, `scans ${tally.voucherScans().length - v6}, polls ${tally.mastersPolls() - m6}, refreshes ${calls.masters - mc6}`);
    quiet();
    await interval(1);
    loud();
    ok("...and the master edited meanwhile is found by the next interval tick's own poll (one refresh)", tally.mastersPolls() - m6 === 1 && calls.masters - mc6 === 1, `polls ${tally.mastersPolls() - m6}, refreshes ${calls.masters - mc6}`);
    quiet();
    const m7 = tally.mastersPolls(), v7 = tally.voucherScans().length;
    rt.nudge("both");
    await flush();
    loud();
    ok("a nudge that names masters too (\"both\", a person's Sync now) still checks masters before its voucher scan", tally.mastersPolls() - m7 === 1 && tally.voucherScans().length - v7 === 1, `polls ${tally.mastersPolls() - m7}, scans ${tally.voucherScans().length - v7}`);
    quiet();

    // a person's Sync now
    const v4 = tally.voucherScans().length;
    rt.nudge();
    await flush();
    loud();
    ok("a nudge (a push or a person's Sync now) runs one scan at once, without waiting for the 30 s tick", tally.voucherScans().length - v4 === 1);
    quiet();

    // an idle hour (less one minute): the counter is read every 3 s, and only the 30-minute safety tick scans vouchers
    const v5 = tally.voucherScans().length, c5 = tally.counterReads().length, trig0 = rt.getStatus().voucherChecksBy.trigger, saf0 = rt.getStatus().voucherChecksBy.safety, m5 = tally.mastersPolls(), timed5 = rt.getStatus().voucherChecksBy.timed;
    for (let i = 0; i < 59; i++) {
      for (let j = 0; j < 10; j++) await clock.advance(3_000);
      await interval(1);                               // a 30 s tick, by hand
      for (let j = 0; j < 10; j++) await clock.advance(3_000);
      await interval(1);                               // and the second of the minute
    }
    loud();
    const idleScans = tally.voucherScans().length - v5;
    const sinceCatchUp = rt.getStatus().voucherChecksBy.safety - saf0;
    ok("an idle 59 minutes: about 1180 counter reads", tally.counterReads().length - c5 >= 1170 && tally.counterReads().length - c5 <= 1190, `${tally.counterReads().length - c5}`);
    ok("and no voucher scan but the 30-minute safety tick (one in 59 minutes)", idleScans === 1 && sinceCatchUp === 1 && rt.getStatus().voucherChecksBy.trigger === trig0, `scans ${idleScans}, safety ${sinceCatchUp}`);
    ok("masters kept their own poll, once per tick (118)", tally.mastersPolls() - m5 === 118, `${tally.mastersPolls() - m5}`);
    ok("and none of them is a blind timed scan", rt.getStatus().voucherChecksBy.timed === timed5);
    ok("AltMstId was never asked for, in any request of this whole section", tally.st.log.every((r) => !/AltMstId/i.test(r.xml)) && tally.st.log.every((r) => r.id !== "MkAltMstProbe"));
    quiet();

    w.stop(); rt.stop(); tallyMock.uninstallMock();
  }

  // ═══ 4. The flag off (the default): today's timed scans, exactly ═════════════════
  loud();
  section("4. THE FLAG OFF (THE DEFAULT): TODAY'S TIMED SCANS, REQUEST FOR REQUEST");
  quiet();
  {
    const clock = new Clock();
    const tally = mkTally(clock);
    const { orch } = fakeOrch();
    const rt = new rtMod.RealtimeSync("http://fake.invalid:9000", orch, null, { tickMs: 30_000, voucherEvery: 2, voucherMaxEveryMs: 300_000, now: clock.now });
    await rt.start();                                   // never setWatched(true): this is what the off switch leaves
    const TICKS = 118;                                  // 59 minutes of 30 s ticks
    for (let i = 0; i < TICKS; i++) await (rt as any).tick();
    // The schedule the old code kept, from its own pure step function: first check at tick 1, then every `step` ticks, the wait doubling every third empty check.
    let next = 0, idle = 0, expected = 0;
    for (let t = 1; t <= TICKS; t++) if (t >= next) { expected++; idle++; next = t + rtMod.nextVoucherStep(2, 10, idle); }
    loud();
    ok(`timed mode: the voucher scans over ${TICKS} ticks equal the old schedule (${expected})`, tally.voucherScans().length === expected, `${tally.voucherScans().length} vs ${expected}`);
    ok("timed mode: masters are polled on every tick", tally.mastersPolls() === TICKS, `${tally.mastersPolls()}`);
    ok("timed mode: no counter is read (the watcher is not running)", tally.counterReads().length === 0);
    ok("timed mode: every scan is counted as timed", rt.getStatus().voucherChecksBy.timed === expected && rt.getStatus().voucherChecksBy.trigger === 0 && !rt.getStatus().watched);
    const before = tally.voucherScans().length;
    quiet();
    rt.nudge();                                         // today's nudge: the next tick checks vouchers, and the fast rate returns
    await (rt as any).tick();
    loud();
    ok("timed mode: nudge() brings the next check forward, as before", tally.voucherScans().length - before === 1);
    quiet();
    tally.editVoucher();
    for (let i = 0; i < 4; i++) await (rt as any).tick();
    loud();
    ok("timed mode: an edit is still found by the timed scan", rt.getStatus().cursor?.transactionId === tally.st.vch);
    quiet();
    rt.stop(); tallyMock.uninstallMock();
  }
  {
    // Going back: a watched loop switched to unwatched resumes timed scans.
    const clock = new Clock();
    const tally = mkTally(clock);
    const { orch } = fakeOrch();
    const rt = new rtMod.RealtimeSync("http://fake.invalid:9000", orch, null, { tickMs: 30_000, now: clock.now });
    await rt.start();
    rt.setWatched(true);
    await (rt as any).tick();                           // catch-up
    const n0 = tally.voucherScans().length;
    for (let i = 0; i < 6; i++) await (rt as any).tick();
    const quietWatched = tally.voucherScans().length - n0;
    rt.setWatched(false);
    for (let i = 0; i < 6; i++) await (rt as any).tick();
    loud();
    ok("watched and idle: six ticks, no voucher scan; unwatched again: the timed scans are back", quietWatched === 0 && tally.voucherScans().length - n0 > 0, `${quietWatched} then ${tally.voucherScans().length - n0}`);
    quiet();
    rt.stop(); tallyMock.uninstallMock();
  }
  {
    // a delete on the real old mirror: the counter moves, a trigger scan runs, finds no changed voucher, applies nothing and does not fail
    const clock = new Clock();
    const tally = mkTally(clock);
    const { orch, calls } = fakeOrch();
    const rt = new rtMod.RealtimeSync("http://fake.invalid:9000", orch, null, { tickMs: 30_000, now: clock.now });
    await rt.start();
    rt.setWatched(true);
    await (rt as any).tick();                           // catch-up
    const trig0 = rt.getStatus().voucherChecksBy.trigger;
    tally.st.seq += 2; tally.st.vch = tally.st.seq;     // a delete: the counter moves by 2, no voucher is left above the cursor
    rt.nudge("vouchers");
    await flush();
    const st = rt.getStatus();
    loud();
    ok("a delete is scanned, not absorbed: one trigger scan ran, it found nothing to apply, and nothing failed", st.voucherChecksBy.trigger === trig0 + 1 && calls.vouchers === 0 && st.lastError === null, `${st.voucherChecksBy.trigger} ${calls.vouchers} ${st.lastError}`);
    quiet();
    rt.stop(); tallyMock.uninstallMock();
  }
  loud();
  const indexSrc = readFileSync(join(here, "..", "src", "index.ts"), "utf8");
  const startFn = /function startChangeWatcher\(\)[\s\S]*?\n\}/.exec(indexSrc)?.[0] ?? "";
  ok("index.ts: the watcher is built only after the CHANGE_WATCHER check, and nothing is told 'watched' before the watcher says it is healthy", /if \(!changeWatcherOn\(\)\)[^\n]*return;/.test(startFn) && startFn.indexOf("changeWatcherOn()") < startFn.indexOf("new ChangeWatcher") && !/setWatched\(true\)/.test(indexSrc));
  ok("index.ts: shutdown and /api/realtime/stop stop the watcher", /process\.on\("exit"[^\n]*watcher\?\.stop\(\)/.test(indexSrc) && /\/api\/realtime\/stop[\s\S]{0,120}stopChangeWatcher\(\)/.test(indexSrc));
  const prSrc = readFileSync(join(here, "..", "src", "services", "primaryRunner.ts"), "utf8");
  ok("primaryRunner.ts: the mirror loop is never told the watcher is on by the flag, only by the watcher's health", !/changeWatcherOn/.test(prSrc) && /setMirrorWatched/.test(prSrc));
  quiet();

  // ═══ 5. The ERP mirror loop ═════════════════════════════════════════════════════
  loud();
  section("5. THE ERP MIRROR LOOP: NUDGES, RETRIES, AND THE WORK THAT MUST NOT WAIT");
  {
    const TICK = 300_000;                               // the loop's own 5-minute timer
    interface LoopRig { clock: Clock; loop: InstanceType<typeof pr.PrimaryMirrorLoop>; calls: string[]; s: { queueBusy: boolean; accepted: number; repulls: number; mirrorResult: string[]; hold?: Promise<void> } }
    const mkLoop = (): LoopRig => {
      const clock = new Clock();
      const calls: string[] = [];
      const s: LoopRig["s"] = { queueBusy: false, accepted: 0, repulls: 0, mirrorResult: [] };
      const store = {
        acceptedRuns: async () => Array.from({ length: s.accepted }, (_, i) => ({ acceptance: `a${i}`, run_id: `r${i}` })),
        lastFullRun: async () => ({ finished_at: new Date(clock.t - 3600_000).toISOString() }),
      } as never;
      const plan = { hasMark: async () => true, fullDue: async () => false, lastCheckAt: async () => new Date(clock.t - 3600_000), queuedRepulls: async () => s.repulls } as never;
      const runners = {
        mirror: async (_s: unknown, _t: unknown, kind: string) => { calls.push(kind); if (s.hold) await s.hold; return { state: s.mirrorResult.shift() ?? "swapped", error: null }; },
        check: async () => { calls.push("check"); return { state: "ok", error: null }; },
        repull: async () => { if (s.repulls <= 0) return null; s.repulls--; calls.push("repull"); return { state: "swapped", error: null }; },
        accepted: async () => { calls.push("accepted"); s.accepted = 0; return [{ state: "swapped" }]; },
      } as never;
      const loop = new pr.PrimaryMirrorLoop({
        store, tally: {} as never, plan, tickMs: TICK, log: () => {}, runners, now: clock.now, queueBusy: () => s.queueBusy,
        setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      });
      return { clock, loop, calls, s };
    };
    const last = (r: LoopRig) => r.clock.delays[r.clock.delays.length - 1];

    { // the flag off: nothing about the watcher touches the loop's timing
      const r = mkLoop();
      r.loop.start();
      ok("unwatched: the first pass waits half a minute, as before", last(r) === 30_000);
      await r.clock.advance(30_000);
      ok("unwatched: after a pass the next one is the loop's own 5 minutes", last(r) === TICK && r.calls.join() === "incremental", `${last(r)} ${r.calls.join()}`);
      await r.clock.advance(TICK);
      await r.clock.advance(TICK);
      ok("unwatched: an incremental on every pass, no gating", r.calls.join() === "incremental,incremental,incremental", r.calls.join());
      r.s.queueBusy = true;
      await r.clock.advance(TICK);
      ok("unwatched: a pass the queue loop made wait comes back at the old 5 minutes, NOT 2 s", last(r) === TICK, `${last(r)}`);
      r.loop.stop();
    }
    { // watched
      const r = mkLoop();
      r.loop.setWatched(true);
      r.loop.nudge();
      await r.clock.advance(0);
      ok("a nudge before start is ignored", r.calls.length === 0);
      r.loop.start();
      await r.clock.advance(30_000);
      ok("watched: the first pass still runs an incremental (nothing yet known)", r.calls.join() === "incremental");
      await r.clock.advance(TICK);
      await r.clock.advance(TICK);
      ok("watched, nothing moved: the 5-minute passes run no incremental", r.calls.join() === "incremental", r.calls.join());
      ok("and the loop's own timer is still the old 5 minutes", last(r) === TICK);
      r.loop.nudge();
      await r.clock.advance(0);
      ok("a nudge runs one incremental now", r.calls.join() === "incremental,incremental", r.calls.join());

      // an Owner-accepted drop and a queued re-pull are not held back by the watcher
      r.s.accepted = 1; r.s.repulls = 2;
      const t0 = r.clock.t, nCalls = r.calls.length;
      await r.clock.advance(TICK);
      const got = r.calls.slice(nCalls);
      ok("an Owner-accepted drop is applied within the old 5-minute bound", got[0] === "accepted" && r.clock.t - t0 <= TICK, got.join());
      ok("queued re-pulls run on the same pass", got.filter((c) => c === "repull").length === 2, got.join());
      ok("and no incremental is run for them (nothing moved)", !got.includes("incremental"), got.join());

      // a failed nudged pass is retried at the loop's own timer, not after 30 minutes and not at once
      r.s.mirrorResult = ["failed"];
      const n2 = r.calls.length;
      r.loop.nudge();
      await r.clock.advance(0);
      ok("a nudged pass that fails: tried once", r.calls.length - n2 === 1 && r.calls[r.calls.length - 1] === "incremental");
      ok("it is retried at the loop's own 5-minute timer (not 30 minutes, not 2 s)", last(r) === TICK, `${last(r)}`);
      await r.clock.advance(TICK);
      ok("the retry runs although the safety interval has not passed (the nudge was never served)", r.calls.length - n2 === 2 && r.calls[r.calls.length - 1] === "incremental", r.calls.slice(n2).join());
      await r.clock.advance(TICK);
      ok("once served, the next ordinary pass runs no incremental again", r.calls.length - n2 === 2);

      // the safety interval
      const n3 = r.calls.length;
      await r.clock.advance(pr.MIRROR_SAFETY_MS);
      ok("after the 30-minute safety interval an incremental runs by itself", r.calls.slice(n3).includes("incremental"), r.calls.slice(n3).join());

      // not lost while the queue loop is busy; and a nudge during a pass
      r.s.queueBusy = true;
      const n4 = r.calls.length;
      r.loop.nudge();
      await r.clock.advance(0);
      ok("a nudge while the queue loop is mid-round: nothing yet", r.calls.length === n4);
      ok("watched: the pass the queue loop made wait comes back in 2 s", last(r) === pr.NUDGE_RETRY_MS, `${last(r)}`);
      r.s.queueBusy = false;
      await r.clock.advance(pr.NUDGE_RETRY_MS + 10);
      ok("it is not lost: the pass runs as soon as the queue loop is free", r.calls.length - n4 === 1 && r.calls[r.calls.length - 1] === "incremental", r.calls.slice(n4).join());

      let release: () => void = () => {};
      r.s.hold = new Promise<void>((res) => { release = res; });
      const n5 = r.calls.length;
      r.loop.nudge();
      await r.clock.advance(0);
      r.loop.nudge();                                   // arrives during the pass
      release(); r.s.hold = undefined;
      await flush();
      ok("a nudge during a pass is not lost: the next pass is 2 s away", last(r) === pr.NUDGE_RETRY_MS && r.calls.length - n5 === 1, `${last(r)} ${r.calls.length - n5}`);
      await r.clock.advance(pr.NUDGE_RETRY_MS + 10);
      ok("and it runs", r.calls.length - n5 === 2);

      // the fall back
      r.loop.setWatched(false);
      const n6 = r.calls.length;
      await r.clock.advance(TICK);
      ok("the watcher falls back: the loop runs its incremental on every pass again", r.calls.length - n6 === 1 && r.calls[r.calls.length - 1] === "incremental", r.calls.slice(n6).join());
      r.loop.stop();
      r.loop.nudge();
      await r.clock.advance(0);
      ok("a stopped loop ignores a nudge", r.calls.length - n6 === 1);
    }
  }

  // ═══ 6. The counter request ═════════════════════════════════════════════════════
  section("6. THE COUNTER REQUEST ITSELF, AND QUIET LOGGING");
  {
    // The request statusRoutine's readAlterId sent before P2.1 (a literal copy, from commit 6f9d260). It must stay byte for byte.
    const PROVEN = (co: string) => `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>MkAlterId</ID></HEADER>
<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
<SVCURRENTCOMPANY>${co}</SVCURRENTCOMPANY></STATICVARIABLES>
<TDL><TDLMESSAGE><COLLECTION NAME="MkAlterId" ISMODIFY="No"><TYPE>Company</TYPE>
<NATIVEMETHOD>Name</NATIVEMETHOD><NATIVEMETHOD>AltVchId</NATIVEMETHOD>
</COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
    ok("the counter request is byte-identical to the one the status check has always sent", tc.countersRequest("ZZ TEST CO") === PROVEN("ZZ TEST CO"));
    ok("and with an escaped company name too", tc.countersRequest("ZZ A & B <CO>") === PROVEN("ZZ A &amp; B &lt;CO&gt;"));
    const xml = tc.countersRequest("ZZ TEST CO");
    ok("it names exactly Name and AltVchId on a Company: no AltMstId, no wildcard, no filter", [...xml.matchAll(/<NATIVEMETHOD>([^<]+)<\/NATIVEMETHOD>/g)].map((m) => m[1]).join() === "Name,AltVchId" && !/AltMstId/i.test(xml) && !/\*|<FILTER>|<SYSTEM/.test(xml.replace("$$SysName", "")));

    const probe = tc.masterCounterProbeRequest("ZZ TEST CO");
    ok("the master-counter probe is written down, on its own request id, asking for AltMstId", /<ID>MkAltMstProbe<\/ID>/.test(probe) && /COLLECTION NAME="MkAltMstProbe"/.test(probe) && /<NATIVEMETHOD>AltMstId<\/NATIVEMETHOD>/.test(probe));
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : /\.ts$/.test(n) ? [p] : []; });
    const SRC = join(here, "..", "src");
    const users = walk(SRC).filter((f) => !f.endsWith("tallyCounters.ts") && /probeMasterCounter|masterCounterProbeRequest|MkAltMstProbe|AltMstId/i.test(readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1")));
    ok("and nothing in server/src calls it or names AltMstId in code (comments aside)", users.length === 0, users.join(", "));

    const one = tc.countersFromXml(`<COMPANY NAME="ZZ A"><NAME>ZZ A</NAME><ALTVCHID>7</ALTVCHID></COMPANY>`, "ZZ A");
    ok("a reply is read into the counter and the company name", one.vouchers === 7 && one.name === "ZZ A");
    ok("a reply with no counter gives null (never asked is not zero)", tc.countersFromXml(`<COMPANY NAME="ZZ A"></COMPANY>`, "ZZ A").vouchers === null);
    const wrong = tc.countersFromXml(`<COMPANY NAME="ZZ B"><ALTVCHID>1</ALTVCHID></COMPANY><COMPANY NAME="ZZ C"><ALTVCHID>2</ALTVCHID></COMPANY>`, "ZZ A");
    ok("several companies and none the named one: null, never another company's", wrong.vouchers === null && wrong.name === null);
    ok("an empty reply: null", tc.countersFromXml("", "ZZ A").vouchers === null);
    ok("the counter read waits up to 30 s (voucher reads take 7 to 24 s on the dummy, 1-Dec-2026; 10 s fired falsely)", tc.COUNTER_READ_TIMEOUT_MS === 30_000);
    const seen: number[] = [];
    tallyMock.installMock(async (_u, _x, t) => { seen.push(t); return `<ENVELOPE><COMPANY NAME="ZZ A"><ALTVCHID>1</ALTVCHID></COMPANY></ENVELOPE>`; });
    quiet();
    await tc.readCounters("http://fake.invalid:9000", "ZZ A");
    await statusRoutine.readAlterId("http://fake.invalid:9000", "ZZ A");
    loud();
    tallyMock.uninstallMock();
    ok("readCounters sends the 30 s timeout; the status check's readAlterId keeps its own 30 s", seen[0] === 30_000 && seen[1] === 30_000, seen.join());

    // quiet logging: 28,800 successful reads a day must not write 28,800 log rows or console lines
    const lines = () => (existsSync(LOG_PATH) ? readFileSync(LOG_PATH, "utf8").split("\n").filter(Boolean).length : 0);
    let consoleLines = 0;
    const origLog = console.log;
    console.log = () => { consoleLines++; };
    tallyMock.installMock(async () => `<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION><COMPANY NAME="ZZ A"><ALTVCHID>1</ALTVCHID></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>`);
    const l0 = lines();
    for (let i = 0; i < 50; i++) await tc.readCounters("http://fake.invalid:9000", "ZZ A");
    const afterOk = lines(), consoleOk = consoleLines;
    // a different request on the same transport still logs, so the silence is about this read only
    const OTHER = `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>MkOther</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES><TDL><TDLMESSAGE><COLLECTION NAME="MkOther" ISMODIFY="No"><TYPE>Company</TYPE><NATIVEMETHOD>Name</NATIVEMETHOD></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
    await (await import("../src/tally.js")).tallyPost("http://fake.invalid:9000", OTHER, 5000, true);
    const afterOther = lines(), consoleOther = consoleLines;
    tallyMock.installMock(async () => `<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><LINEERROR>Could not set SVCurrentCompany</LINEERROR></DATA></BODY></ENVELOPE>`);
    try { await tc.readCounters("http://fake.invalid:9000", "ZZ A"); } catch { /* a failure is what is being logged */ }
    const afterFail = lines();
    console.log = origLog;
    tallyMock.uninstallMock();
    ok("50 successful counter reads write no log row and no console line", afterOk === l0 && consoleOk === 0, `rows +${afterOk - l0}, console ${consoleOk}`);
    ok("another request still logs (the silence is only for the routine read)", afterOther === afterOk + 1 && consoleOther > 0);
    ok("a failed counter read is logged", afterFail === afterOther + 1, `rows +${afterFail - afterOther}`);
  }

  say(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { loud(); console.error(e); process.exit(1); });
