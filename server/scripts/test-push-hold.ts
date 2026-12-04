/**
 * A push is ONE held stretch of Tally, and every background reader waits for it (dummy-TallyPrime run, 1-Dec-2026, finding 3). OFFLINE: a
 * simulated Tally (the guardrail runner's SimTally, wrapped so every request is timed) answers through the real `tallyPost()` and the real
 * `safePush`; no Tally, no Supabase, no socket.
 *
 *   MKCP_TALLY_ROLE=sandbox npx tsx server/scripts/test-push-hold.ts
 *
 * On the dummy the old mirror's master poll went out beside the push's own ledger read, and the watcher's counter read went in between the
 * push's import and its read-back (once it timed out behind a 23 s read-back). What this proves, with real timers and a request timeline:
 *   1  the lock itself: a held stretch runs its own `withTally` steps straight through; nesting is refused; concurrent callers queue (no false
 *      "nested" error); a throwing stretch lets go; two pushes never overlap; a hold waits for the chain's earlier users
 *   2  RED FIRST, the old behaviour: the same push done as separate gate steps lets a background request in between (so this test can fail)
 *   3  a real `safePush` (masters primed, Agst Ref bills read, import, read-back) against the simulated Tally:
 *        a background request issued DURING the push waits, runs after it, and succeeds (never fails); none starts between the push's own
 *        requests, settle gaps included; one already on the wire when the push is asked for finishes first; a poll every 5 ms through the
 *        whole push still never lands inside it
 *   4  every kind of background reader: the change watcher's own counter read (no error, no fail count, no fall back), a tick of the old
 *      mirror (a tick under way when the push comes, and one started during it), a pass of the ERP mirror loop, the status check's counter
 *      read, a pull-sync route's work
 *   5  no push in flight: background requests are not slowed or serialised against each other
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as http from "node:http";
import * as net from "node:net";
import { guardScriptWrites } from "../src/services/scriptWriteGuard.js";
/* The four live-sync switches are on by default since 1.5.35 (owner, 4-Dec-2026); this suite was written for the old default, so it sets them off on purpose and turns one on only where a case says so. */
for (const k of ["CHANGE_WATCHER", "DELETION_CHECK", "PUSH_HOLD", "PUSH_MIRROR_NOW"]) process.env[k] = "off";

process.env.MKCP_OFFLINE = "true";
for (const k of Object.keys(process.env)) {
  if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_(TALLY_ROLE|PRACTICE_|PRIMARY_MODE|ERP_)/.test(k) || k === "CHANGE_WATCHER") delete process.env[k];
}
process.env.MKCP_TALLY_ROLE = "sandbox";
process.env.PUSH_HOLD = "on";   // sections 1 to 6 test the hold itself; section 7 flips the switch off and proves the old behaviour (PUSH_HOLD is off by default)
guardScriptWrites("test-push-hold");   // 3-Dec-2026: it pushes through a simulated Tally only (sockets are refused above); the gate states that
const REAL_SOCKET_ERROR = "REAL SOCKET ATTEMPTED: this test must never connect to Tally or Supabase";
const refuseSocket = (): never => { throw new Error(REAL_SOCKET_ERROR); };
(http as any).request = refuseSocket;
(http as any).get = refuseSocket;
(net.Socket.prototype as any).connect = refuseSocket;
(globalThis as any).fetch = refuseSocket;

const here = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const realLog = console.log.bind(console);
const say = (s: string) => process.stdout.write(s + "\n");
const ok = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; say(`  ok    ${label}`); } else { fail++; say(`  FAIL  ${label}${detail ? "  -  " + detail : ""}`); }
};
const section = (s: string) => say(`\n  ${s}\n  ${"-".repeat(66)}`);
const quiet = () => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; };
const loud = () => { console.log = realLog; };
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const URL_ = "http://fake.invalid:9000";
const GUID = "GUID-ZZ-HOLD-TEST";

async function main(): Promise<void> {
  const fx = await import("./guardrails/fixtures.js");
  process.env.MKCP_PRACTICE_COMPANY = fx.COMPANY;
  process.env.MKCP_PRACTICE_COMPANY_GUID = GUID;
  const [{ SimTally }, tallyMock, busy, gate, safe, tally, masters, counters, cw, rtMod, pr, statusRoutine, detMod] = await Promise.all([
    import("./guardrails/simulate.js"), import("../src/services/tallyMock.js"), import("../src/services/tallyBusy.js"),
    import("../src/services/tallyGate.js"), import("../src/services/safePush.js"), import("../src/tally.js"),
    import("../src/services/tallyMasters.js"), import("../src/services/tallyCounters.js"), import("../src/services/changeWatcher.js"),
    import("../src/services/realtimeSync.js"), import("../src/services/primaryRunner.js"), import("../src/services/statusRoutine.js"),
    import("../src/services/changeDetector.js"),
  ]);
  const COMPANY = fx.COMPANY;

  // ── The timed simulated Tally ─────────────────────────────────────────────────────
  type Kind = "push" | "bg" | "other";
  interface Hit { id: string; kind: Kind; s: number; e: number }
  const sim = new SimTally(fx.fixtureOpenBills());
  let hits: Hit[] = [];
  let voucherCounter = 100;
  const DELAY: Record<string, number> = { IMPORT: 40, MkVerify: 80, MkBills: 40, MkAlterId: 8, MkChanged: 30, "List of Companies": 4 };
  const slow = { counter: 0 };   // extra milliseconds on a counter read, for the "already on the wire" scenario
  const head = `<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>`;
  const tail = `</COLLECTION></DATA></BODY></ENVELOPE>`;
  const inner = sim.transport();
  const transport = async (url: string, xml: string): Promise<string> => {
    const imp = /<TALLYREQUEST>\s*Import/i.test(xml);
    const id = imp ? "IMPORT" : (/<ID[^>]*>([^<]+)<\/ID>/i.exec(xml)?.[1]?.trim() ?? "");
    const kind: Kind = imp || id === "MkBills" || id === "MkVerify" ? "push" : id === "MkAlterId" || id === "MkChanged" ? "bg" : "other";
    const hit: Hit = { id, kind, s: Date.now(), e: 0 };
    hits.push(hit);
    try {
      await delay((DELAY[id] ?? 5) + (id === "MkAlterId" ? slow.counter : 0));
      if (id === "List of Companies") return `${head}<COMPANY NAME="${COMPANY}"><GUID>${GUID}</GUID></COMPANY>${tail}`;
      if (id === "MkAlterId") return `${head}<COMPANY NAME="${COMPANY}"><NAME TYPE="String">${COMPANY}</NAME><ALTVCHID TYPE="Number">${voucherCounter}</ALTVCHID></COMPANY>${tail}`;
      if (id === "MkChanged") return head + tail;
      return await inner(url, xml);
    } finally { hit.e = Date.now(); }
  };
  const fresh = () => { hits = []; slow.counter = 0; tally.resetListingCache(); gate.resetGate(); masters.primeMastersForTest(fx.fixtureMasters()); };
  const payload = (n: string) => {
    const p = fx.receipt(`ZZ/HOLD/${n}`, fx.PARTY_LOCAL, 1000, "Agst Ref", "26-27/0460");
    p.remoteId = `MKCP|ZZHOLD|${n}`;
    return p;
  };
  /** The push's own span: first push-kind request start to last push-kind request end. */
  const pushSpan = () => {
    const p = hits.filter((h) => h.kind === "push");
    return p.length ? { s: Math.min(...p.map((h) => h.s)), e: Math.max(...p.map((h) => h.e)) } : null;
  };
  const bgInside = () => { const sp = pushSpan(); return sp ? hits.filter((h) => h.kind === "bg" && h.s < sp.e && h.e > sp.s) : []; };
  const bgBefore = (t: number) => hits.filter((h) => h.kind === "bg" && h.s < t);
  const bgCounter = (): Promise<number | null> => busy.runAsBackground(async () => (await counters.readCounters(URL_, COMPANY, 5_000)).vouchers);

  tallyMock.installMock(transport);
  quiet();

  // ═══ 1. The lock itself ═════════════════════════════════════════════════════════
  loud(); section("1. THE LOCK: ONE HELD STRETCH, NO SECOND LOCK");
  quiet();
  {
    gate.resetGate();
    const order: string[] = [];
    const held = gate.withTallyHold(URL_, "stretch", async () => {
      order.push(`start held=${busy.isPushHeld()} label=${busy.pushHeldLabel()}`);
      await gate.withTally(URL_, "step 1", async () => { order.push("step 1"); await delay(10); });
      await gate.withTally(URL_, "step 2", async () => { order.push("step 2"); await delay(10); });
      // a second hold taken from inside the stretch (the renumbered retry, a bank plan's pushes) simply runs
      await gate.withTallyHold(URL_, "inner stretch", async () => { order.push("inner"); });
      order.push("end");
    });
    const after = gate.withTally(URL_, "queued after", async () => { order.push("queued"); });
    await Promise.all([held, after]);
    loud();
    ok("a stretch runs its own withTally steps and a nested stretch straight through, and a caller queued behind it waits for the end", order.join(" | ") === "start held=true label=stretch | step 1 | step 2 | inner | end | queued", order.join(" | "));
    ok("the hold is let go at the end", !busy.isPushHeld() && busy.pushHeldLabel() === null);
    quiet();

    let nested = "";
    try { await gate.withTally(URL_, "outer", async () => { await gate.withTally(URL_, "inner", async () => 1); }); } catch (e) { nested = (e as Error).message; }
    let holdInGate = "";
    try { await gate.withTally(URL_, "outer2", async () => { await gate.withTallyHold(URL_, "h", async () => 1); }); } catch (e) { holdInGate = (e as Error).message; }
    let nestedInHold = "";
    try { await gate.withTallyHold(URL_, "h2", async () => { await gate.withTally(URL_, "a", async () => { await gate.withTally(URL_, "b", async () => 1); }); }); } catch (e) { nestedInHold = (e as Error).message; }
    loud();
    ok("nesting a gate step inside a gate step is still refused (and says so, not a hang)", /was called inside withTally\("outer"\)/.test(nested), nested);
    ok("taking a hold from inside a gate step is refused too", /withTallyHold\("h"\) was called inside withTally\("outer2"\)/.test(holdInGate), holdInGate);
    ok("a gate step inside a gate step inside a stretch is refused", /was called inside withTally\("a"\)/.test(nestedInHold), nestedInHold);
    quiet();

    // two callers at once: the second queues (the old process-wide flag threw "nested" for it)
    const seen: string[] = [];
    let err = "";
    try {
      await Promise.all([
        gate.withTally(URL_, "first", async () => { seen.push("first in"); await delay(30); seen.push("first out"); }),
        (async () => { await delay(5); await gate.withTally(URL_, "second", async () => { seen.push("second in"); }); })(),
      ]);
    } catch (e) { err = (e as Error).message; }
    loud();
    ok("two concurrent gate callers queue in order; the second is not mistaken for a nested call", !err && seen.join() === "first in,first out,second in", err || seen.join());
    quiet();

    // a stretch that throws lets go and the waiting background request is released
    const bgWaiting = (async () => { await delay(5); return busy.runAsBackground(() => tally.tallyPost(URL_, counters.countersRequest(COMPANY), 5_000, true)); })();
    let thrown = "";
    try { await gate.withTallyHold(URL_, "boom", async () => { await delay(30); throw new Error("simulated: connection reset"); }); } catch (e) { thrown = (e as Error).message; }
    const bgDone = await bgWaiting.then(() => "ran", (e) => `failed: ${(e as Error).message}`);
    loud();
    ok("a stretch that throws gives the error back, lets go, and the background request that waited then runs", thrown === "simulated: connection reset" && !busy.isPushHeld() && bgDone === "ran", `${thrown} / ${bgDone}`);
    quiet();

    // two pushes never overlap
    fresh();
    const pa = safe.safePush(URL_, COMPANY, payload("A")), pb = safe.safePush(URL_, COMPANY, payload("B"));
    const [ra, rb] = await Promise.all([pa, pb]);
    const pushes = hits.filter((h) => h.kind === "push").sort((x, y) => x.s - y.s);
    const overlap = pushes.some((h, i) => i > 0 && h.s < pushes[i - 1].e);
    loud();
    ok("two pushes at once both land and never overlap on the wire", ra.ok && rb.ok && !overlap, `${ra.ok} ${rb.ok} overlap=${overlap} ${[...ra.errors, ...rb.errors, ...ra.differences].join("|")}`);
    quiet();
  }

  // ═══ 2. Red first: the old behaviour ════════════════════════════════════════════
  loud(); section("2. RED FIRST: THE OLD PER-STEP GATE LETS A BACKGROUND REQUEST IN BETWEEN");
  quiet();
  {
    fresh();
    // what safePush used to be: each step its own gate call, the stretch between them open
    const oldPush = async () => {
      await gate.withTally(URL_, "push", () => tally.tallyPost(URL_, `<ENVELOPE><HEADER><TALLYREQUEST>Import</TALLYREQUEST></HEADER><BODY><DATA><TALLYMESSAGE><SVCURRENTCOMPANY>${COMPANY}</SVCURRENTCOMPANY></TALLYMESSAGE></DATA></BODY></ENVELOPE>`.replace("<TALLYMESSAGE><SVCURRENTCOMPANY>", "<TALLYMESSAGE>").replace("</SVCURRENTCOMPANY></TALLYMESSAGE>", "</TALLYMESSAGE>").replace("<BODY>", `<BODY><DESC><STATICVARIABLES><SVCURRENTCOMPANY>${COMPANY}</SVCURRENTCOMPANY></STATICVARIABLES></DESC>`), 5_000, true).catch(() => ""));
      await delay(3);   // parse the reply
      await gate.withTally(URL_, "verify", () => tally.tallyPost(URL_, counters.countersRequest(COMPANY).replace("MkAlterId", "MkVerify"), 5_000, true).catch(() => ""));
    };
    const p = oldPush();
    await delay(20);
    const poll = tally.tallyPost(URL_, counters.countersRequest(COMPANY), 5_000, true);   // an ordinary reader: nothing makes it wait
    await Promise.all([p, poll]);
    const imp = hits.find((h) => h.id === "IMPORT");
    const ver = hits.find((h) => h.id === "MkVerify");
    const bg = hits.find((h) => h.id === "MkAlterId");
    loud();
    ok("the harness can see it: with per-step gating a counter read lands beside the push's own requests", !!imp && !!ver && !!bg && bg.s < ver.e && bg.e > imp.s, JSON.stringify(hits.map((h) => [h.id, h.s % 10000, h.e % 10000])));
    quiet();
  }

  // ═══ 3. A real safePush against the simulated Tally ═════════════════════════════
  loud(); section("3. A REAL safePush: ONE HELD STRETCH, MASTERS TO READ-BACK");
  quiet();
  {
    // 3a: background requests issued during the push
    fresh();
    const polls: Promise<unknown>[] = [];
    const pushP = safe.safePush(URL_, COMPANY, payload("C"));
    const errs: string[] = [];
    for (const at of [15, 60, 110, 160, 230, 320, 420, 520]) polls.push((async () => { await delay(at); try { await bgCounter(); } catch (e) { errs.push((e as Error).message); } })());
    polls.push((async () => { await delay(70); try { await busy.runAsBackground(() => new detMod.ChangeDetector().mastersChangedSince(URL_, COMPANY, { masterId: 5, transactionId: 5, fetchedAt: "" })); } catch (e) { errs.push((e as Error).message); } })());
    const res = await pushP;
    await Promise.all(polls);
    const sp = pushSpan()!;
    const bgs = hits.filter((h) => h.kind === "bg");
    loud();
    ok("the push lands and reads back clean", res.ok && res.stage === "done", `${res.stage} ${[...res.errors, ...res.differences].join("|")}`);
    ok("it asked Tally for its Agst Ref bills, the import and the read-back, in that order", hits.filter((h) => h.kind === "push").map((h) => h.id).join() === "MkBills,IMPORT,MkVerify", hits.map((h) => h.id).join());
    ok("no background request overlaps the push or falls between its own requests, settle pauses included", bgInside().length === 0, JSON.stringify(bgInside().map((h) => [h.id, h.s - sp.s, h.e - sp.s])));
    ok("every background request issued during the push waited and then ran (none failed)", errs.length === 0 && bgs.length >= 9 && bgs.every((h) => h.s >= sp.e), `errs=${errs.join("|")} bgs=${bgs.length}`);
    quiet();

    // 3b: one already on the wire when the push is asked for
    fresh();
    slow.counter = 120;
    const early = bgCounter();
    await delay(25);   // the counter read is now on the wire (8 + 120 ms)
    const onWire = busy.backgroundInFlight();
    const res2 = await safe.safePush(URL_, COMPANY, payload("D"));
    await early;
    const firstPush = hits.filter((h) => h.kind === "push").sort((x, y) => x.s - y.s)[0];
    const theBg = hits.find((h) => h.id === "MkAlterId")!;
    loud();
    ok("a background request already on the wire when the push is asked for finishes first; the push's first request starts after it ends", res2.ok && onWire === 1 && firstPush.s >= theBg.e, `onWire=${onWire} push ${firstPush.s - theBg.s} vs bg end ${theBg.e - theBg.s}`);
    ok("nothing is left counted as on the wire", busy.backgroundInFlight() === 0);
    quiet();

    // 3c: a poll every 5 ms for the whole push
    fresh();
    let stop = false;
    const spam = (async () => { while (!stop) { try { await bgCounter(); } catch { /* counted below */ } await delay(5); } })();
    const res3 = await safe.safePush(URL_, COMPANY, payload("E"));
    stop = true; await spam;
    const sp3 = pushSpan()!;
    const inside = bgInside();
    const during = hits.filter((h) => h.kind === "bg" && h.s > sp3.s && h.s < sp3.e);
    loud();
    ok("a counter poll every 5 ms for the whole push: still none inside it", res3.ok && inside.length === 0 && hits.some((h) => h.kind === "bg"), `${inside.length} inside; push ${sp3.e - sp3.s} ms`);
    ok("and the poll was held, not dropped: nothing started during the stretch", during.length === 0, `${during.length}`);
    quiet();
  }

  // ═══ 4. Every kind of background reader ═════════════════════════════════════════
  loud(); section("4. EACH BACKGROUND READER GIVES WAY TO A PUSH");
  quiet();
  {
    // 4a: the change watcher, its own read, busy flag OFF so only the request-level wait is proved
    fresh();
    const reads: number[] = [];
    const w = new cw.ChangeWatcher({
      read: async () => { reads.push(Date.now()); return counters.readCounters(URL_, COMPANY, 5_000); },
      expectName: () => COMPANY, nudge: () => {}, busy: () => false, active: () => true,
    }, { ...cw.watcherOptions({}), pollMs: 10, debounceMs: 20, capMs: 60, backoffMaxMs: 50, busyRetryMs: 10, fallbackMs: 200 });
    w.start();
    await delay(60);                         // a baseline and a few polls
    hits = hits.filter(() => false);
    const res = await safe.safePush(URL_, COMPANY, payload("F"));
    await delay(80);
    const sp = pushSpan()!;
    const polledAfter = hits.filter((h) => h.kind === "bg" && h.s >= sp.e).length;
    w.stop();
    loud();
    ok("the change watcher's counter reads: none inside the push, they resume after it", res.ok && bgInside().length === 0 && polledAfter > 0, `${bgInside().length} inside, ${polledAfter} after`);
    ok("and a read that waited is not a failure: no failed read, no fall back, still healthy", w.status.fails === 0 && w.status.fallbacks === 0 && w.status.slowReads === 0 && w.status.lastError === null, `fails ${w.status.fails} err ${w.status.lastError}`);
    quiet();

    // 4b: the watcher with the flag wired as index.ts wires it: it skips instead of waiting
    fresh();
    const w2 = new cw.ChangeWatcher({
      read: () => counters.readCounters(URL_, COMPANY, 5_000), expectName: () => COMPANY, nudge: () => {}, busy: () => busy.isPushHeld(), active: () => true,
    }, { ...cw.watcherOptions({}), pollMs: 10, debounceMs: 20, capMs: 60, backoffMaxMs: 50, busyRetryMs: 10, fallbackMs: 200 });
    w2.start(); await delay(40);
    const skippedBefore = w2.status.skipped.busy;
    const res4 = await safe.safePush(URL_, COMPANY, payload("G"));
    w2.stop();
    loud();
    ok("wired to isPushHeld() (as index.ts does), the watcher sends no read at all during the push and counts it as busy", res4.ok && bgInside().length === 0 && w2.status.skipped.busy > skippedBefore, `skipped ${skippedBefore} -> ${w2.status.skipped.busy}`);
    quiet();

    // 4c: the old mirror (real RealtimeSync + ChangeDetector). A tick under way when the push comes, then one nudged during it.
    fresh();
    const orch = { syncMastersOnly: async () => ({ success: true }), syncChangedVouchers: async () => ({ tallymessage: [] }) } as never;
    const rt = new rtMod.RealtimeSync(URL_, orch, null, { tickMs: 3_600_000 });
    await rt.start();
    rt.setWatched(true);
    hits = [];
    const tickRun = (rt as any).tick() as Promise<void>;       // masters poll (2 requests), then a voucher scan (3)
    rt.nudge("vouchers");                                       // (a tick is in flight: this one is coalesced)
    await delay(12);
    const onWire4 = hits.filter((h) => h.kind === "bg" && h.e === 0).length;
    const res5 = await safe.safePush(URL_, COMPANY, payload("H"));
    await tickRun;
    const sp5 = pushSpan()!;
    loud();
    ok("the old mirror: a tick under way when the push is asked for had requests on the wire (the test is meaningful)", onWire4 > 0, `${onWire4}`);
    ok("the old mirror's polls: none overlaps the push or falls between its requests", res5.ok && bgInside().length === 0, JSON.stringify(bgInside().map((h) => [h.id, h.s - sp5.s])));
    quiet();
    // a tick that STARTS during a push stands down at once (no request sent, counted as busy) and comes back by itself
    fresh();
    const skipped0 = rt.getStatus().skipped.busy;
    const pushing = safe.safePush(URL_, COMPANY, payload("I"));
    await delay(30);
    await (rt as any).tick();
    const sentDuring = hits.filter((h) => h.kind === "bg").length;
    await pushing;
    loud();
    ok("a tick that starts during a push sends nothing and counts as busy", sentDuring === 0 && rt.getStatus().skipped.busy === skipped0 + 1, `sent ${sentDuring}, skipped ${skipped0} -> ${rt.getStatus().skipped.busy}`);
    quiet();
    rt.stop();

    // 4d: a pass of the ERP mirror loop: its request waits for the push
    fresh();
    const runners = {
      mirror: async () => { await tally.tallyPost(URL_, counters.countersRequest(COMPANY), 5_000, true); return { state: "swapped", error: null }; },
      check: async () => ({ state: "ok", error: null }), repull: async () => null, accepted: async () => [],
    } as never;
    const store = { acceptedRuns: async () => [], lastFullRun: async () => ({ finished_at: new Date(Date.now() - 3600_000).toISOString() }) } as never;
    const plan = { hasMark: async () => true, fullDue: async () => false, lastCheckAt: async () => new Date(Date.now() - 3600_000), queuedRepulls: async () => 0 } as never;
    const loop = new pr.PrimaryMirrorLoop({ store, tally: {} as never, plan, tickMs: 300_000, log: () => {}, runners, queueBusy: () => false });
    const pushing2 = safe.safePush(URL_, COMPANY, payload("J"));
    await delay(20);
    const passP = loop.tick();
    const [res6, rep] = await Promise.all([pushing2, passP]);
    const sp6 = pushSpan()!;
    const loopHit = hits.find((h) => h.id === "MkAlterId");
    loud();
    ok("the ERP mirror loop's pass: its Tally request waits for the push and then runs (the pass succeeds)", res6.ok && !!loopHit && loopHit.s >= sp6.e && rep.did.length > 0 && rep.did[0].state === "swapped", `${rep.did.map((d) => d.state).join()} bg at +${loopHit ? loopHit.s - sp6.e : "none"} ms after the push`);
    quiet();

    // 4e: the status check's counter read, and a pull-sync route's work (runAsBackground around the route's next())
    fresh();
    const pushing3 = safe.safePush(URL_, COMPANY, payload("K"));
    await delay(20);
    const aid = statusRoutine.readAlterId(URL_, COMPANY);                    // not marked background on its own
    const viaStatus = busy.runAsBackground(() => statusRoutine.readAlterId(URL_, COMPANY));   // how runStatusCheck calls it
    const route = busy.runAsBackground(async () => { await delay(1); await tally.tallyPost(URL_, counters.countersRequest(COMPANY), 5_000, true); });
    const [res7] = await Promise.all([pushing3, aid, viaStatus, route]);
    const sp7 = pushSpan()!;
    const bg7 = hits.filter((h) => h.kind === "bg").sort((a, b) => a.s - b.s);
    loud();
    ok("a status-check counter read (background) and a pull-sync route's request both wait; only the unmarked read goes straight in", res7.ok && bg7.length === 3 && bg7.filter((h) => h.s >= sp7.e).length === 2 && bg7.filter((h) => h.s < sp7.s || h.s < sp7.e).length >= 1, bg7.map((h) => h.s - sp7.s).join());
    quiet();
    const src = (f: string) => readFileSync(join(here, "..", "src", f), "utf8");
    loud();
    ok("runStatusCheck, a pull-sync route's next(), the old mirror's tick and start, and the ERP mirror loop's tick are all wrapped as background work", /export function runStatusCheck[\s\S]{0,200}runAsBackground/.test(src("services/statusRoutine.ts")) && /runAsBackground\(\(\) => next\(\)\)/.test(src("index.ts")) && /runAsBackground\(\(\) => this\.tickNow\((source)?\)\)/.test(src("services/realtimeSync.ts")) && /runAsBackground\(\(\) => this\.begin\(\)\)/.test(src("services/realtimeSync.ts")) && /runAsBackground\(\(\) => this\.tickNow\(\)\)/.test(src("services/primaryRunner.ts")));
    ok("the change watcher marks its read as background itself, and index.ts's busy flag includes the push hold", /runAsBackground\(\(\) => this\.deps\.read\(\)\)/.test(src("services/changeWatcher.ts")) && /busy: \(\) => isTallyBusy\(\) \|\| isPushHeld\(\)/.test(src("index.ts")));
    ok("safePush takes the hold around its whole body (and the retry recursion re-enters it)", /return withTallyHold\(/.test(src("services/safePush.ts")) && /safePushHeld/.test(src("services/safePush.ts")));
    quiet();
  }

  // ═══ 5. No push: nothing is slowed ══════════════════════════════════════════════
  loud(); section("5. WITH NO PUSH IN FLIGHT BACKGROUND REQUESTS ARE NOT HELD");
  quiet();
  {
    fresh();
    const t0 = Date.now();
    await Promise.all([bgCounter(), bgCounter(), bgCounter(), bgCounter()]);
    const took = Date.now() - t0;
    const sorted = hits.filter((h) => h.id === "MkAlterId").sort((a, b) => a.s - b.s);
    loud();
    ok("four background reads with no push run together, not one after another", took < 4 * 8 + 80 && sorted[3].s - sorted[0].s < 30, `${took} ms`);
    ok("no hold, nothing on the wire afterwards", !busy.isPushHeld() && busy.backgroundInFlight() === 0);
    quiet();
  }

  // ═══ 6. Review fixes ═══════════════════════════════════════════════════════════
  loud(); section("6. REVIEW FIXES: A QUEUED SYNC DOES NOT EXCUSE A CRASH; THE LONG WAIT IS LOGGED; A DEAD HOLD IS GONE; EVERY CALLER IS CLASSIFIED");
  quiet();
  {
    // a pull sync that merely QUEUED behind the push raises the busy flag (syncGuard does on entry) but has no request on the wire: a real crash counts
    fresh();
    busy.beginTallyWork();
    const queuedSync = busy.runAsBackground(() => tally.tallyPost(URL_, counters.countersRequest(COMPANY), 5_000, true));
    let err1: unknown = null, err2: unknown = null;
    try { await gate.withTallyHold(URL_, "crashing push 1", async () => { await gate.withTally(URL_, "step", async () => { await delay(5); throw new Error("simulated: Tally crashed"); }); }); } catch (e) { err1 = e; }
    const after1 = gate.gateState().consecutiveFailures;
    try { await gate.withTallyHold(URL_, "crashing push 2", async () => { await gate.withTally(URL_, "step", async () => { throw new Error("simulated: Tally crashed"); }); }); } catch (e) { err2 = e; }
    await queuedSync;
    busy.endTallyWork();
    loud();
    ok("a real crash in a push, with a sync only queued behind it (busy flag up, nothing on the wire), is a real failure, not 'busy'", !(err1 instanceof gate.TallyBusyError) && (err1 as Error)?.message === "simulated: Tally crashed" && after1 === 1, `${(err1 as Error)?.message} count ${after1}`);
    ok("and it counts towards the circuit breaker: the second crash opens it", gate.gateState().state === "open" && !(err2 instanceof gate.TallyBusyError), gate.gateState().state);
    quiet();
    gate.resetGate();
    // the old excuse still works when a pull really IS on the wire (TALLY-6): not inside a hold, a request of the pull in flight
    busy.beginTallyWork();
    let release: () => void = () => {};
    const onWire = busy.runAsBackground(() => busy.gateBackgroundRequest(() => new Promise<void>((r) => { release = r; }), "pull"));
    let err3: unknown = null;
    try { await gate.withTally(URL_, "plain step", async () => { throw new Error("simulated: timeout"); }); } catch (e) { err3 = e; }
    release(); await onWire; busy.endTallyWork();
    loud();
    ok("(control) a failure while a pull request is really on the wire is still reported as busy, not breaker evidence", err3 instanceof gate.TallyBusyError && gate.gateState().consecutiveFailures === 0);
    quiet();
    gate.resetGate();
  }
  {
    // a push that waits long for a background request on the wire says so, naming the request
    fresh();
    busy.setHoldWaitLogMs(40);
    const warns: string[] = [];
    const realWarn = console.warn; console.warn = (...a: unknown[]) => { warns.push(a.join(" ")); };
    slow.counter = 200;
    const early = bgCounter();
    await delay(15);
    const r = await safe.safePush(URL_, COMPANY, payload("L"));
    await early;
    console.warn = realWarn;
    busy.setHoldWaitLogMs(10_000);
    loud();
    ok("a push that waited past the limit for a background request logged it, with the push's name and the request's id", r.ok && warns.some((w) => /\[tallyHold\].*push Receipt.*waited.*MkAlterId/.test(w)), warns.join(" | "));
    quiet();
    fresh();
    busy.setHoldWaitLogMs(40);
    const warns2: string[] = [];
    console.warn = (...a: unknown[]) => { warns2.push(a.join(" ")); };
    await safe.safePush(URL_, COMPANY, payload("M"));
    console.warn = realWarn;
    busy.setHoldWaitLogMs(10_000);
    loud();
    ok("a push with nothing on the wire logs no wait", !warns2.some((w) => /tallyHold/.test(w)), warns2.join(" | "));
    quiet();
  }
  {
    // work a stretch spawns and leaves running (P2.7's push-to-mirror write is one) must not keep the stretch's pass
    fresh();
    const seen: { hold?: boolean; gate?: string | null; bg?: boolean; late?: string }[] = [];
    await gate.withTallyHold(URL_, "spawner", async () => {
      await gate.withTally(URL_, "a step", async () => {
        setTimeout(() => { const c = busy.tallyCtx(); seen.push({ hold: !!c?.hold, gate: c?.gate ?? null, bg: !!c?.background }); }, 300);   // outlives the step and the stretch
      });
      void (async () => {
        await delay(80);
        const c = busy.tallyCtx();
        let late = "queued";
        try { await gate.withTally(URL_, "late step", async () => 1); } catch (e) { late = (e as Error).message; }
        seen.push({ hold: !!c?.hold, gate: c?.gate ?? null, bg: !!c?.background, late });
      })();
    });
    await delay(450);
    loud();
    ok("work spawned inside a step or a stretch sees no hold and no gate step after they end", seen.length === 2 && seen.every((x) => !x.hold && x.gate === null), JSON.stringify(seen));
    ok("and its own withTally simply queues: no 'nested' error, no bypass of the chain", seen[1]?.late === "queued", seen[1]?.late);
    quiet();
    const bgSeen: boolean[] = [];
    await busy.runAsBackground(async () => {
      await gate.withTallyHold(URL_, "inside background", async () => { setTimeout(() => { bgSeen.push(!!busy.tallyCtx()?.background && !busy.tallyCtx()?.hold); }, 40); });
      await delay(80);
    });
    loud();
    ok("work spawned inside a stretch that a background flow started goes back to being background when the stretch ends", bgSeen.join() === "true", bgSeen.join());
    quiet();
  }
  {
    // the queue agent's reads are held stretches, one request each
    fresh();
    const { tallySeams, tallyPinSeam } = await import("../src/services/erpJobAgent.js");
    const heldDuring: boolean[] = [];
    const post = async (_u: string, xml: string): Promise<string> => { heldDuring.push(busy.isPushHeld()); return await transport(URL_, xml); };
    const entry = { company: COMPANY, guid: GUID, from: "2026-04-01", to: "2027-03-31" } as never;
    const seams = tallySeams(URL_, post);
    try { await seams.companyLoaded(entry); } catch { /* the reply's shape does not matter, only that it was held */ }
    await tallyPinSeam(URL_, post)(COMPANY).catch(() => null);
    loud();
    ok("the queue agent's company-list read and its pin check each ran as a held stretch", heldDuring.length >= 2 && heldDuring.every(Boolean), heldDuring.join());
    ok("and nothing is left held afterwards", !busy.isPushHeld());
    quiet();
  }
  {
    // classification: each class of caller is marked in code
    const src = (f: string) => readFileSync(join(here, "..", "src", f), "utf8");
    loud();
    const idx = src("index.ts");
    ok("index.ts: every route handler is background work (one middleware); read routes and the health ping answer busy while a push is held; the preflight listing is background",
      /app\.use\(\(_req, _res, next\) => \{ runAsBackground\(\(\) => next\(\)\); \}\)/.test(idx) && /tallyOccupied = \(\): boolean => isTallyBusy\(\) \|\| isPushHeld\(\)/.test(idx) && (idx.match(/if \(tallyOccupied\(\)\)/g) ?? []).length >= 4 && /runAsBackground\(\(\) => tallyPost\(TALLY, HEALTH_XML, 10_000, true\)\)/.test(idx));
    ok("pushAgent.ts: its health ping skips while a push is held and is background", /isTallyBusy\(\) \|\| isPushHeld\(\)\) return true/.test(src("services/pushAgent.ts")) && /runAsBackground\(\(\) => tallyPost\(tallyUrl, HEALTH_XML/.test(src("services/pushAgent.ts")));
    const ja = src("services/erpJobAgent.ts");
    ok("erpJobAgent.ts: find, stamp, numbers, company list, masters, master write, master id and the pin are each a held stretch", ["queue find", "queue stamp", "queue numbers", "queue company list", "queue masters", "queue master write", "queue master id", "queue pin"].every((l) => ja.includes(`"${l}"`)));
    ok("primaryRunner.ts: the readback runner's read is a held stretch", /withTallyHold\(k\.tallyUrl, "queue readback"/.test(src("services/primaryRunner.ts")));
    quiet();
  }

  // ═══ 7. THE SWITCH: PUSH_HOLD is off by default, and off is exactly the 1.5.33 behaviour ═══════════════
  loud(); section("7. PUSH_HOLD: OFF BY DEFAULT; OFF IS THE OLD BEHAVIOUR, ON IS THE HOLD");
  quiet();
  {
    loud();
    /* Owner, 4-Dec-2026 (1.5.35): on by default; only the word off (any case, spaces ignored) turns it off. */
    ok("PUSH_HOLD is off only for the word off", ["off", "OFF", " Off "].every((v) => !busy.pushHoldOn({ PUSH_HOLD: v })) && [undefined, "", "0", "1", "true", "yes", "on", "ON"].every((v) => busy.pushHoldOn({ PUSH_HOLD: v })));
    ok("with no environment at all it is on", busy.pushHoldOn({}));
    quiet();
    process.env.PUSH_HOLD = "off";
    try {
      // 7a: the lock primitives are inert
      gate.resetGate();
      const ev: string[] = [];
      let sawHeld: boolean = true; let ctxInHold: unknown = "unset";
      const A = gate.withTallyHold(URL_, "A", async () => { ev.push("A start"); sawHeld = busy.isPushHeld(); ctxInHold = busy.tallyCtx() ?? "none"; await delay(40); ev.push("A end"); });
      const B = gate.withTallyHold(URL_, "B", async () => { ev.push("B start"); await delay(5); ev.push("B end"); });
      await Promise.all([A, B]);
      let bgCtx: unknown = "unset"; let bgCount = -1;
      await busy.runAsBackground(async () => { bgCtx = busy.tallyCtx() ?? "none"; bgCount = busy.backgroundInFlight(); await delay(1); });
      loud();
      ok("off: two holds run at once (no queue, no hold taken), and nothing reads as held", ev.join(" | ") === "A start | B start | B end | A end" && (sawHeld as boolean) === false && ctxInHold === "none", ev.join(" | "));
      ok("off: runAsBackground marks nothing and counts nothing on the wire", bgCtx === "none" && bgCount === 0, `${String(bgCtx)} ${bgCount}`);
      quiet();

      // the old gate: a nested call is refused by the old flag, and so is a merely concurrent one (the 1.5.33 behaviour, kept)
      gate.resetGate();
      let nested = ""; let conc = "";
      try { await gate.withTally(URL_, "outer", async () => { await gate.withTally(URL_, "inner", async () => 1); }); } catch (e) { nested = (e as Error).message; }
      const first = gate.withTally(URL_, "first", async () => { await delay(40); });
      await delay(10);
      const second = gate.withTally(URL_, "second", async () => 2).catch((e) => { conc = (e as Error).message; });
      await Promise.all([first, second]);
      loud();
      ok("off: withTally is the old gate: nesting is refused by name", /withTally\("inner"\) was called inside withTally\("outer"\)/.test(nested), nested);
      ok("off: and, as on 1.5.33, a merely concurrent caller is refused too (the process-wide flag)", /withTally\("second"\) was called inside withTally\("first"\)/.test(conc), conc);
      quiet();

      // a real safePush: same requests in the same order, a background read is NOT held back, nothing reads as held
      fresh();
      const polls: Promise<unknown>[] = []; const errs: string[] = []; let everHeld = false;
      const pushP = safe.safePush(URL_, COMPANY, payload("OFF1"));
      const sampler = (async () => { for (let i = 0; i < 40; i++) { if (busy.isPushHeld()) everHeld = true; await delay(15); } })();
      for (const at of [15, 60, 110, 160, 230, 320, 420, 520]) polls.push((async () => { await delay(at); try { await bgCounter(); } catch (e) { errs.push((e as Error).message); } })());
      const res = await pushP;
      await Promise.all([...polls, sampler]);
      const sp = pushSpan()!;
      const bgs = hits.filter((h) => h.kind === "bg");
      loud();
      ok("off: the push lands and reads back clean, with the same three requests in the same order", res.ok && res.stage === "done" && hits.filter((h) => h.kind === "push").map((h) => h.id).join() === "MkBills,IMPORT,MkVerify", `${res.stage} ${hits.map((h) => h.id).join()}`);
      ok("off: a background read issued during the push is not held back (some start before the push ends), none fail, nothing is ever held", errs.length === 0 && bgs.length === 8 && bgs.some((h) => h.s < sp.e) && !everHeld, `errs=${errs.length} bgs=${bgs.length} everHeld=${everHeld}`);
      ok("off: nothing is left held or counted on the wire afterwards", !busy.isPushHeld() && busy.backgroundInFlight() === 0);
      quiet();
    } finally {
      process.env.PUSH_HOLD = "on";
    }
  }

  tallyMock.uninstallMock();
  loud();
  say(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { loud(); console.error(e); process.exit(1); });
