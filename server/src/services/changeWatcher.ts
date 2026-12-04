/**
 * JOB: watch Tally's voucher change counter and tell the mirrors to look, so nobody scans Tally blind (P2.1, owner 29-Nov-2026: "if you can
 * detect what's changing and sync automatically, that should remove the daily periodic syncs").
 *
 * ── Why ───────────────────────────────────────────────────────────────────
 * Tally's port is single-threaded. Before this, two loops scanned it on a timer whether or not anything had changed: the old mirror
 * (`RealtimeSync`, a full voucher scan of about 4.7 s every minute or so, backing off to every 5 minutes) and the ERP mirror
 * (`PrimaryMirrorLoop`, 256 incrementals a day at 18 s each). The company object already carries a counter, AltVchId, that moves on any
 * voucher create or edit, and a read of it takes 7 to 11 ms (29-Nov-2026 probe). So: read it every 3 s, and only when it moves, scan.
 *
 * ── OFF by default ────────────────────────────────────────────────────────
 * CHANGE_WATCHER must be set to `on` to start it (`changeWatcherOn`). Until gate G5 is proved on the dummy company (counter read timed,
 * an edit scanned within 6 s, an idle hour with no blind scan) it ships dark, and today's timed scans are exactly what runs.
 *
 * ── What it does ──────────────────────────────────────────────────────────
 *  1. Every `pollMs` (3 s) it reads the counter with `readCounters()` (tallyCounters.ts: the status check's own proven request, 30 s
 *     timeout). The first good read is the baseline and triggers nothing.
 *  2. A counter that differs from the last one is a move. Moves are batched: the watcher waits `debounceMs` (3 s) after the LAST move
 *     (each further move restarts the wait), but never longer than `capMs` (15 s) after the FIRST, then asks for ONE scan:
 *     `RealtimeSync.nudge("vouchers")` and the ERP mirror loop's `nudge()`. The scans read above their own cursors.
 *     Just before asking, it looks at the counter once more, so an edit that landed since the last poll restarts the wait.
 *  3. It stands down while anything else holds Tally (a push, a person's Sync now, either mirror mid-run, a scan in flight): no read
 *     is sent, and a trigger that falls due meanwhile waits until the flag clears. A move made meanwhile is still seen afterwards,
 *     because the comparison is with the last value seen, not with a clock.
 *  4. A failed read (no answer, a timeout, a reply with no counter, a reply about another company) never triggers anything. It backs
 *     off 3 s, 6 s, 12 s ... capped at 60 s, and the first good read after it compares with the last good value, so a move made during
 *     an outage is still seen.
 *  5. Health. The watcher tells its owner when it can be trusted (`onHealth(true)`, after the first good read) and when it cannot
 *     (`onHealth(false)`, after `fallbackMs`, 5 minutes, of reads failing without one good read between). While it is not healthy, the
 *     mirrors run their own timed scans, exactly as before; they go back to being driven by it only when reads succeed again. So a
 *     counter that Tally will not answer can never leave both mirrors waiting for a signal that does not come.
 *
 * ── Our own pushes (P2.7) ─────────────────────────────────────────────────
 * A voucher this agent pushed is written into the old mirror straight after safePush reads it back (pushMirror.ts). Its counter move would
 * then be scanned a second time for nothing. `nudge()` is how the push tells the watcher: it holds the next scan while that write is in
 * flight, and when the write worked and the whole move since the last scan is covered by pushes of ours (counted: one voucher created,
 * one step of the counter), the watcher does not ask the OLD mirror for a scan. Every doubt falls to the scan: a failed write, a move bigger
 * than our writes, a counter that went backwards, a credit older than `OWN_WRITE_TTL_MS`, a scan already asked since the push. The ERP mirror
 * loop is still kicked (nothing writes erp_mirror_rows from a push, so its scan is the first, not the second). The skipped scan is never skipped
 * for good: the row a push writes is provisional (no AlterID, Reference, EffectiveDate, e-way or e-invoice block), so after an absorbed move the
 * watcher asks for ONE real scan `ownRescanMs` (3 minutes) later; any scan asked for sooner covers it and cancels that one.
 *
 * Masters are NOT watched here: AltMstId has not been proved (see tallyCounters.ts), so `RealtimeSync` keeps its own cheap per-tick masters poll.
 *
 * ── What it cannot see ────────────────────────────────────────────────────
 * A DELETE moves the counter too (dummy run, 1-Dec-2026: by 2, where a Create or an Alter moves it by 1), so the watcher sees a deletion as a move
 * and asks for a scan. That scan finds no changed voucher (a deleted voucher has no AlterID left to find); naming and removing the deleted voucher
 * from the mirror is P2.2's list compare, which this move also wakes. The 30-minute safety tick in `RealtimeSync` and the nightly sync stay as the floor.
 *
 * ── Slow Tally is not a broken Tally (dummy run, 1-Dec-2026) ─────────────
 * Voucher reads there take 7 to 24 s and the change check 7 to 18 s, 2 to 4 times slower than assumed. So: the counter read waits up to 30 s;
 * every request of the watcher gives way to a push (it waits, it does not fail: tallyBusy.ts `runAsBackground`); and a read that TIMES OUT is
 * "slow", not "broken": a run of nothing but timeouts falls back only after 8 minutes, not 5 (a Tally that is busy but answering
 * must not flip the mirrors to blind scans), but it shows `slow` on the status from the first timeout and warns in the log after 2 minutes, because a Tally
 * frozen behind a dialog also gives nothing but timeouts and must be visible in minutes; a run with real errors (no counter in the reply, another company, a refusal) falls back after 5.
 *
 * Reads only. Never sends a write, never sends a type or method that statusRoutine has not already proved against Tally.
 */
import { sameCompany, type TallyCounters } from "./tallyCounters.js";
import { runAsBackground } from "./tallyBusy.js";

/** Which side of the books to scan. The watcher only ever asks for vouchers; a person's Sync now asks for both. */
export type Side = "vouchers" | "masters" | "both";

/** P2.7: the longest a scan is held back while a push of ours is being written to the mirror (above the write's own 8 s cap). */
export const OWN_WRITE_HOLD_MS = 12_000;
/** P2.7: how long a finished write of ours may wait for its counter move to be seen. A credit older than this is dropped, never used. */
export const OWN_WRITE_TTL_MS = 20_000;

/** True only when CHANGE_WATCHER=on. Read when the agent starts, never at import. Default off until gate G5 is proved on the dummy. */
/** Owner, 4-Dec-2026 (1.5.35): on by default, so the office PC needs no settings edit; only an explicit `off` turns it off. */
export function changeWatcherOn(env: Record<string, string | undefined> = process.env): boolean {
  return (env.CHANGE_WATCHER ?? "").trim().toLowerCase() !== "off";
}

export interface WatcherOptions {
  /** How often the counter is read. */
  pollMs: number;
  /** Quiet time after the last move before a scan is asked for. */
  debounceMs: number;
  /** The longest a scan is held back after the first move of a burst. */
  capMs: number;
  /** The longest wait between reads after repeated failures. */
  backoffMaxMs: number;
  /** How soon a trigger that fell due while Tally was busy is tried again. */
  busyRetryMs: number;
  /** How long reads may keep failing before the mirrors are handed back to their own timers. */
  fallbackMs: number;
  /** P2.7: after a move that was only our own written push, the one real scan asked for this much later (the pushed row is provisional). */
  ownRescanMs: number;
  /** The same, when every failure in the run was a timeout (Tally slow, or frozen behind a dialog: from outside the two look alike). Default: 8 minutes. */
  slowFallbackMs?: number;
}

export function watcherOptions(env: Record<string, string | undefined> = process.env): WatcherOptions {
  const n = (v: string | undefined, d: number, min: number) => { const x = Number(v); return Number.isFinite(x) && x >= min ? x : d; };
  return {
    pollMs: n(env.CHANGE_WATCHER_POLL_MS, 3_000, 250),
    debounceMs: n(env.CHANGE_WATCHER_DEBOUNCE_MS, 3_000, 0),
    capMs: n(env.CHANGE_WATCHER_CAP_MS, 15_000, 0),
    backoffMaxMs: 60_000,
    busyRetryMs: 1_000,
    fallbackMs: n(env.CHANGE_WATCHER_FALLBACK_MS, 5 * 60_000, 1_000),
    ownRescanMs: n(env.CHANGE_WATCHER_OWN_RESCAN_MS, 3 * 60_000, 0),
    slowFallbackMs: n(env.CHANGE_WATCHER_SLOW_FALLBACK_MS, 8 * 60_000, 1_000),
  };
}

/** A run of nothing but timeouts this long gets one warning in the log (the status shows `slow` from the first). */
const SLOW_WARN_MS = 2 * 60_000;

/** True when a read failed by running out of time (tally.ts: "Tally timeout: ..." or "Tally hard timeout: ..."): Tally slow or busy, not wrong. */
export function isTimeout(e: unknown): boolean {
  return /Tally (hard )?timeout/i.test(String((e as Error)?.message ?? e));
}

/** The wait before the next read after `fails` failures in a row: the poll gap, doubling each time, never past `maxMs` (3, 6, 12, 24, 48, 60 s). Pure. */
export function watcherBackoffMs(fails: number, pollMs: number, maxMs: number): number {
  if (fails <= 0) return pollMs;
  return Math.min(maxMs, pollMs * 2 ** Math.min(fails - 1, 20));
}

export interface WatcherDeps {
  /** One counter read. Throws when Tally gives no answer. */
  read: () => Promise<TallyCounters>;
  /** The company the reads are for. A reply that names another company is a failed read, never a move (a company switch in Tally). */
  expectName?: () => string | null;
  /** Ask the old mirror to scan once (RealtimeSync.nudge). */
  nudge: (side: Side) => void;
  /** Ask the ERP mirror loop for one pass (PrimaryMirrorLoop.nudge). Absent: nothing to ask. */
  kickMirror?: () => void;
  /** True while anything else holds Tally: a push, a person's sync, a mirror run, a scan in flight. */
  busy: () => boolean;
  /** False while nothing is listening (no mirror loop running): no read is sent. Default: always true. */
  active?: () => boolean;
  /** True: reads work, so the mirrors may stand down their timed scans. False: they may not (start-up, or reads failed for `fallbackMs`). */
  onHealth?: (healthy: boolean) => void;
  log?: (l: string) => void;
  /** For tests with a fake clock. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

export interface WatcherStatus {
  running: boolean;
  /** True while reads work and the mirrors are told to wait for this watcher. False at start-up and after a fall back. */
  healthy: boolean;
  /** When it last fell back to the timed scans (ISO), or null. */
  fellBackAt: string | null;
  /** How many times it has fallen back since the agent started. */
  fallbacks: number;
  polls: number;
  lastReadAt: string | null;
  lastError: string | null;
  /** Failed reads in a row. */
  fails: number;
  /** True while the current run of failed reads is nothing but timeouts: Tally is slow or frozen (a dialog). Shown on the status so it is visible within minutes, long before the fall back. */
  slow: boolean;
  /** When a read last timed out (ISO), or null. */
  lastSlowAt: string | null;
  /** Timed-out reads (Tally slow) since the agent started. A timeout is a failed read for the back-off, but not for the fall back (see the header). */
  slowReads: number;
  counters: TallyCounters | null;
  skipped: { busy: number; idle: number };
  /** Scans asked for. */
  triggers: number;
  /** P2.7: moves that were only our own pushes, already written to the old mirror: no scan of the old mirror was asked for. */
  absorbed: number;
  /** A scan waiting for the quiet time, or null. */
  pending: { fireInMs: number } | null;
}

export class ChangeWatcher {
  readonly status: WatcherStatus = {
    running: false, healthy: false, fellBackAt: null, fallbacks: 0, polls: 0, lastReadAt: null, lastError: null, fails: 0, slow: false, lastSlowAt: null, slowReads: 0, counters: null,
    skipped: { busy: 0, idle: 0 }, triggers: 0, absorbed: 0, pending: null,
  };
  private pollTimer: unknown = null;
  private fireTimer: unknown = null;
  private last: number | null = null;
  private moved = false;
  private firstMoveAt = 0;
  private lastMoveAt = 0;
  private fireAt = 0;
  private reading = false;
  private failingSince: number | null = null;
  /** P2.7: pushes of ours, noted by nudge(). `writing` holds the next scan; `written` may cover a move of the counter. */
  private own: { at: number; state: "writing" | "written" }[] = [];
  /** P2.7: the sum of the steps up the counter has made since the last scan was asked for, and whether any move was not a plain step up. */
  private movedBy = 0;
  private oddMove = false;
  private lastTriggerAt = -Infinity;
  private rescanTimer: unknown = null;
  /** True while every failure in the current run was a timeout. */
  private onlySlow = true;
  private slowWarned = false;

  constructor(private deps: WatcherDeps, private o: WatcherOptions = watcherOptions()) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }
  private log(l: string): void { (this.deps.log ?? ((x: string) => console.log(`[watcher] ${x}`)))(l); }
  private set(fn: () => void, ms: number): unknown {
    if (this.deps.setTimer) return this.deps.setTimer(fn, ms);
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  }
  private clear(h: unknown): void {
    if (h === null) return;
    if (this.deps.clearTimer) this.deps.clearTimer(h); else clearTimeout(h as ReturnType<typeof setTimeout>);
  }

  start(): void {
    if (this.status.running) return;
    this.status.running = true;
    this.pollTimer = this.set(() => void this.loop(), 0);
  }

  /** Stops reading, drops a scan that was waiting, and hands the mirrors back to their own timers. */
  stop(): void {
    this.status.running = false;
    this.clear(this.pollTimer); this.pollTimer = null;
    this.clear(this.fireTimer); this.fireTimer = null;
    this.status.pending = null;
    this.moved = false;
    this.movedBy = 0; this.oddMove = false; this.own = [];
    this.clear(this.rescanTimer); this.rescanTimer = null;
    this.setHealthy(false);
  }

  /**
   * P2.7: a push of ours has been read back and is being written into the old mirror. Call it BEFORE the write; the returned function says
   * how the write went (true: it landed). Until it is called, and for at most `OWN_WRITE_HOLD_MS`, no scan is asked for, so a scan cannot
   * be skipped on the strength of a write that is still on its way and then lost. Written (true): the counter's move for this push is
   * ours, and if it is the only move since the last scan the old mirror is not scanned for it. Failed (false): nothing is credited, the
   * scan goes ahead as it always did. `at` is when the push finished; a scan asked for since then already covered the voucher, so the
   * push is not counted. A stopped watcher takes no notes. Never throws.
   */
  nudge(at: number = this.now()): (ok: boolean) => void {
    if (!this.status.running || at <= this.lastTriggerAt) return () => {};
    const note: { at: number; state: "writing" | "written" } = { at, state: "writing" };
    this.own.push(note);
    return (ok: boolean) => {
      if (!this.own.includes(note)) return;                    // already dropped (a scan, a stop, or too old)
      if (!ok) { this.own = this.own.filter((o) => o !== note); return; }
      note.state = "written";
    };
  }

  /** Notes that can still count: not older than the hold (writing) or the TTL (written). Drops the rest. */
  private liveOwn(): { at: number; state: "writing" | "written" }[] {
    const t = this.now();
    this.own = this.own.filter((o) => t - o.at < (o.state === "writing" ? OWN_WRITE_HOLD_MS : OWN_WRITE_TTL_MS));
    return this.own;
  }

  private setHealthy(h: boolean): void {
    if (this.status.healthy === h) return;
    this.status.healthy = h;
    try { this.deps.onHealth?.(h); } catch (e) { this.log(`health callback failed: ${(e as Error).message}`); }
  }

  private async loop(): Promise<void> {
    if (!this.status.running) return;
    await this.pollOnce();
    if (!this.status.running) return;
    this.pollTimer = this.set(() => void this.loop(), watcherBackoffMs(this.status.fails, this.o.pollMs, this.o.backoffMaxMs));
  }

  /** One look at the counter. Never throws. Exposed for tests. */
  async pollOnce(): Promise<"busy" | "idle" | "error" | "ok"> {
    if (this.reading) return "busy";
    if (this.deps.active && !this.deps.active()) { this.status.skipped.idle++; return "idle"; }
    if (this.deps.busy()) { this.status.skipped.busy++; return "busy"; }
    this.reading = true;
    this.status.polls++;
    let cur: TallyCounters;
    try {
      cur = await runAsBackground(() => this.deps.read());   // gives way to a push: waits, never fails because of one
      if (cur.vouchers === null) throw new Error("Tally's reply carried no voucher counter");
      const want = this.deps.expectName?.() ?? null;
      if (want && cur.name && !sameCompany(cur.name, want)) throw new Error(`Tally answered for another company ("${cur.name}", not "${want}"); not read as a change`);
    } catch (e) {
      this.noteFailure((e as Error).message, isTimeout(e));
      return "error";
    } finally { this.reading = false; }
    if (this.status.fails > 0) this.log(`counter read is back after ${this.status.fails} failure(s)`);
    this.status.fails = 0;
    this.status.slow = false;
    this.slowWarned = false;
    this.status.lastError = null;
    this.failingSince = null;
    this.status.lastReadAt = new Date(this.now()).toISOString();
    this.status.counters = cur;
    this.setHealthy(true);
    const v = cur.vouchers as number;
    if (this.last === null) {
      this.last = v;
      this.log(`baseline: vouchers ${v}`);
      return "ok";
    }
    if (v !== this.last) {
      const t = this.now();
      if (v > this.last) this.movedBy += v - this.last; else this.oddMove = true;   // P2.7: a counter that went back is never read as ours
      if (!this.moved) this.firstMoveAt = t;
      this.lastMoveAt = t;
      this.moved = true;
      this.log(`vouchers ${this.last} to ${v}`);
      this.last = v;
      this.arm();
    }
    return "ok";
  }

  private noteFailure(message: string, slow = false): void {
    this.status.fails++;
    if (slow) this.status.slowReads++;
    this.status.lastError = message.slice(0, 200);
    const t = this.now();
    if (this.failingSince === null) { this.failingSince = t; this.onlySlow = true; }
    if (!slow) this.onlySlow = false;
    if (this.status.fails === 1) this.log(`counter read failed${slow ? " (too slow, Tally may be busy)" : ""}: ${this.status.lastError}; backing off, no scan asked for`);
    this.status.slow = this.onlySlow;
    if (slow) this.status.lastSlowAt = new Date(t).toISOString();
    if (this.onlySlow && !this.slowWarned && t - this.failingSince >= SLOW_WARN_MS) {
      this.slowWarned = true;
      this.log(`Tally has not answered the counter read for ${Math.round((t - this.failingSince) / 1000)} s (only timeouts): it is slow or frozen. Check TallyPrime for a dialog; the mirrors fall back to their timed scans after ${Math.round((this.o.slowFallbackMs ?? 480_000) / 60_000)} minutes of this.`);
    }
    const limit = this.onlySlow ? (this.o.slowFallbackMs ?? 8 * 60_000) : this.o.fallbackMs;
    if (this.status.healthy && t - this.failingSince >= limit) {
      this.status.fallbacks++;
      this.status.fellBackAt = new Date(t).toISOString();
      this.log(`counter reads have failed for ${Math.round((t - this.failingSince) / 1000)} s: falling back to the timed scans until they work again`);
      this.setHealthy(false);
    }
  }

  /** (Re)start the quiet-time wait: `debounceMs` after the last move, no later than `capMs` after the first. */
  private arm(): void {
    this.clear(this.fireTimer);
    const due = Math.min(this.lastMoveAt + this.o.debounceMs, this.firstMoveAt + this.o.capMs);
    this.fireAt = due;
    this.fireTimer = this.set(() => void this.fire(), Math.max(0, due - this.now()));
    this.status.pending = { fireInMs: Math.max(0, due - this.now()) };
  }

  /**
   * The quiet time is up. One more look at the counter first: an edit that landed since the last poll restarts the wait (so a burst of edits
   * three seconds apart is still one scan, whatever the timers' jitter), unless the cap has been reached, which asks for the scan regardless.
   * Busy, or the look failing, leaves the scan waiting and tries again; nothing is asked for on a failed read.
   */
  private async fire(): Promise<void> {
    this.fireTimer = null;
    if (!this.status.running || !this.moved) return;
    const again = (ms: number) => { this.fireTimer = this.set(() => void this.fire(), ms); };
    if (this.deps.busy()) { again(this.o.busyRetryMs); return; }   // the scan, when it runs, covers everything above the cursor, this move included
    if (this.liveOwn().some((o) => o.state === "writing")) { again(this.o.busyRetryMs); return; }   // P2.7: a push of ours is being written to the mirror
    const lastBefore = this.lastMoveAt;
    const r = await this.pollOnce();
    if (!this.status.running) return;
    if (r === "error") { again(watcherBackoffMs(this.status.fails, this.o.pollMs, this.o.backoffMaxMs)); return; }
    if (r !== "ok") { again(this.o.busyRetryMs); return; }
    const capReached = this.now() >= this.firstMoveAt + this.o.capMs;
    if (this.lastMoveAt !== lastBefore && !capReached) return;     // more edits: pollOnce restarted the wait
    this.clear(this.fireTimer); this.fireTimer = null;
    if (!this.moved) return;
    this.moved = false;
    this.status.pending = null;
    this.status.triggers++;
    /* P2.7: is the whole move ours, and already written to the old mirror? Counted, not guessed: every written push is one step of the counter. */
    const written = this.liveOwn().filter((o) => o.state === "written").length;
    const ownOnly = !this.oddMove && this.movedBy > 0 && written >= this.movedBy;
    this.movedBy = 0; this.oddMove = false;
    this.lastTriggerAt = this.now();
    this.own = [];                                                // a scan asked for now covers every push finished before it
    if (ownOnly) {
      this.status.absorbed++;
      this.log("the move was our own push, already written to the mirror: no voucher scan of the old mirror asked for now");
      if (this.rescanTimer === null) {
        this.rescanTimer = this.set(() => {
          this.rescanTimer = null;
          if (!this.status.running) return;
          this.status.triggers++;
          this.lastTriggerAt = this.now();               // a scan asked for now covers every push finished before it, and counts like any other
          this.own = [];
          this.log(`the pushed row is provisional: one real voucher scan asked for, ${Math.round(this.o.ownRescanMs / 1000)} s after the push`);
          try { this.deps.nudge("vouchers"); } catch (e) { this.log(`nudge failed: ${(e as Error).message}`); }
        }, this.o.ownRescanMs);
      }
    } else {
      this.clear(this.rescanTimer); this.rescanTimer = null;      // a scan asked for now reads the pushed row's voucher too
      this.log(`quiet for ${this.o.debounceMs} ms (or ${this.o.capMs} ms of edits): one scan asked for`);
      try { this.deps.nudge("vouchers"); } catch (e) { this.log(`nudge failed: ${(e as Error).message}`); }
    }
    if (this.deps.kickMirror) { try { this.deps.kickMirror(); } catch (e) { this.log(`mirror kick failed: ${(e as Error).message}`); } }
  }
}
