/**
 * Near-real-time pull: keep Supabase level with Tally without a nightly rebuild.
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 * Every piece needed for incremental sync was already written and none of it
 * ran. `ChangeDetector` returned 0/0 forever (AltMstId/AltVchId are not valid
 * methods), so no baseline ever existed. `syncChangedVouchers` bails when the
 * watermark is 0. `mode: "incremental"` is requested by no production caller.
 * The result: the dashboard lagged the books by up to a day, and the only pull
 * that ran was a midnight full sync plus a 30-minute tick that needed the
 * Electron window open.
 *
 * This is the missing part — something that holds a cursor and drives the loop.
 *
 * ── What it costs, measured ───────────────────────────────────────────────
 *   vouchers, nothing changed ...  1 KB,  4.0 s
 *   ledgers,  nothing changed ...  1 KB,  98 ms
 *
 * The payload is free; the cost is CPU on Tally's SINGLE-THREADED port. A
 * 4-second voucher scan every 30 seconds is ~13% of that port's time, which is
 * the upper end of tolerable while a person is working in Tally. So: masters are
 * polled every tick (cheap), vouchers only every `VOUCHER_EVERY` ticks, and the
 * whole loop stands down while Tally is busy with a human-facing sync.
 *
 * ── Polling less, smartly (owner, 20-Nov-2026) ───────────────────────────
 * Measured again on the laptop's Tally: the voucher check is a flat ~4.7 s scan
 * of every voucher whether or not anything changed, and narrowing it by date does
 * not help (Tally scans them all either way). So the lever is HOW OFTEN, not how
 * big. The voucher check now backs off while nothing changes (every third empty
 * scan doubles the wait, up to `voucherMaxEveryMs`) and snaps back to the fast
 * rate the moment a voucher or a master changes, or `nudge()` is called (a push
 * just landed, a person pressed Sync). Masters stay on every tick: 0.12 s.
 *
 * ── Watched mode (P2.1, 1-Dec-2026) ──────────────────────────────────────
 * When the change watcher (changeWatcher.ts) is running it reads Tally's two change counters every 3 s and calls `nudge(side)` when one
 * moves. `setWatched(true)` then ends the blind VOUCHER scans above: a voucher scan runs only when a nudge asked for one, or when
 * `safetyMs` (30 minutes) has passed since the last one. Masters keep their own cheap per-tick poll (0.12 s; the master counter AltMstId is
 * not proved, see tallyCounters.ts). A nudge runs its scan at once instead of waiting for the next 30 s tick.
 * `setWatched(false)`, or never calling it (CHANGE_WATCHER=off), is today's timed behaviour exactly.
 * Owner, 4-Dec-2026: a scan a voucher-counter nudge asked for skips the masters check that used to come first (it only delayed the scan); the
 * masters poll stays on every interval tick.
 */
import { tallyPost } from "../tally.js";
import { convertCompanies } from "../converters/convert.js";
import { HEALTH_XML } from "../tally.js";
import { ChangeDetector } from "./changeDetector.js";
import { isTallyBusy, isPushHeld, runAsBackground } from "./tallyBusy.js";
import type { SyncOrchestrator } from "./syncOrchestrator.js";
import type { SupabaseSync } from "./supabaseSync.js";
import type { AlterIdSnapshot } from "../types.js";
import { mirrorVoucherWatermark, resolveVoucherCursor, type CursorSource } from "./syncCursor.js";
import { changeWatcherOn, type Side } from "./changeWatcher.js";

/**
 * Whether the agent starts this loop at boot (owner, 4-Dec-2026). Before 1.5.36 it started only with REALTIME_SYNC_ENABLED=true, so on the office PC
 * (1.5.35, the change watcher on by default) the watcher had nothing to drive: it reads only while a mirror is listening. Now:
 *   - REALTIME_SYNC_ENABLED=true: started, exactly as before;
 *   - REALTIME_SYNC_ENABLED set to false, off, 0 or no: never started (the explicit "no" wins);
 *   - unset or anything else: started when the change watcher is on (CHANGE_WATCHER is not off), unless this machine is a sandbox copy
 *     (MKCP_TALLY_ROLE=sandbox) or offline (MKCP_OFFLINE=true): a copy of the books must never be scanned on its own say-so (tallyRole.ts).
 * Pure: reads only the env it is given.
 */
export function realtimeSyncStart(env: Record<string, string | undefined> = process.env): { start: boolean; why: string } {
  const raw = (env.REALTIME_SYNC_ENABLED ?? "").trim().toLowerCase();
  if (raw === "true") return { start: true, why: "REALTIME_SYNC_ENABLED=true" };
  if (["false", "off", "0", "no"].includes(raw)) return { start: false, why: `REALTIME_SYNC_ENABLED=${raw}` };
  if (!changeWatcherOn(env)) return { start: false, why: "REALTIME_SYNC_ENABLED is not set and CHANGE_WATCHER is off" };
  if ((env.MKCP_TALLY_ROLE ?? "").trim().toLowerCase() === "sandbox") return { start: false, why: "this machine is a sandbox copy (MKCP_TALLY_ROLE=sandbox); set REALTIME_SYNC_ENABLED=true to scan it anyway" };
  if ((env.MKCP_OFFLINE ?? "").trim().toLowerCase() === "true") return { start: false, why: "MKCP_OFFLINE=true" };
  return { start: true, why: "the change watcher is on (REALTIME_SYNC_ENABLED is not set)" };
}

/**
 * Tuning. Read at CONSTRUCTION, not at import — module-level env constants
 * freeze on first import, which makes the loop impossible to reconfigure or to
 * test without restarting the process.
 */
/**
 * How many ticks to wait before the next voucher check. Pure, so the schedule can be tested without a Tally.
 * `idleScans` is how many checks in a row found nothing. Every third one doubles the wait, from `every` up to `maxTicks`.
 */
export function nextVoucherStep(every: number, maxTicks: number, idleScans: number): number {
  const base = Math.max(1, Math.floor(every));
  const doubled = base * 2 ** Math.floor(Math.max(0, idleScans) / 3);
  return Math.max(base, Math.min(Math.max(1, Math.floor(maxTicks)), doubled));
}

export interface RealtimeOptions {
  /** How often to look at all. Masters are checked every tick. */
  tickMs?: number;
  /** Vouchers cost ~4s per scan, so they are checked every Nth tick, not every tick. */
  voucherEvery?: number;
  /** The longest the voucher check may wait while nothing changes. */
  voucherMaxEveryMs?: number;
  /**
   * Refuse to fetch detail for more than this many changed vouchers at once.
   * A full year WITH entry blocks exceeded 300s and wedged the port — a valid
   * request, just too large. Beyond this the right answer is a scheduled sync.
   */
  maxChanged?: number;
  /** Watched mode only: the longest a side may go without a scan even when no counter moved. */
  safetyMs?: number;
  /** For tests with a fake clock. */
  now?: () => number;
}

const DEFAULTS = {
  tickMs: Number(process.env.REALTIME_TICK_MS ?? 30_000),
  voucherEvery: Number(process.env.REALTIME_VOUCHER_EVERY ?? 2),
  voucherMaxEveryMs: Number(process.env.REALTIME_VOUCHER_MAX_EVERY_MS ?? 300_000),
  maxChanged: Number(process.env.REALTIME_MAX_CHANGED ?? 400),
  safetyMs: Number(process.env.REALTIME_SAFETY_MS ?? 1_800_000),
  now: Date.now,
};

export interface RealtimeStatus {
  running: boolean;
  company: string | null;
  cursor: AlterIdSnapshot | null;
  ticks: number;
  lastTickAt: string | null;
  lastChangeAt: string | null;
  vouchersApplied: number;
  skipped: { busy: number; tooMany: number };
  /** Voucher checks made, and how many ticks the next one waits (it grows while nothing changes). */
  voucherChecks: number;
  voucherWaitTicks: number;
  lastError: string | null;
  /* Where the voucher cursor came from. "tally-now" means restarts can skip
     edits made while the agent was down — a status a human should be able to
     see rather than infer from a log line that scrolled past. */
  cursorSource: CursorSource | null;
  cursorNote: string | null;
  /** Watched mode: scans run only on a counter move, a nudge or the safety tick. */
  watched: boolean;
  /** Voucher checks made, by what asked for them: "timed" (today's blind schedule), "trigger" (a counter move or a nudge), "safety". */
  voucherChecksBy: { timed: number; trigger: number; safety: number };
  /** Voucher scans that read Tally once (the detail read only, sized by the watcher's counter) and twice (the change list first, as before). */
  scanReads: { one: number; two: number };
}

/** A scan asked for, waiting for its turn (watched mode). `masters`: a nudge that may mean masters moved too ("masters" or "both"). */
interface Pending { vouchers: boolean; masters?: boolean }
/** What started a tick: the interval timer, a nudge, or the retry of a nudge that could not start (Tally busy, a scan in flight). */
type TickSource = "timer" | "nudge" | "kick";
/** How soon a nudged scan that could not start (Tally busy, a scan in flight) is tried again. */
const KICK_RETRY_MS = 1_500;
/** A watched scan that failed is tried again after 5 s, doubling to 30 s while it keeps failing (owner, 4-Dec-2026: a failure used to wait for the 30 s tick every time). */
export function failedScanRetryMs(failures: number): number { return Math.min(30_000, 5_000 * 2 ** Math.max(0, failures - 1)); }
/** Starting the watch when Tally had no company open, or the first read failed: try again after 15 s, doubling to 5 minutes (it used to give up for good). */
export function beginRetryMs(attempts: number): number { return Math.min(300_000, 15_000 * 2 ** Math.max(0, attempts - 1)); }

export class RealtimeSync {
  private timer: NodeJS.Timeout | null = null;
  private detector = new ChangeDetector();
  private cursor: AlterIdSnapshot | null = null;
  private company: string | null = null;
  private ticks = 0;
  private inFlight = false;
  private starting = false;
  /** After a failed masters refresh, do not look again until this tick, so a broken upload is not retried every few seconds. */
  private mastersRetryTick = 0;
  /** The master mark of a read that was not saved. The cursor stays behind it; a move past IT refreshes at once, the same one after `safetyMs`. */
  private unsavedMasterMark: number | null = null;
  private status: RealtimeStatus = {
    running: false, company: null, cursor: null, ticks: 0,
    lastTickAt: null, lastChangeAt: null, vouchersApplied: 0,
    skipped: { busy: 0, tooMany: 0 }, voucherChecks: 0, voucherWaitTicks: 0, lastError: null,
    cursorSource: null, cursorNote: null,
    watched: false, voucherChecksBy: { timed: 0, trigger: 0, safety: 0 },
    scanReads: { one: 0, two: 0 },
  };
  /* One read per change (owner, 5-Dec-2026). Every voucher create, edit or delete moves the watcher's counter (AltVchId) by at least 1, so the
     counter's rise since the last scan that landed is an upper bound on how many vouchers can sit above the cursor. When that bound is known and
     under the ceiling, a watched scan skips the change-list read and goes straight to the detail read, which costs the same filtered pass over
     Tally's vouchers. Unknown (no watcher, first scan, a counter that went back, the cursor was reset): the change list first, as before. */
  private counterSource: (() => number | null) | null = null;
  private counterAtCursor: number | null = null;
  /* Watched mode (P2.1). `pending` is what nudges asked for; `retryNext` is what a failed scan wants again at the next tick (not at once, so a scan
     that keeps failing is never tried in a tight loop). */
  private watched = false;
  private pending: Pending = { vouchers: false };
  private retryNext: Pending = { vouchers: false };
  private lastVoucherScanAt = 0;
  private kickTimer: NodeJS.Timeout | null = null;
  /** Watched scans failed in a row (reset by one that lands): sets the retry delay. */
  private failedScans = 0;
  /** Failed starts in a row, and the timer of the next try; cleared by stop(). */
  private beginAttempts = 0;
  private beginTimer: NodeJS.Timeout | null = null;
  /** P2.2: told after a voucher scan that a counter move or a nudge asked for has finished without error (watched mode only), so the deletion check can follow it. */
  private onTriggeredScan: (() => void) | null = null;
  /** The tick on which the next voucher check is due, and how many checks in a row found nothing. */
  private nextVoucherTick = 0;
  private idleVoucherChecks = 0;

  private cursorSource: CursorSource | null = null;

  private readonly opts: Required<RealtimeOptions>;
  private now(): number { return this.opts.now(); }

  constructor(
    private tallyUrl: string,
    private orchestrator: SyncOrchestrator,
    private supabase: SupabaseSync | null,
    opts: RealtimeOptions = {},
  ) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  getStatus(): RealtimeStatus {
    return { ...this.status, cursor: this.cursor, ticks: this.ticks, running: this.timer !== null, watched: this.watched };
  }

  /** True while a scan is in flight. The change watcher stands down then, so its read never queues behind a 5 s scan. */
  isBusy(): boolean { return this.inFlight; }

  /** The change watcher is (true) or is no longer (false) telling this loop when to look. Off: today's timed scans, untouched. */
  setWatched(on: boolean): void {
    this.watched = on;
    if (!on) { this.pending = { vouchers: false }; this.retryNext = { vouchers: false }; this.clearKick(); }
  }

  /** P2.2: the deletion check asks to be told when a triggered voucher scan has finished. Null removes it. Never called in timed mode. */
  setScanListener(fn: (() => void) | null): void { this.onTriggeredScan = fn; }

  /** The change watcher's last voucher counter, so a watched scan can read Tally once. Null removes it (every scan reads the change list first). */
  setCounterSource(fn: (() => number | null) | null): void { this.counterSource = fn; this.counterAtCursor = null; }

  /** How many vouchers can at most sit above the cursor, or null when that is not known. */
  private changeBound(counterNow: number | null): number | null {
    if (counterNow === null || this.counterAtCursor === null) return null;
    const d = counterNow - this.counterAtCursor;
    return d >= 0 ? d : null;   // a counter that went back (a restore, a reload) is never trusted
  }

  private clearKick(): void { if (this.kickTimer) clearTimeout(this.kickTimer); this.kickTimer = null; }
  private scheduleKick(ms: number): void {
    this.clearKick();
    this.kickTimer = setTimeout(() => { this.kickTimer = null; void this.tick("kick"); }, ms);
    this.kickTimer.unref?.();
  }

  async start(): Promise<void> {
    // The timer is only set after two awaits, so a second start() in that window used to pass this guard and make a second timer that stop() could not clear.
    if (this.timer || this.starting) return;
    this.starting = true;
    try {
      await runAsBackground(() => this.begin());
    } finally {
      this.starting = false;
    }
  }

  private async begin(): Promise<void> {
    try {
      this.company = convertCompanies(await tallyPost(this.tallyUrl, HEALTH_XML, 10_000))[0]?.name ?? null;
      if (!this.company) { console.warn("[realtime] no company loaded — not starting yet"); this.retryBegin(); return; }

      const tallyNow = await this.detector.fetchCurrentAlterIds(this.tallyUrl, this.company);

      /* ── Resume from the MIRROR, not from Tally's current mark ─────────────
         Seeding from `tallyNow` silently declares "everything up to now has
         been seen", so anything edited while this agent was down — overnight,
         over a weekend, during an update — sits above the old cursor and below
         the new one and is never re-read. No error, no log, a permanently wrong
         mirror for those vouchers.

         That was unavoidable while the cursor lived only in memory. Migration
         029 put alter_id on tally_vouchers, so the mirror can now answer "what
         is the highest AlterID I actually hold", which is what resuming means.
         See services/syncCursor.ts. */
      const fromMirror = await mirrorVoucherWatermark(this.supabase?.getClient() ?? null, this.company);
      const origin = resolveVoucherCursor(fromMirror, tallyNow.transactionId);

      this.cursor = { ...tallyNow, transactionId: origin.value };
      this.counterAtCursor = null;   // the cursor may sit behind Tally (from the mirror): the first scan reads the change list to size the gap
      this.cursorSource = origin.source;
      this.detector.updateSnapshot(this.cursor);
      this.status.company = this.company;
      this.status.cursorSource = origin.source;
      this.status.cursorNote = origin.note;

      console.log(`[realtime] watching "${this.company}" from masters=${this.cursor.masterId} vouchers=${this.cursor.transactionId}, tick ${this.opts.tickMs}ms (vouchers every ${this.opts.voucherEvery})`);
      console.log(`[realtime] voucher cursor (${origin.source}): ${origin.note}`);
      if (origin.source !== "mirror") {
        console.warn(`[realtime] NOT resuming durably — restarts can skip edits until alter_id is populated.`);
      }
    } catch (e) {
      console.warn(`[realtime] could not establish a baseline: ${(e as Error).message}`);
      this.retryBegin();
      return;
    }
    this.beginAttempts = 0;
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs);
    this.status.running = true;
  }

  /**
   * Something is likely to have changed (a push landed, a person pressed Sync, a counter moved).
   * Timed mode: check vouchers on the next tick and go back to the fast rate (`side` is ignored: masters are checked every tick anyway).
   * Watched mode: one voucher scan now, above its cursor (a "masters" nudge only brings the next tick, which polls masters, forward).
   */
  nudge(side: Side = "both"): void {
    if (this.watched) {
      if (!this.timer) return;                      // not running: there is no cursor to scan above
      if (side !== "masters") this.pending.vouchers = true;
      if (side !== "vouchers") this.pending.masters = true;
      void this.tick("nudge");
      return;
    }
    this.idleVoucherChecks = 0;
    this.nextVoucherTick = this.ticks + 1;
  }

  /** Start again later, by itself: nothing else would ever call start() after a boot with Tally closed (audit, 4-Dec-2026). */
  private retryBegin(): void {
    if (this.beginTimer) return;
    const ms = beginRetryMs(++this.beginAttempts);
    console.warn(`[realtime] will try to start the watch again in ${Math.round(ms / 1000)} s`);
    this.beginTimer = setTimeout(() => { this.beginTimer = null; void this.start(); }, ms);
    this.beginTimer.unref?.();
  }

  stop(): void {
    if (this.beginTimer) clearTimeout(this.beginTimer);
    this.beginTimer = null;
    this.beginAttempts = 0;
    this.clearKick();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.status.running = false;
  }

  /**
   * A watched voucher scan in ONE Tally read (owner, 5-Dec-2026): the detail read above the cursor, sized beforehand by the counter's rise
   * (`bound`, at most `maxChanged`). The new cursor is the highest AlterID among the vouchers read; with none (a delete, or a move that was
   * only a master) the cursor stays. Same write, same "lines did not land" rule and same retry as the two-read scan. Throws on a failed read
   * or write, so the caller's catch keeps the cursor and retries.
   */
  private async scanOnce(byTrigger: boolean, bound: number, counterNow: number): Promise<void> {
    const company = this.company as string;
    const cursor = this.cursor as AlterIdSnapshot;
    this.status.voucherChecks++;
    this.status.scanReads.one++;
    this.lastVoucherScanAt = this.now();
    this.status.voucherChecksBy[byTrigger ? "trigger" : "safety"]++;
    const converted = await this.orchestrator.syncChangedVouchers(company, cursor.transactionId);
    const read = converted.tallymessage;
    if (read.length > 0) {
      const ids = read.map((m: any) => Number(m?.alterid ?? 0)).filter((x: number) => Number.isFinite(x) && x > 0);
      console.log(`[realtime] ${read.length} voucher(s) changed (one read, counter rose by ${bound})`);
      let writeErrors: string[] = [];
      if (this.supabase) writeErrors = (await this.supabase.syncVouchers(read, company))?.errors ?? [];
      this.status.vouchersApplied += read.length;
      this.status.lastChangeAt = new Date().toISOString();
      if (writeErrors.length > 0) throw new Error(`voucher write incomplete: ${writeErrors.join("; ").slice(0, 200)}`);
      /* A voucher with no readable AlterID cannot move the cursor; the counter mark is then left too, so the next scan reads the change list. */
      if (ids.length !== read.length) { this.counterAtCursor = null; if (ids.length) this.cursor = { ...cursor, transactionId: Math.max(cursor.transactionId, ...ids) }; this.detector.updateSnapshot(this.cursor as AlterIdSnapshot); return; }
      this.cursor = { ...cursor, transactionId: Math.max(cursor.transactionId, ...ids) };
      this.detector.updateSnapshot(this.cursor);
    }
    this.counterAtCursor = counterNow;
  }

  /** One look at Tally. Background work: each of its requests waits while a push holds Tally (tallyBusy.ts), and a push waits for the one on the wire. */
  private tick(source: TickSource = "timer"): Promise<void> { return runAsBackground(() => this.tickNow(source)); }

  private async tickNow(source: TickSource = "timer"): Promise<void> {
    // Never let two ticks overlap: the port is single-threaded, and a queued
    // second scan would simply make the first one slower.
    if (this.inFlight || !this.company || !this.cursor) return;

    // Stand down while a human-facing sync is running. Competing for the port
    // makes that sync slower, and it will move the cursor past our changes anyway.
    if (isTallyBusy() || isPushHeld()) {
      this.status.skipped.busy++;
      if (this.watched && this.pending.vouchers) this.scheduleKick(KICK_RETRY_MS);   // the scan waits for the flag, not for the 30 s tick
      return;
    }

    this.inFlight = true;
    this.ticks++;
    this.status.lastTickAt = new Date().toISOString();
    /* Watched mode decides here what is due: what a nudge asked for, what a failed scan wants again, and a safety scan when 30 minutes have
       passed. Timed mode leaves all of this false and runs the schedule below, as it always did. */
    let asked: Pending = { vouchers: false };
    let safetyVouchers = false;
    let triggeredScanDone = false;
    let askedMasters = false;
    if (this.watched) {
      asked = { vouchers: this.pending.vouchers || this.retryNext.vouchers };
      askedMasters = !!this.pending.masters;
      this.pending = { vouchers: false };
      this.retryNext = { vouchers: false };
      safetyVouchers = !asked.vouchers && this.now() - this.lastVoucherScanAt >= this.opts.safetyMs;
    }
    try {
      const maxTicks = Math.ceil(this.opts.voucherMaxEveryMs / Math.max(1, this.opts.tickMs));

      /* Owner, 4-Dec-2026: a voucher scan the voucher counter asked for (a watcher nudge, or the retry of one) goes straight to the vouchers. The
         masters check before it (about 0.12 s, plus a refresh when a master moved) only delayed the scan a person is waiting for; masters keep their
         own per-tick poll on the interval timer, and a nudge that names masters ("masters" or "both") still checks them. Timed mode is untouched. */
      const skipMasters = this.watched && source !== "timer" && asked.vouchers && !askedMasters;
      const unsaved = this.unsavedMasterMark;
      const mastersMoved = !skipMasters && (unsaved !== null || this.ticks >= this.mastersRetryTick)
        && await this.detector.mastersChangedSince(this.tallyUrl, this.company, unsaved === null ? this.cursor : { ...this.cursor, masterId: unsaved });
      const retryUnsaved = !skipMasters && !mastersMoved && unsaved !== null && this.ticks >= this.mastersRetryTick;
      if (mastersMoved || retryUnsaved) {
        console.log(retryUnsaved ? "[realtime] trying the unsaved masters again" : "[realtime] masters changed — refreshing");
        // Read the new mark BEFORE the refresh: a ledger edited during a multi-second refresh then stays above the cursor and is seen next time.
        const fresh = await this.detector.fetchCurrentAlterIds(this.tallyUrl, this.company);
        const result = await this.orchestrator.syncMastersOnly(this.company);
        if (result && result.success === false) {
          /* The refresh did not land. Keep the old mark so it is tried again: a minute from now when the read came back empty, and only after
             the 30-minute safety interval when Tally answered but the database did not take it (a full masters read each time). */
          this.unsavedMasterMark = result.saveFailed ? fresh.masterId : null;
          this.mastersRetryTick = this.ticks + Math.ceil((result.saveFailed ? this.opts.safetyMs : 60_000) / Math.max(1, this.opts.tickMs));
          this.status.lastError = `masters refresh failed: ${(result.errors ?? ["no data"]).join("; ")}`.slice(0, 300);
          console.warn(`[realtime] ${this.status.lastError} — will retry`);
        } else {
          this.unsavedMasterMark = null;
          this.cursor = { ...this.cursor, masterId: fresh.masterId };
        }
        this.status.lastChangeAt = new Date().toISOString();
        /* A new party or item usually comes with vouchers: look at them now and stay on the fast rate (timed mode; in watched mode the voucher
           counter says so itself). A retry is not news, so it asks for no voucher scan. */
        if (!retryUnsaved) {
          this.idleVoucherChecks = 0;
          this.nextVoucherTick = this.ticks;
        }
      }

      const voucherDue = this.watched ? asked.vouchers || safetyVouchers : this.ticks >= this.nextVoucherTick;
      if (voucherDue) {
        /* Read the counter BEFORE the scan: a voucher saved during the scan then counts again next time (re-read, harmless upsert), never lost. */
        const counterNow = this.watched && this.counterSource ? this.counterSource() : null;
        const bound = this.watched ? this.changeBound(counterNow) : null;
        if (bound !== null && bound > 0 && bound <= this.opts.maxChanged) {   // 0: a nudge before the counter moved (a push, a person's Sync): read the list, never skip
          await this.scanOnce(asked.vouchers, bound, counterNow as number);
          triggeredScanDone = asked.vouchers;
          this.status.lastError = null;
          this.failedScans = 0;
          return;
        }
        const changed = await this.detector.whatChanged(this.tallyUrl, this.company, this.cursor);
        this.status.scanReads.two++;
        const n = changed.vouchers.count;
        this.status.voucherChecks++;
        if (this.watched) {
          this.lastVoucherScanAt = this.now();
          this.status.voucherChecksBy[asked.vouchers ? "trigger" : "safety"]++;
        } else {
          this.status.voucherChecksBy.timed++;
          this.idleVoucherChecks = n > 0 ? 0 : this.idleVoucherChecks + 1;
          this.nextVoucherTick = this.ticks + nextVoucherStep(this.opts.voucherEvery, maxTicks, this.idleVoucherChecks);
          this.status.voucherWaitTicks = this.nextVoucherTick - this.ticks;
        }
        if (n > 0) {
          if (n > this.opts.maxChanged) {
            // Too much to be an edit — this is a restore, an import, or a first
            // run against a stale cursor. A scheduled sync is the right tool.
            console.warn(`[realtime] ${n} vouchers changed, above the ${this.opts.maxChanged} ceiling — leaving it to the scheduled sync`);
            this.status.skipped.tooMany++;
            this.cursor = { ...this.cursor, transactionId: changed.vouchers.maxAlterId };
          } else {
            console.log(`[realtime] ${n} voucher(s) changed: ${changed.vouchers.voucherNumbers.slice(0, 6).join(", ")}${n > 6 ? ` +${n - 6}` : ""}`);
            const converted = await this.orchestrator.syncChangedVouchers(this.company, this.cursor.transactionId);
            const applied = converted.tallymessage.length;
            let writeErrors: string[] = [];
            if (applied && this.supabase) {
              // No prune range: these are individual edits scattered across the
              // year, not a window being rebuilt. Pruning by date here would
              // delete vouchers that simply did not change.
              writeErrors = (await this.supabase.syncVouchers(converted.tallymessage, this.company))?.errors ?? [];
            }
            this.status.vouchersApplied += applied;
            this.status.lastChangeAt = new Date().toISOString();
            /* A voucher whose lines did not land was un-stamped by syncVouchers. Moving the cursor past it would leave it to the 15-minute sync, so the
               cursor stays and the scan is tried again soon (audit, 4-Dec-2026). Re-reading the same vouchers is safe: the write is an upsert. */
            if (writeErrors.length > 0) throw new Error(`voucher write incomplete: ${writeErrors.join("; ").slice(0, 200)}`);
            this.cursor = { ...this.cursor, transactionId: changed.vouchers.maxAlterId };
          }
          this.detector.updateSnapshot(this.cursor);
        }
        /* The cursor now covers everything the counter showed when this scan began (above the ceiling it was moved on and left to the scheduled sync). */
        this.counterAtCursor = counterNow;
      }
      this.status.lastError = null;
      this.failedScans = 0;
      triggeredScanDone = asked.vouchers;
    } catch (e) {
      this.status.lastError = (e as Error).message;
      console.warn(`[realtime] tick failed: ${this.status.lastError}`);
      // Watched mode: what was asked for and did not finish is wanted again: after 5 s, doubling to 30 s while it keeps failing (never a tight loop).
      if (this.watched) {
        this.retryNext.vouchers ||= asked.vouchers;
        if (asked.vouchers) this.scheduleKick(failedScanRetryMs(++this.failedScans));
      }
    } finally {
      this.inFlight = false;
      // A nudge that arrived while this scan ran is waiting: run it soon, not at the next 30 s tick.
      if (this.watched && this.pending.vouchers) this.scheduleKick(KICK_RETRY_MS);
      // P2.2: the deletion check follows a triggered scan (a deletion moves the counter by 2, so the watcher scans for it and this is the earliest it can be named).
      if (triggeredScanDone && this.watched && this.onTriggeredScan) {
        const fn = this.onTriggeredScan;
        queueMicrotask(() => { try { fn(); } catch (e) { console.warn(`[realtime] scan listener failed: ${(e as Error).message}`); } });
      }
    }
  }
}
