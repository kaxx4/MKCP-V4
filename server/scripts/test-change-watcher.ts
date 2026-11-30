/**
 * P2.1: the change watcher. OFFLINE: no Tally, no Supabase, no socket. A fake Tally answers through the real `tallyPost()` (mock transport),
 * and a fake clock drives every timer, so the whole suite runs in a few seconds and is exact, not "about".
 *
 *   npx tsx server/scripts/test-change-watcher.ts
 *
 * What it proves (the task card's list, one section each):
 *   1  the pieces on their own: the on/off flag, the back-off schedule, the mirror loop's stretched timer
 *   2  the watcher alone: a baseline triggers nothing; a move triggers exactly one scan after the quiet time; moves inside the window still
 *      give one; the 15 s cap; a busy flag defers (and no read is sent while busy); a read error never triggers and backs off 3, 6, 12 ...
 *      60 s; a move made during an outage is still seen; masters, both, no master counter
 *   3  the real RealtimeSync + ChangeDetector + the counter read against the fake Tally: an edit gives one scan within 6 s; a burst gives one;
 *      a busy flag pauses reads; an outage gives no scan; a masters-only edit scans masters only; an idle hour gives no scan but the safety tick
 *   4  CHANGE_WATCHER=off: today's timed scans, request for request, against the same schedule the old code kept
 *   5  the ERP mirror loop: a nudge runs one pass now; a nudge while the queue loop is mid-round is not lost
 *   6  the counter request itself (also covered by test-tally-request-allowlist.ts)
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
  if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_(TALLY_ROLE|PRACTICE_|PRIMARY_MODE|ERP_)/.test(k)) delete process.env[k];
}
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
  tallyLog.configureTallyLog(join(tmpdir(), "mkcp-test-change-watcher-log.jsonl"));
  const { ChangeWatcher, changeWatcherOn, watcherBackoffMs, watcherOptions } = cw;
  const OPTS = watcherOptions({});   // 3 s poll, 3 s quiet, 15 s cap, 60 s back-off ceiling

  // ═══ 1. The pieces on their own ═════════════════════════════════════════════════
  section("1. THE PIECES: THE FLAG, THE BACK-OFF, THE STRETCHED TIMER");
  ok("CHANGE_WATCHER unset: on", changeWatcherOn({}));
  ok("CHANGE_WATCHER=on: on", changeWatcherOn({ CHANGE_WATCHER: "on" }));
  ok("CHANGE_WATCHER=off: off", !changeWatcherOn({ CHANGE_WATCHER: "off" }));
  ok("CHANGE_WATCHER=OFF with spaces: off", !changeWatcherOn({ CHANGE_WATCHER: " OFF " }));
  ok("anything else is on (a typo never turns the safety net off by surprise)", changeWatcherOn({ CHANGE_WATCHER: "0" }) && changeWatcherOn({ CHANGE_WATCHER: "" }));
  ok("back-off is 3, 6, 12, 24, 48, 60, 60 s", [1, 2, 3, 4, 5, 6, 7].map((n) => watcherBackoffMs(n, 3000, 60_000)).join() === "3000,6000,12000,24000,48000,60000,60000");
  ok("no failures: the normal 3 s gap", watcherBackoffMs(0, 3000, 60_000) === 3000);
  ok("the options default to 3 s poll, 3 s quiet, 15 s cap", OPTS.pollMs === 3000 && OPTS.debounceMs === 3000 && OPTS.capMs === 15_000);
  ok("the ERP mirror loop's timer stretches to 30 minutes with the watcher on", pr.mirrorTimerMs(300_000, true) === 1_800_000);
  ok("with the watcher off it keeps its own 5 minutes", pr.mirrorTimerMs(300_000, false) === 300_000);
  ok("a configured tick longer than the safety interval is kept", pr.mirrorTimerMs(3_600_000, true) === 3_600_000);

  // ═══ 2. The watcher alone, with a scripted reader ═══════════════════════════════
  section("2. THE WATCHER ALONE (scripted counters, fake clock)");
  interface Rig { clock: Clock; w: InstanceType<typeof ChangeWatcher>; s: { v: number; m: number | null; fail: boolean; noVoucher: boolean; busy: boolean; active: boolean }; nudges: string[]; kicks: number; reads: number; mastersFlag: boolean[] }
  const rig = (): Rig => {
    const clock = new Clock();
    const r = { clock, s: { v: 100, m: 50 as number | null, fail: false, noVoucher: false, busy: false, active: true }, nudges: [] as string[], kicks: 0, reads: 0, mastersFlag: [] as boolean[] } as Rig;
    r.w = new ChangeWatcher({
      read: async () => { r.reads++; if (r.s.fail) throw new Error("connect ECONNREFUSED"); return { vouchers: r.s.noVoucher ? null : r.s.v, masters: r.s.m }; },
      nudge: (side) => { r.nudges.push(side); },
      kickMirror: () => { r.kicks++; },
      busy: () => r.s.busy,
      active: () => r.s.active,
      onMastersCounter: (ok2) => { r.mastersFlag.push(ok2); },
      log: () => {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    }, OPTS);
    return r;
  };

  {
    const r = rig(); r.w.start();
    await r.clock.advance(60_000);
    ok("a quiet minute: about 20 reads, no scan asked for, the first read is only the baseline", r.reads >= 19 && r.reads <= 21 && r.nudges.length === 0 && r.kicks === 0, `reads ${r.reads}`);
  }
  {
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    const t0 = r.clock.t;
    r.s.v++;
    await r.clock.advance(2_900);
    ok("a voucher counter move: nothing yet inside the quiet time", r.nudges.length === 0);
    await r.clock.advance(7_000);
    ok("then exactly one scan of the vouchers, and the ERP mirror kicked once", r.nudges.join() === "vouchers" && r.kicks === 1, r.nudges.join());
    ok("the status shows the trigger", r.w.status.triggers.vouchers === 1 && r.w.status.pending === null);
    await r.clock.advance(60_000);
    ok("and nothing more while it stays quiet", r.nudges.length === 1 && r.kicks === 1);
    void t0;
  }
  {
    // moves at +0, +3, +6 s (each poll sees one): the quiet time restarts each time, so ONE scan 3 s after the last
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.v++; await r.clock.advance(3000);
    r.s.v++; await r.clock.advance(3000);
    r.s.v++; await r.clock.advance(2500);
    ok("repeated moves inside the window: still no scan while edits keep coming", r.nudges.length === 0, r.nudges.join());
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
    await r.clock.advance(300_000);
    const gaps = r.clock.delays.filter((d) => d > 0);
    ok("read errors never trigger a scan", r.nudges.length === 0 && r.kicks === 0);
    ok("the waits between failed reads are 3, 6, 12, 24, 48 s then 60 s", gaps.slice(0, 7).join() === "3000,6000,12000,24000,48000,60000,60000", gaps.slice(0, 7).join());
    ok("the failure is on the status", r.w.status.fails >= 6 && /ECONNREFUSED/.test(r.w.status.lastError ?? ""));
    // and a move made during the outage is still seen when it ends
    r.s.v += 2; r.s.fail = false;
    await r.clock.advance(70_000);
    ok("the outage ends: the move made during it is seen, one scan", r.nudges.join() === "vouchers", r.nudges.join());
    ok("the failure count is cleared", r.w.status.fails === 0 && r.w.status.lastError === null);
  }
  {
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.noVoucher = true;
    await r.clock.advance(60_000);
    ok("a reply with no voucher counter is an error, never a 'no change'", r.nudges.length === 0 && r.w.status.fails > 0 && /no voucher counter/.test(r.w.status.lastError ?? ""));
  }
  {
    const r = rig(); r.w.start();
    await r.clock.advance(10_000);
    r.s.m = 51; await r.clock.advance(8_000);
    ok("a master counter move asks for masters only", r.nudges.join() === "masters", r.nudges.join());
    r.s.m = 52; r.s.v++; await r.clock.advance(8_000);
    ok("both moving together ask for both, in one nudge", r.nudges.join() === "masters,both", r.nudges.join());
    ok("each scan kicked the ERP mirror once", r.kicks === 2);
  }
  {
    const r = rig(); r.s.m = null; r.w.start();
    await r.clock.advance(10_000);
    r.s.v++; await r.clock.advance(8_000);
    ok("no master counter in Tally's reply: the voucher side still works", r.nudges.join() === "vouchers");
    ok("and the old mirror is told to keep its own cheap masters poll", r.mastersFlag.includes(false) && r.w.status.mastersCounter === false);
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
  interface Req { at: number; id: string; type?: string; since?: number }
  const mkTally = (clock: Clock) => {
    const st = { seq: 100, vch: 100, mst: 90, vouchers: [{ alter: 100, no: "ZZ-1" }], ledgers: [{ alter: 90 }], failCounters: false, log: [] as Req[] };
    const COMPANY = "ZZ TEST CO";
    const head = `<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>`;
    const tail = `</COLLECTION></DATA></BODY></ENVELOPE>`;
    tallyMock.installMock(async (_url, xml) => {
      const id = /<ID>([^<]*)<\/ID>/.exec(xml)?.[1] ?? "";
      const type = /<COLLECTION\b[^>]*>\s*<TYPE>([^<]*)<\/TYPE>/.exec(xml)?.[1];
      const since = /\$AlterID &gt; (\d+)/.exec(xml)?.[1];
      st.log.push({ at: clock.t, id, type, since: since === undefined ? undefined : Number(since) });
      if (id === "List of Companies") return `${head}<COMPANY NAME="${COMPANY}"><STARTINGFROM>20260401</STARTINGFROM></COMPANY>${tail}`;
      if (id === "MkAlterId") {
        if (st.failCounters) throw new Error("connect ECONNREFUSED 127.0.0.1:9000");
        return `${head}<COMPANY NAME="${COMPANY}"><NAME TYPE="String">${COMPANY}</NAME><ALTVCHID TYPE="Number">${st.vch}</ALTVCHID><ALTMSTID TYPE="Number">${st.mst}</ALTMSTID></COMPANY>${tail}`;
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
      /* A voucher scan (ChangeDetector.whatChanged) asks for vouchers, ledgers and items together; a masters-only check asks for ledgers and items. So the
         masters-only checks are the ledger reads that did not come with a voucher read. */
      ledgerReads: () => st.log.filter((r) => r.id === "MkChanged" && r.type === "Ledger" && (r.since ?? 0) > 0),
      mastersScans: () => st.log.filter((r) => r.id === "MkChanged" && r.type === "Ledger" && (r.since ?? 0) > 0).length - st.log.filter((r) => r.id === "MkChanged" && r.type === "Voucher" && (r.since ?? 0) > 0).length,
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
    rt.setWatched(true);
    let kicks = 0;
    const w = new ChangeWatcher({
      read: () => statusRoutine.readCounters("http://fake.invalid:9000", "ZZ TEST CO"),
      nudge: (s) => rt.nudge(s), kickMirror: () => { kicks++; },
      busy: () => busy.isTallyBusy() || rt.isBusy(), onMastersCounter: (o) => rt.setMastersCounter(o),
      log: () => {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    }, OPTS);
    const interval = async (n: number) => { for (let i = 0; i < n; i++) await (rt as any).tick(); };   // the 30 s timer, by hand

    await interval(1);                                  // the start-up catch-up: one scan of each side, because nothing has been scanned yet
    loud();
    ok("start-up: one catch-up scan of each side (edits made while the agent was down are above the cursor)", tally.voucherScans().length === 1 && rt.getStatus().voucherChecksBy.safety === 1, `${tally.voucherScans().length}`);
    quiet();
    w.start();
    await clock.advance(10_000);
    const base = { v: tally.voucherScans().length, m: tally.mastersScans(), c: tally.counterReads().length };

    // an edit
    const editAt = clock.t;
    tally.editVoucher();
    await clock.advance(12_000);
    const scans = tally.voucherScans().slice(base.v);
    loud();
    ok("an edit gives exactly one voucher scan", scans.length === 1 && calls.vouchers === 1 && kicks === 1, `scans ${scans.length}, orchestrator ${calls.vouchers}, kicks ${kicks}`);
    ok("within 6 s of the edit", scans.length === 1 && scans[0].at - editAt <= 6_000, scans[0] ? `${scans[0].at - editAt} ms` : "no scan");
    ok("the scan read above the cursor and found the edited voucher", scans.length === 1 && (scans[0].since ?? 0) === 100 && rt.getStatus().cursor?.transactionId === tally.st.vch, `cursor ${rt.getStatus().cursor?.transactionId}`);
    ok("no masters-only scan for a voucher-only edit", tally.mastersScans() === base.m);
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

    // an outage
    const b2 = tally.voucherScans().length;
    tally.st.failCounters = true;
    tally.editVoucher();
    await clock.advance(120_000);
    loud();
    ok("Tally not answering the counter read: no scan, however long", tally.voucherScans().length === b2 && w.status.fails > 0);
    const gapsMs = tally.counterReads().filter((r) => r.at > clock.t - 119_000).map((r, i, a) => (i ? r.at - a[i - 1].at : 0)).filter(Boolean);
    ok("and the reads back off (gaps grow to 60 s)", gapsMs.length >= 4 && gapsMs[gapsMs.length - 1] >= 48_000 && gapsMs[0] <= 12_000, gapsMs.join());
    quiet();
    tally.st.failCounters = false;
    await clock.advance(70_000);
    loud();
    ok("Tally answers again: the edit made during the outage is scanned, once", tally.voucherScans().length - b2 === 1, `${tally.voucherScans().length - b2}`);
    quiet();

    // masters only
    const v3 = tally.voucherScans().length, m3 = tally.mastersScans(), mc = calls.masters;
    tally.editMaster();
    await clock.advance(12_000);
    loud();
    ok("a masters-only edit: one masters scan and no voucher scan", tally.mastersScans() - m3 === 1 && calls.masters - mc === 1 && tally.voucherScans().length === v3,
      `masters ${tally.mastersScans() - m3}, refreshes ${calls.masters - mc}, vouchers ${tally.voucherScans().length - v3}`);
    quiet();

    // a person's Sync now
    const v4 = tally.voucherScans().length;
    rt.nudge();
    await flush();
    loud();
    ok("a nudge (a push or a person's Sync now) runs one scan at once, without waiting for the 30 s tick", tally.voucherScans().length - v4 === 1);
    quiet();

    // an idle hour (less one minute): the counter is read every 3 s, and only the 30-minute safety tick scans
    const v5 = tally.voucherScans().length, c5 = tally.counterReads().length, trig0 = rt.getStatus().voucherChecksBy.trigger, saf0 = rt.getStatus().voucherChecksBy.safety;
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
    ok("and no scan but the 30-minute safety tick (one in 59 minutes)", idleScans === 1 && sinceCatchUp === 1 && rt.getStatus().voucherChecksBy.trigger === trig0, `scans ${idleScans}, safety ${sinceCatchUp}`);
    ok("it counts none of them as timed", rt.getStatus().voucherChecksBy.timed === 0);
    quiet();

    w.stop(); rt.stop(); tallyMock.uninstallMock();
  }

  // ═══ 4. CHANGE_WATCHER=off: today's timed scans, exactly ════════════════════════
  loud();
  section("4. CHANGE_WATCHER=off: TODAY'S TIMED SCANS, REQUEST FOR REQUEST");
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
    ok("timed mode: masters are polled on every tick", tally.mastersScans() === TICKS, `${tally.mastersScans()}`);
    ok("timed mode: no counter is read (the watcher is not running)", tally.counterReads().length === 0);
    ok("timed mode: every scan is counted as timed", rt.getStatus().voucherChecksBy.timed === expected && rt.getStatus().voucherChecksBy.trigger === 0 && !rt.getStatus().watched);
    const before = tally.voucherScans().length;
    quiet();
    rt.nudge();                                         // today's nudge: the next tick checks vouchers, and the fast rate returns
    await (rt as any).tick();
    loud();
    ok("timed mode: nudge() brings the next check forward, as before", tally.voucherScans().length - before === 1);
    quiet();
    // an edit is found by the timed scan, no watcher needed
    tally.editVoucher();
    const found0 = rt.getStatus().vouchersApplied;
    for (let i = 0; i < 4; i++) await (rt as any).tick();
    loud();
    ok("timed mode: an edit is still found by the timed scan", tally.voucherScans().some((r) => (r.since ?? 0) === 100) && rt.getStatus().cursor?.transactionId === tally.st.vch && rt.getStatus().voucherChecks > 0 && found0 === 0);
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
    ok("watched and idle: six ticks, no scan; unwatched again: the timed scans are back", quietWatched === 0 && tally.voucherScans().length - n0 > 0, `${quietWatched} then ${tally.voucherScans().length - n0}`);
    quiet();
    rt.stop(); tallyMock.uninstallMock();
  }
  loud();
  const indexSrc = readFileSync(join(here, "..", "src", "index.ts"), "utf8");
  const startFn = /function startChangeWatcher\(\)[\s\S]*?\n\}/.exec(indexSrc)?.[0] ?? "";
  ok("index.ts: the watcher starts only after the CHANGE_WATCHER check, and off never calls setWatched", /if \(!changeWatcherOn\(\)\)[^\n]*return;/.test(startFn) && startFn.indexOf("changeWatcherOn()") < startFn.indexOf("new ChangeWatcher") && startFn.indexOf("changeWatcherOn()") < startFn.indexOf("setWatched(true)"));
  const prSrc = readFileSync(join(here, "..", "src", "services", "primaryRunner.ts"), "utf8");
  ok("primaryRunner.ts: the mirror timer is stretched through mirrorTimerMs with the same flag", /tickMs: mirrorTimerMs\(k\.mirrorTickMs, changeWatcherOn\(env\)\)/.test(prSrc));

  // ═══ 5. The ERP mirror loop ═════════════════════════════════════════════════════
  section("5. THE ERP MIRROR LOOP: A NUDGE RUNS ONE PASS NOW");
  {
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const calls: string[] = [];
    let queueBusy = false;
    const NIGHT = Date.parse("2026-11-06T20:00:00Z");
    const store = { acceptedRuns: async () => [], lastFullRun: async () => ({ finished_at: new Date(NIGHT - 3600_000).toISOString() }) } as never;
    const plan = { hasMark: async () => true, fullDue: async () => false, lastCheckAt: async () => new Date(NIGHT - 3600_000), queuedRepulls: async () => 0 } as never;
    const runners = {
      mirror: async (_s: unknown, _t: unknown, kind: string) => { calls.push(kind); return { state: "swapped", error: null }; },
      check: async () => ({ state: "ok", error: null }), repull: async () => null, accepted: async () => [],
    } as never;
    const loop = new pr.PrimaryMirrorLoop({ store, tally: {} as never, plan, tickMs: 1_800_000, log: () => {}, runners, now: () => NIGHT, queueBusy: () => queueBusy });
    loop.nudge();
    await sleep(50);
    ok("a nudge before start is ignored", calls.length === 0);
    loop.start();
    await sleep(50);
    ok("started: the first pass still waits its half minute (the queue loop's lease comes first)", calls.length === 0);
    loop.nudge();
    await sleep(100);
    ok("a nudge runs one pass now: an incremental", calls.join() === "incremental", calls.join());
    loop.nudge(); loop.nudge();
    await sleep(100);
    ok("two nudges in a row run at most two passes, never overlapping", calls.length >= 2 && calls.length <= 3, calls.join());
    const n = calls.length;
    queueBusy = true;
    loop.nudge();
    await sleep(100);
    ok("a nudge while the queue loop is mid-round does nothing yet", calls.length === n);
    queueBusy = false;
    await sleep(pr.NUDGE_RETRY_MS + 400);
    ok("it is not lost: the pass runs as soon as the queue loop is free", calls.length === n + 1, `${calls.length - n}`);
    loop.stop();
    loop.nudge();
    await sleep(50);
    ok("a stopped loop ignores a nudge", calls.length === n + 1);
  }

  // ═══ 6. The counter request ═════════════════════════════════════════════════════
  section("6. THE COUNTER REQUEST ITSELF");
  {
    const xml = tc.countersRequest("ZZ TEST CO & SONS");
    ok("it is the Company collection with Name, AltVchId and AltMstId, nothing else", /<TYPE>Company<\/TYPE>/.test(xml) && [...xml.matchAll(/<NATIVEMETHOD>([^<]+)<\/NATIVEMETHOD>/g)].map((m) => m[1]).join() === "Name,AltVchId,AltMstId");
    ok("no wildcard, no filter, no entry blocks", !/\*/.test(xml.replace(/\$\$SysName/, "")) && !/<FILTER>|<SYSTEM|<FETCH>/.test(xml));
    ok("the collection name equals the request id, ISMODIFY is No", /<ID>MkAlterId<\/ID>/.test(xml) && /<COLLECTION NAME="MkAlterId" ISMODIFY="No">/.test(xml));
    ok("the company name is escaped", /ZZ TEST CO &amp; SONS/.test(xml));
    const one = tc.countersFromXml(`<COMPANY NAME="ZZ A"><ALTVCHID>7</ALTVCHID><ALTMSTID>3</ALTMSTID></COMPANY>`, "ZZ A");
    ok("a reply is read into both counters", one.vouchers === 7 && one.masters === 3);
    const noM = tc.countersFromXml(`<COMPANY NAME="ZZ A"><ALTVCHID>7</ALTVCHID></COMPANY>`, "ZZ A");
    ok("a reply with no master counter gives masters null, vouchers kept (never asked is not zero)", noM.vouchers === 7 && noM.masters === null);
    const wrong = tc.countersFromXml(`<COMPANY NAME="ZZ B"><ALTVCHID>1</ALTVCHID></COMPANY><COMPANY NAME="ZZ C"><ALTVCHID>2</ALTVCHID></COMPANY>`, "ZZ A");
    ok("several companies and none the named one: both null, never another company's", wrong.vouchers === null && wrong.masters === null);
    ok("an empty reply: both null", tc.countersFromXml("", "ZZ A").vouchers === null);
    ok("the timeout is 10 s", tc.COUNTER_READ_TIMEOUT_MS === 10_000);
    const seen: number[] = [];
    tallyMock.installMock(async (_u, _x, t) => { seen.push(t); return `<ENVELOPE><COMPANY NAME="ZZ A"><ALTVCHID>1</ALTVCHID></COMPANY></ENVELOPE>`; });
    quiet();
    await tc.readCounters("http://fake.invalid:9000", "ZZ A");
    await statusRoutine.readAlterId("http://fake.invalid:9000", "ZZ A");
    loud();
    tallyMock.uninstallMock();
    ok("readCounters sends the 10 s timeout; the status check's readAlterId keeps its 30 s", seen[0] === 10_000 && seen[1] === 30_000, seen.join());
  }

  say(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { loud(); console.error(e); process.exit(1); });
