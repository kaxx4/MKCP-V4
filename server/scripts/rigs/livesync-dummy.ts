/**
 * The live-sync stack on the dummy Tally (owner note N24: "do the Tally test locally"). What can be proved without Supabase:
 *
 *   A  master counter   `probeMasterCounter` called ONCE: does Tally answer, and does the reply carry ALTMSTID (a number) or not (null)?
 *   B  change watcher   the real `ChangeWatcher` (real timers, real `readCounters`; only the two scan callbacks are a recorder) runs while
 *                       ONE ZZTEST Contra is pushed through safePush and then deleted with ACTION Delete by its REMOTEID, three times.
 *                       Recorded per step: the counter before and after (a Create should move it by 1, a Delete by 2) and the seconds
 *                       from the end of the push or delete to "scan asked" (target: within 6 s).
 *   C  idle             the watcher runs 10 minutes with nothing happening: zero scans asked, and how many counter reads it made and
 *                       how slow the slowest was.
 *   D  list read        `readVoucherList` (the deletion check's read) timed three times, after the deletes; none of this run's vouchers is
 *                       still in Tally's list (the list is compared with the one read before the run, and one read by narration finds none).
 *
 * Only Tally is touched. No database: this laptop is a sandbox, Supabase is off for it by construction, and this file never builds a client.
 * The watcher's scan callbacks (`nudge`, `kickMirror`) only write a time stamp down.
 *
 * Safety: guardScriptWrites, then preflight() (sandbox role, loopback Tally, the ONE company open is the dummy by GUID). A lock file stops
 * two Tally runs overlapping (`--lock <path>`, refused when one younger than 2 hours exists, here or at the shared default). ONE request at a
 * time: while the rig has a request out, the watcher is told Tally is busy (its `busy` seam), and the rig waits for a watcher read already on
 * the wire to finish before it sends; the rig rests `--gap-sec` (default 45) after each of its own requests and pings the port first, as
 * the other live rigs do. The FIRST Tally error stops everything: the watcher is stopped, nothing more is sent, the cleanup line is printed.
 * It never opens, closes or restarts Tally and never changes the role.
 *
 *   cd <the main checkout's server folder, so its settings file is loaded>
 *   ../../wt/agent-livesync/server/node_modules/.bin/tsx ../../wt/agent-livesync/server/scripts/rigs/livesync-dummy.ts \
 *       [--out report.json] [--data numbers.json] [--lock <path>] [--gap-sec 45] [--idle-sec 600] [--cycles 3]
 *   exit 0 only when all 26 checks passed (rigExit.ts); 2 when it could not start (preflight, lock).
 */
import "dotenv/config";
import { guardScriptWrites } from "../../src/services/scriptWriteGuard.js";
guardScriptWrites("rigs/livesync-dummy"); // writes only on a sandbox role against a local Tally
import { closeSync, mkdirSync, openSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { preflight } from "./lib/t11.js";
import { Recorder, indiaToday, makeLive, stampFrom, asDelete, countStored, sweepDay } from "./lib/t11Live.js";
import { httpPing } from "./lib/t11Gate.js";
import { rigPayload } from "./lib/simTally.js";
import { safePush, type SafePushResult } from "../../src/services/safePush.js";
import { ChangeWatcher, watcherOptions } from "../../src/services/changeWatcher.js";
import { readCounters, probeMasterCounter, type TallyCounters } from "../../src/services/tallyCounters.js";
import { readVoucherList } from "../../src/services/tally/mirrorListRead.js";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : null; };
const num = (k: string, d: number) => { const n = Number(arg(k)); return arg(k) !== null && Number.isFinite(n) && n >= 0 ? n : d; };
const OUT = arg("--out");
const DATA = arg("--data");
const LOCK = arg("--lock") ?? join(tmpdir(), "mkcp-tally.lock");
const GAP_MS = num("--gap-sec", 45) * 1000;
const IDLE_MS = num("--idle-sec", 600) * 1000;
const CYCLES = Math.max(1, Math.floor(num("--cycles", 3)));
const SCAN_TARGET_S = 6;
const SCAN_WAIT_MS = 40_000;
const EXPECTED = 2 + CYCLES * 6 + 2 + 4;   // A + baseline, six per cycle, two for idle, four for the list read

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const secs = (ms: number) => Math.round(ms / 100) / 10;
const hms = () => new Date().toISOString().slice(11, 19);

/** A failed Tally request (or a port that stopped answering): everything stops, nothing is retried. */
class Stop extends Error {}

/** Refuses when a lock younger than 2 hours exists at the given path or at the shared default; takes the given one otherwise. */
function takeLock(path: string): { fd: number } | { refused: string } {
  const TWO_H = 2 * 3600_000;
  for (const p of new Set([path, join(tmpdir(), "mkcp-tally.lock")])) {
    let age: number | null = null;
    try { age = Date.now() - statSync(p).mtimeMs; } catch { /* no such lock */ }
    if (age === null) continue;
    if (age < TWO_H) return { refused: `the lock ${p} exists and is ${Math.round(age / 60_000)} minutes old, so another Tally run may be in progress. Nothing was sent.` };
    if (p === path) { console.log(`  note  the old lock ${p} is ${Math.round(age / 3600_000)} hours old: treated as left over and replaced`); try { unlinkSync(p); } catch { /* raced */ } }
  }
  mkdirSync(dirname(path), { recursive: true });
  try { return { fd: openSync(path, "wx") }; } catch { return { refused: `could not create the lock ${path}. Nothing was sent.` }; }
}

(async () => {
  const lock = takeLock(LOCK);
  if ("refused" in lock) { console.error(`could not run: ${lock.refused}`); process.exit(2); }
  const unlock = () => { try { closeSync(lock.fd); unlinkSync(LOCK); } catch { /* already gone */ } };
  let code = 1;
  try {
    let pf;
    try { pf = await preflight(); } catch (e) { console.error(`could not run: ${(e as Error).message}`); code = 2; return; }
    console.log(`  preflight ok (dummy is the only company open, ${pf.listMs} ms)`);
    const day = indiaToday(), stamp = stampFrom();
    const l = makeLive(pf, day, stamp);
    const url = pf.tallyUrl, company = pf.company;
    const rec = new Recorder("live sync on the dummy", EXPECTED);
    const cleanup = `cd server; npx tsx scripts/sweep-test-vouchers.ts ZZTEST ${day} --yes`;
    console.log(`\n  LIVE SYNC on the dummy (${day}, stamp ${stamp}, ${CYCLES} create+delete cycles, idle ${secs(IDLE_MS) / 60} min, gap ${GAP_MS / 1000} s)\n`);

    // ── the one-request-at-a-time machinery ─────────────────────────────────
    let busy = false;              // told to the watcher: a request of the rig's is out
    let watcherInFlight = 0;       // watcher reads on the wire right now
    let lastEnd = 0;
    let down = false;
    const sent: string[] = [];     // what the rig sent, in order, for the report
    const rest = async () => {
      const w = lastEnd + GAP_MS - Date.now();
      if (lastEnd && w > 0) { console.log(`  ${hms()} (resting ${Math.ceil(w / 1000)} s)`); await sleep(w); }
    };
    const step = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
      if (down) throw new Stop(`Tally already failed; "${label}" not sent`);
      await rest();
      busy = true;
      try {
        while (watcherInFlight > 0) await sleep(5);   // a watcher read already out finishes first: never two at once
        if (!(await httpPing(url))) {
          await sleep(15_000);
          if (!(await httpPing(url))) { down = true; throw new Stop(`Tally stopped answering on its port before "${label}"; nothing was sent`); }
        }
        sent.push(`${hms()} ${label}`);
        return await fn();
      } catch (e) { down = true; throw e; }
      finally { busy = false; lastEnd = Date.now(); }
    };

    // ── the watcher: real readCounters, real timers, a recorder for the scans ─
    const readLog: { t: number; ms: number; v: number | null; ok: boolean; err?: string }[] = [];
    const scans: { t: number; side: string }[] = [];
    const kicks: number[] = [];
    const wlog: string[] = [];
    const watcher = new ChangeWatcher({
      read: async (): Promise<TallyCounters> => {
        watcherInFlight++;
        const t0 = Date.now();
        try { const c = await readCounters(url, company); readLog.push({ t: t0, ms: Date.now() - t0, v: c.vouchers, ok: true }); return c; }
        catch (e) { readLog.push({ t: t0, ms: Date.now() - t0, v: null, ok: false, err: (e as Error).message.slice(0, 120) }); throw e; }
        finally { watcherInFlight--; }
      },
      expectName: () => company,
      nudge: (side) => { scans.push({ t: Date.now(), side }); },
      kickMirror: () => { kicks.push(Date.now()); },
      busy: () => busy,
      onHealth: (h) => wlog.push(`${hms()} healthy=${h}`),
      log: (x) => { wlog.push(`${hms()} ${x}`); console.log(`  ${hms()} [watcher] ${x}`); },
    }, watcherOptions({}));

    const data: Record<string, unknown> = { day, stamp, gapMs: GAP_MS, idleMs: IDLE_MS, cycles: [] as unknown[] };
    const cycles = data.cycles as Record<string, unknown>[];
    const mine: string[] = [];     // voucher numbers this run may have created
    let before: { count: number; guids: Set<string>; ms: number; alterId: number } | null = null;
    let anyFailure = false;
    const waitScan = async (prev: number, t: number): Promise<number | null> => {
      const until = Date.now() + SCAN_WAIT_MS;
      while (Date.now() < until) { if (scans.length > prev) return scans[prev].t; await sleep(100); }
      return null;
    };

    try {
      // ── A: the master counter probe, once ─────────────────────────────────
      const pr = await step("A probeMasterCounter", async () => { const t0 = Date.now(); const v = await probeMasterCounter(url, company); return { v, ms: Date.now() - t0 }; });
      data.A = { altMstId: pr.v, ms: pr.ms };
      rec.check("A: Tally answered the master counter probe without an error", true,
        `ALTMSTID ${pr.v === null ? "null (the reply carried no ALTMSTID, or no COMPANY object: this function cannot tell the two apart)" : pr.v}, ${pr.ms} ms`);

      // ── D0: the list before anything is made ──────────────────────────────
      const b = await step("D0 readVoucherList (before)", async () => { const t0 = Date.now(); const r = await readVoucherList(url, company); return { r, ms: Date.now() - t0 }; });
      before = { count: b.r.count, guids: new Set(b.r.vouchers.map((v) => v.k)), ms: b.ms, alterId: b.r.alterId };
      data.listBefore = { count: b.r.count, alterId: b.r.alterId, seconds: secs(b.ms) };
      console.log(`  ${hms()} list before: ${b.r.count} vouchers, highest AlterID ${b.r.alterId}, ${secs(b.ms)} s`);

      // ── B: the watcher, three creates and three deletes ───────────────────
      watcher.start();
      const t0 = Date.now();
      while (!watcher.status.counters && Date.now() - t0 < 60_000) await sleep(200);
      rec.check("B: the watcher read its first counter and is healthy", !!watcher.status.counters && watcher.status.healthy, `baseline ${watcher.status.counters?.vouchers ?? "none"}`);
      if (!watcher.status.counters) throw new Stop("the watcher read no counter in 60 s");

      for (let k = 1; k <= CYCLES; k++) {
        const p = rigPayload(stamp, k, day);
        mine.push(p.voucherNumber as string);
        const cyc: Record<string, unknown> = { n: k, number: p.voucherNumber };
        cycles.push(cyc);

        // create
        const sc0 = scans.length;
        const c = await step(`B${k} push Create ${p.voucherNumber}`, async () => {
          const bf = await readCounters(url, company);
          const r: SafePushResult = await safePush(url, company, p);
          const tEnd = Date.now();
          const af = await readCounters(url, company);
          return { bf, r, tEnd, af };
        });
        const stepC = (c.af.vouchers ?? NaN) - (c.bf.vouchers ?? NaN);
        const scanC = await waitScan(sc0, c.tEnd);
        const secC = scanC === null ? null : secs(scanC - c.tEnd);
        cyc.create = { ok: c.r.ok, stage: c.r.stage, masterId: c.r.voucherId, before: c.bf.vouchers, after: c.af.vouchers, step: stepC, scanAskedSeconds: secC, kicked: kicks.length > 0 };
        console.log(`  ${hms()} create ${k}: ok ${c.r.ok}, counter ${c.bf.vouchers} to ${c.af.vouchers} (step ${stepC}), scan asked ${secC === null ? "NOT within 40 s" : secC + " s after the push ended"}`);
        if (!rec.check(`B${k}: Create pushed through safePush and read back`, c.r.ok, c.r.ok ? `MASTERID ${c.r.voucherId}` : [...c.r.errors, ...c.r.differences].join("; ").slice(0, 200))) { anyFailure = true; }
        rec.check(`B${k}: a Create moved the counter by exactly 1`, stepC === 1, `${c.bf.vouchers} to ${c.af.vouchers}`);
        rec.check(`B${k}: scan asked within ${SCAN_TARGET_S} s of the push ending`, secC !== null && secC <= SCAN_TARGET_S, secC === null ? "no scan asked in 40 s" : `${secC} s`);
        if (!c.r.ok) throw new Stop(`the push of ${p.voucherNumber} did not succeed (stage ${c.r.stage}); nothing more is pushed`);

        // delete by REMOTEID
        const sd0 = scans.length;
        const d = await step(`B${k} push Delete ${p.voucherNumber}`, async () => {
          const bf = await readCounters(url, company);
          const r: SafePushResult = await safePush(url, company, asDelete(p), { verify: false });
          const tEnd = Date.now();
          const af = await readCounters(url, company);
          return { bf, r, tEnd, af };
        });
        const stepD = (d.af.vouchers ?? NaN) - (d.bf.vouchers ?? NaN);
        const scanD = await waitScan(sd0, d.tEnd);
        const secD = scanD === null ? null : secs(scanD - d.tEnd);
        cyc.delete = { ok: d.r.ok, stage: d.r.stage, before: d.bf.vouchers, after: d.af.vouchers, step: stepD, scanAskedSeconds: secD, remoteId: p.remoteId };
        console.log(`  ${hms()} delete ${k}: ok ${d.r.ok}, counter ${d.bf.vouchers} to ${d.af.vouchers} (step ${stepD}), scan asked ${secD === null ? "NOT within 40 s" : secD + " s after the delete ended"}`);
        if (!rec.check(`B${k}: Delete by REMOTEID accepted`, d.r.ok, d.r.ok ? "deleted" : [...d.r.errors, ...d.r.differences].join("; ").slice(0, 200))) anyFailure = true;
        rec.check(`B${k}: a Delete moved the counter by exactly 2`, stepD === 2, `${d.bf.vouchers} to ${d.af.vouchers}`);
        rec.check(`B${k}: scan asked within ${SCAN_TARGET_S} s of the delete ending`, secD !== null && secD <= SCAN_TARGET_S, secD === null ? "no scan asked in 40 s" : `${secD} s`);
        if (!d.r.ok) throw new Stop(`the delete of ${p.voucherNumber} was not accepted; nothing more is pushed`);
      }

      // ── C: idle ───────────────────────────────────────────────────────────
      // let the last delete's scan and any pending quiet time finish first, so the window starts clean
      const settleUntil = Date.now() + 60_000;
      while (Date.now() < settleUntil && (watcher.status.pending !== null || Date.now() - (scans.at(-1)?.t ?? 0) < 10_000)) await sleep(500);
      const idleFrom = Date.now(), scans0 = scans.length, trig0 = watcher.status.triggers, polls0 = watcher.status.polls, kicks0 = kicks.length, fb0 = watcher.status.fallbacks;
      console.log(`  ${hms()} idle window starts: ${secs(IDLE_MS) / 60} min of nothing; the watcher keeps reading`);
      for (let left = IDLE_MS; left > 0; left -= 30_000) { await sleep(Math.min(30_000, left)); console.log(`  ${hms()} idle: ${Math.round((Date.now() - idleFrom) / 1000)} s, scans asked ${scans.length - scans0}, reads ${readLog.filter((r) => r.t >= idleFrom).length}`); }
      const idleTo = Date.now();
      const win = readLog.filter((r) => r.t >= idleFrom && r.t <= idleTo);
      const slowest = win.reduce((m, r) => Math.max(m, r.ms), 0);
      const okReads = win.filter((r) => r.ok), values = new Set(okReads.map((r) => r.v));
      data.idle = { seconds: secs(idleTo - idleFrom), counterReads: win.length, failedReads: win.length - okReads.length, slowestMs: slowest, scansAsked: scans.length - scans0, triggersDelta: watcher.status.triggers - trig0,
        pollsDelta: watcher.status.polls - polls0, kicks: kicks.length - kicks0, counterValues: [...values], healthy: watcher.status.healthy, fallbacksDelta: watcher.status.fallbacks - fb0, skipped: watcher.status.skipped };
      console.log(`  ${hms()} idle done: ${win.length} counter reads, slowest ${slowest} ms, ${scans.length - scans0} scans asked`);
      rec.check("C: no scan asked in the idle window", scans.length - scans0 === 0 && watcher.status.triggers === trig0 && kicks.length === kicks0,
        `${secs(idleTo - idleFrom)} s, ${win.length} counter reads (${okReads.length} good), slowest ${slowest} ms, scans ${scans.length - scans0}, counter ${[...values].join("/")}`);
      rec.check("C: the watcher stayed healthy and every counter read answered", watcher.status.healthy && win.length > 0 && win.length === okReads.length && values.size === 1 && watcher.status.fallbacks === fb0,
        `healthy ${watcher.status.healthy}, failed reads ${win.length - okReads.length}, fallbacks ${watcher.status.fallbacks - fb0}`);
    } catch (e) {
      anyFailure = true;
      if (e instanceof Stop || down) {
        console.log(`\n  STOPPED: ${(e as Error).message}\n  Nothing more was sent to Tally.`);
      } else {
        console.log(`\n  STOPPED on an error: ${(e as Error).message}\n  Nothing more was sent to Tally.`);
      }
      rec.check("the run finished without an error", false, (e as Error).message.slice(0, 300));
      rec.note(`stopped at the first error; this run's numbers: ${mine.join(", ") || "none yet"}; cleanup if any is left: ${cleanup}`);
    } finally {
      watcher.stop();
      while (watcherInFlight > 0) await sleep(20);
      data.watcherStatus = watcher.status;
      data.watcherLog = wlog;
      data.counterReads = { total: readLog.length, failed: readLog.filter((r) => !r.ok).length, slowestMs: readLog.reduce((m, r) => Math.max(m, r.ms), 0) };
      data.scans = scans.map((s) => new Date(s.t).toISOString());
      data.sent = sent;
    }

    // ── D: the list read, after the deletes (skipped when Tally already failed) ─
    if (!down && before) {
      try {
        const reads: { count: number; seconds: number; guids: Set<string>; alterId: number }[] = [];
        for (let i = 1; i <= 3; i++) {
          const r = await step(`D${i} readVoucherList`, async () => { const t0 = Date.now(); const x = await readVoucherList(url, company); return { x, ms: Date.now() - t0 }; });
          reads.push({ count: r.x.count, seconds: secs(r.ms), guids: new Set(r.x.vouchers.map((v) => v.k)), alterId: r.x.alterId });
          console.log(`  ${hms()} list read ${i}: ${r.x.count} vouchers, highest AlterID ${r.x.alterId}, ${secs(r.ms)} s`);
        }
        data.listAfter = reads.map((r) => ({ count: r.count, alterId: r.alterId, seconds: r.seconds }));
        rec.check("D: the list read answered three times", reads.length === 3, reads.map((r) => `${r.count} in ${r.seconds} s`).join("; "));
        const last = reads[2];
        rec.check("D: the count after equals the count before the run", last.count === before.count, `before ${before.count}, after ${last.count}`);
        const extra = [...last.guids].filter((g) => !before!.guids.has(g)), gone = [...before.guids].filter((g) => !last.guids.has(g));
        rec.check("D: none of this run's vouchers is in the list (same keys as before)", extra.length === 0 && gone.length === 0, `${extra.length} new key(s), ${gone.length} missing key(s)`);
        await rest();
        const left = await countStored(l, day, { narration: `ZZTEST${stamp} rig` });
        lastEnd = Date.now();
        data.leftByNarration = left;
        rec.check("D: a read by this run's narration finds none", left === 0, `${left} left`);
        if (extra.length || gone.length || left > 0 || last.count !== before.count) anyFailure = true;
      } catch (e) {
        anyFailure = true;
        rec.check("the list read finished without an error", false, (e as Error).message.slice(0, 300));
        rec.note(`stopped at the first error; cleanup if anything of this run is left: ${cleanup}`);
      }
    }

    // ── the sweep, only when something may be left ─────────────────────────
    let afterCount: number | null = (data.listAfter as { count: number }[] | undefined)?.[2]?.count ?? null;
    if (anyFailure && !down) {
      console.log(`  ${hms()} something may be left: running the existing sweep for ZZTEST${stamp}`);
      try {
        await rest();
        const code2 = sweepDay(day);
        lastEnd = Date.now();
        data.sweepExit = code2;
        await rest();
        const again = await readVoucherList(url, company);
        lastEnd = Date.now();
        afterCount = again.count;
        data.countAfterSweep = again.count;
        rec.note(`sweep exit ${code2}; the dummy holds ${again.count} vouchers afterwards (before the run: ${before?.count ?? "unknown"})`);
      } catch (e) { rec.note(`the sweep or the recount failed: ${(e as Error).message.slice(0, 200)}; run: ${cleanup}`); }
    } else if (anyFailure) {
      rec.note(`Tally failed, so no sweep was sent. Run when Tally is open on the dummy again: ${cleanup}`);
    }
    data.countBefore = before?.count ?? null;
    data.countAfter = afterCount;
    console.log(`\n  dummy voucher count: before ${before?.count ?? "?"}, after ${afterCount ?? "?"}`);
    if (DATA) { mkdirSync(dirname(DATA), { recursive: true }); writeFileSync(DATA, JSON.stringify(data, null, 2)); }
    code = rec.finish(OUT ?? undefined);
  } finally {
    unlock();
    process.exit(code);
  }
})().catch((e) => { console.error(`FAILED before the run started: ${(e as Error).message}`); process.exit(2); });
