/**
 * One Tally read per change (owner, 5-Dec-2026). Offline: no Tally, no database.
 * A watched scan whose size is known from the change watcher's counter skips the change-list read and does the detail read only.
 * Anything unknown (first scan, no counter, a counter that did not move or went back, a rise above the ceiling, timed mode) reads the
 * change list first, exactly as before. A failed write keeps the cursor and the counter mark.
 */
import { RealtimeSync } from "../src/services/realtimeSync.js";

let failed = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : `: got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`}`);
};

type World = { list: number; detail: number; tallyIds: number[]; writeError: boolean; written: number };

function make(world: World, opts: { watched: boolean; maxChanged?: number }) {
  const orchestrator = {
    async syncChangedVouchers(_c: string, since: number) {
      world.detail++;
      return { tallymessage: world.tallyIds.filter((id) => id > since).map((id) => ({ alterid: id, guid: `g${id}` })) };
    },
  };
  const supabase = {
    async syncVouchers(rows: any[]) { world.written += rows.length; return { errors: world.writeError ? ["lines did not land"] : [] }; },
  };
  const rt = new RealtimeSync("http://tally.invalid:9000", orchestrator as never, supabase as never, { maxChanged: opts.maxChanged ?? 400 });
  const r = rt as any;
  r.detector = {
    async whatChanged(_u: string, _c: string, since: { transactionId: number }) {
      world.list++;
      const above = world.tallyIds.filter((id) => id > since.transactionId);
      return { vouchers: { count: above.length, maxAlterId: above.length ? Math.max(...above) : since.transactionId, voucherNumbers: above.map(String) } };
    },
    async mastersChangedSince() { return false; },
    updateSnapshot() {},
  };
  r.company = "ZZ TEST CO";
  r.cursor = { masterId: 1, transactionId: 100, fetchedAt: "" };
  rt.setWatched(opts.watched);
  return rt;
}
const scan = async (rt: RealtimeSync) => { const r = rt as any; r.pending = { vouchers: true }; await r.tickNow("nudge"); };

(async () => {
  const w: World = { list: 0, detail: 0, tallyIds: [100], writeError: false, written: 0 };
  let counter: number | null = 500;
  const rt = make(w, { watched: true });
  rt.setCounterSource(() => counter);
  const c = () => (rt as any).cursor.transactionId;

  // 1. first scan: the counter mark is not known yet, so the change list is read first
  w.tallyIds.push(101); counter = 501;
  await scan(rt);
  eq("first scan reads the list, then the detail", [w.list, w.detail], [1, 1]);
  eq("first scan moves the cursor to 101", c(), 101);

  // 2. two edits: counter rose by 2, so ONE read
  w.tallyIds.push(102, 103); counter = 503;
  await scan(rt);
  eq("a known small rise skips the list read", [w.list, w.detail], [1, 2]);
  eq("cursor moves to the highest AlterID read", c(), 103);
  eq("both vouchers were written", w.written, 3);
  eq("status counts one-read and two-read scans", rt.getStatus().scanReads, { one: 1, two: 1 });

  // 3. a nudge before the counter moved (a push, a person's Sync): never skipped, the list is read
  await scan(rt);
  eq("no counter rise: the list is read, as before", [w.list, w.detail], [2, 2]);

  // 4. a delete moves the counter by 2 and leaves nothing above the cursor: one read, cursor stays
  counter = 505;
  await scan(rt);
  eq("a delete: one detail read finds nothing", [w.list, w.detail], [2, 3]);
  eq("cursor stays after a delete", c(), 103);

  // 5. a write whose lines failed: throws inside the tick, cursor and counter mark stay, so the same range is read again
  w.tallyIds.push(104); counter = 506; w.writeError = true;
  await scan(rt);
  eq("a failed write keeps the cursor", c(), 103);
  w.writeError = false;
  await scan(rt);
  eq("the retry reads once and lands", [w.list, w.detail, c()], [2, 5, 104]);

  // 6. a counter that went back (a restore) is never trusted
  counter = 400; w.tallyIds.push(105);
  await scan(rt);
  eq("a counter that went back reads the list", [w.list, c()], [3, 105]);

  // 7. a rise above the ceiling goes the old way (the list says how many, the scheduled sync takes it)
  const w2: World = { list: 0, detail: 0, tallyIds: [100], writeError: false, written: 0 };
  let k = 10;
  const rt2 = make(w2, { watched: true, maxChanged: 3 });
  rt2.setCounterSource(() => k);
  await scan(rt2);                     // sets the mark
  w2.tallyIds.push(101, 102, 103, 104, 105); k = 15;
  await scan(rt2);
  eq("above the ceiling: the list is read and no detail fetched", [w2.list, w2.detail], [2, 0]);

  // 8. timed mode (no watcher) is exactly as before
  const w3: World = { list: 0, detail: 0, tallyIds: [100, 101], writeError: false, written: 0 };
  const rt3 = make(w3, { watched: false });
  rt3.setCounterSource(() => 999);
  (rt3 as any).nextVoucherTick = 0;
  await (rt3 as any).tickNow("timer");
  eq("timed mode always reads the list first", [w3.list, w3.detail], [1, 1]);

  // 9. no counter source at all (watcher off)
  const w4: World = { list: 0, detail: 0, tallyIds: [100, 101], writeError: false, written: 0 };
  const rt4 = make(w4, { watched: true });
  await scan(rt4); w4.tallyIds.push(102); await scan(rt4);
  eq("no counter: every scan reads the list", [w4.list, w4.detail], [2, 2]);

  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log("realtime one read: all checks passed");
})().catch((e) => { console.error(e); process.exit(1); });
