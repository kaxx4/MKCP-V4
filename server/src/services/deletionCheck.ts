/**
 * JOB: find vouchers that were deleted in Tally and take them out of the mirror, naming each one (P2.2, owner 29-Nov-2026).
 *
 * ── Why ───────────────────────────────────────────────────────────────────
 * A deletion moves Tally's voucher counter (AltVchId) by 2, a create or an edit by 1 (dummy run, 1-Dec-2026), so the change watcher (P2.1)
 * does see one and its scan is followed by this check. But the counter only says "something moved", and Tally cannot name a voucher that is
 * gone. The only way to find a deletion is to compare lists: every voucher key Tally holds now against every voucher key the mirror holds. A key the mirror has and Tally does not is a deleted voucher. The name ("Payment 1853/26-27
 * deleted in Tally") comes from the mirror's own row, read before it is removed.
 *
 * ── The one Tally read ────────────────────────────────────────────────────
 * The trimmed list the ERP mirror already sends for its night check and its mark (`ERP_MIRROR_MARK_DEF` through `buildChangedVoucherXml`, read by
 * `readVoucherList()` in tally/mirrorListRead.ts, the same read `tallyMirrorReads().highest()` uses): Guid, Date, AlterID, VoucherTypeName for every voucher, no entry blocks, about 4 s on the live books, 5.2 s on
 * the dummy. No new request shape is written here: this file builds no Tally request at all (the allowlist test checks that), so it cannot send
 * a type, method or collection id that has not been proved against Tally. VoucherNumber is not asked for: the mirror's own row names the voucher.
 * The company name is checked with the proven counter read (`readCounters`, 10 ms) before the list and again after the mirror read.
 *
 * ── It prunes nothing unless every one of these holds ─────────────────────
 *  1. Tally's reply to the counter read names the company the mirror is for, before the list read and again after (a company switch, or Tally
 *     answering for another company, is a refusal; the list reply itself does not carry the name).
 *  2. The list read worked and has vouchers. A read error, an empty list and a voucher with no key are never "everything was deleted" (G7).
 *  3. The window compared is the dates the list itself covers (its first to its last voucher); mirror rows outside it are not looked at, so a
 *     mirror that also holds other years can never be pruned for a year Tally has not loaded.
 *  4. The list is at least 80 % of the mirror's count in that window, and at least 80 % of the mirror's rows are in it (the same floor as the
 *     ERP mirror: a list shorter than that is a bad read).
 *  5. At most `cap` (20) vouchers are missing. More than that is a loud refusal, not a prune: a mass "deletion" is far more likely a bad read.
 *  6. Nothing newer than the first look is judged. If Tally's voucher counter moved between the first look and the last, a voucher created
 *     meanwhile would look "missing from Tally" the other way round, so the run is deferred (nothing pruned, tried again in seconds, at most 6
 *     times, then the timer). A move alone is NOT a reason to wait for ever: a delete moves the counter too (by 2). So after a forward move each
 *     missing voucher is checked against its own mirror row: when its AlterID is at or below the counter of the first look it already existed
 *     then, was in Tally before the list was read, and its absence is a real deletion. Only a voucher the first look cannot vouch for (a newer
 *     or unknown AlterID), or a counter that went backwards, defers the run.
 *  7. Every missing voucher can be named from the mirror's own row.
 * A THIN DAY IS HELD, ON PURPOSE. The prune goes through the existing 20 % mass-deletion guard (migrations 026 and 047), and this check never overrides
 * it. A day with 4 or fewer vouchers that loses 1 is 25 % or more of its rows, so the guard holds it: it is reported as held ("the mass-deletion
 * guard refused it"), nothing is removed, and it stays in the mirror until the operator overrides the guard. That is the guard working, not a fault
 * here, and the guard is not changed.
 * The prune itself is `SupabaseSync.pruneDeletedVouchers`: the existing per-day prune with its mass-deletion guard, one named GUID at a time in
 * effect, never a broad delete; days the guard refuses are reported as held, not forced.
 *
 * ── When it runs ──────────────────────────────────────────────────────────
 * Right after every counter-triggered voucher scan (a delete is one: it moves the counter by 2); every 5 minutes inside office hours (09:00 to 21:00 India time, `inOfficeHours`) when
 * nothing else has run it; and after the nightly full sync. Never while a push, a person's sync, a mirror run or a scan holds Tally (the same
 * busy flags as the watcher); one at a time.
 *
 * ── ON by default since 1.5.35 (owner, 4-Dec-2026) ────────────────────────
 * It runs unless `DELETION_CHECK=off` (`deletionCheckMode`), like the change watcher it builds on; `DELETION_CHECK=dryrun` never prunes. Off,
 * deletions wait for the nightly sync's own per-day prune, as before.
 */
import { sameCompany, type TallyCounters } from "./tallyCounters.js";
import { indiaMinuteOfDay } from "./nightWindow.js";
import { readCounters } from "./tallyCounters.js";
import { runAsBackground } from "./tallyBusy.js";
import { readVoucherList } from "./tally/mirrorListRead.js";
import { isRealGuidShape, type SupabaseSync } from "./supabaseSync.js";

/**
 * DELETION_CHECK: `off` is off; `dryrun` runs everything except the prune and logs exactly which mirror rows it WOULD remove, by voucher type;
 * anything else, or nothing, runs it and prunes (on by default since 1.5.35, owner, 4-Dec-2026). Read when the agent starts, never at import.
 */
export type DeletionMode = "off" | "on" | "dryrun";
export function deletionCheckMode(env: Record<string, string | undefined> = process.env): DeletionMode {
  /* Owner, 4-Dec-2026 (1.5.35): on by default, so the office PC needs no settings edit; only an explicit `off` turns it off. `dryrun` still means dry run. */
  const v = (env.DELETION_CHECK ?? "").trim().toLowerCase();
  return v === "off" ? "off" : v === "dryrun" ? "dryrun" : "on";
}
/** True when the check prunes for real (the default; not off, not dryrun). `dryrun` is not "on": it never prunes. */
export function deletionCheckOn(env: Record<string, string | undefined> = process.env): boolean {
  return deletionCheckMode(env) === "on";
}

/** Office hours, India time: 09:00 up to (not including) 21:00. Read from the UTC clock (+5:30, no daylight saving), never the machine's zone. */
export const OFFICE_START_MIN = 9 * 60;
export const OFFICE_END_MIN = 21 * 60;
export function inOfficeHours(now: Date): boolean {
  const m = indiaMinuteOfDay(now);
  return m >= OFFICE_START_MIN && m < OFFICE_END_MIN;
}

export interface DeletionOptions {
  /** Most deletions one run may remove; above it the run is refused. */
  cap: number;
  /** A list or a match under this share of the mirror's count is a bad read. */
  floor: number;
  /** In office hours, how long since the last run before the timer asks for another. */
  intervalMs: number;
  /** How soon a wanted run that found Tally busy is tried again. */
  busyRetryMs: number;
  /** The least gap between two runs (except the nightly one): back-to-back scans do not mean back-to-back list reads (60 s; the quiet-hours timer is 5 minutes). */
  minGapMs: number;
  /** After a refusal or failure, how long an automatic run waits (the nightly one does not). */
  refusalCooldownMs: number;
  /** How soon a run deferred because the counter moved is tried again, and how many times in a row. */
  deferRetryMs: number;
  deferMax: number;
}

export function deletionOptions(env: Record<string, string | undefined> = process.env): DeletionOptions {
  const n = (v: string | undefined, d: number, min: number) => { const x = Number(v); return Number.isFinite(x) && x >= min ? x : d; };
  return {
    cap: Math.floor(n(env.DELETION_CHECK_CAP, 20, 1)),
    floor: 0.8,
    /* Office PC lag (owner, 5-Dec-2026: "the agent is lagging up the Tally on office PC"): the list read holds Tally for about 7 s on the real books (4,197
       vouchers), so it runs every 30 minutes when nothing asked, and at most once in 10 minutes after scans. A deleted voucher still leaves the web within 10 minutes. */
    intervalMs: n(env.DELETION_CHECK_INTERVAL_MS, 30 * 60_000, 1_000),
    busyRetryMs: 5_000,
    minGapMs: n(env.DELETION_CHECK_MIN_GAP_MS, 10 * 60_000, 0),
    refusalCooldownMs: 10 * 60_000,
    deferRetryMs: 10_000,
    deferMax: 6,
  };
}

/** One voucher of Tally's trimmed list: key (GUID), ISO date, AlterID and type. */
export interface TallyListVoucher { k: string; d: string | null; a: number | null; t?: string | null }
/** One mirror row, for the comparison. */
export interface MirrorRef { guid: unknown; date: unknown }
/** One mirror row with what names it. */
export interface MirrorRow { guid: string; voucher_type: string | null; voucher_number: string | null; date: string | null; party_ledger_name: string | null; alter_id?: number | null; [k: string]: unknown }

export interface DeletionDeps {
  /** The company the mirror is for, or null when none is loaded. */
  company: () => string | null;
  /** The counter read (readCounters). Throws when Tally gives no answer. */
  counters: (company: string) => Promise<TallyCounters>;
  /** The trimmed voucher list (readVoucherList().vouchers). Throws on a read error. */
  list: (company: string) => Promise<TallyListVoucher[]>;
  /** The mirror's GUIDs and dates from `from` to `to`, ISO dates inclusive. Null when it cannot answer. */
  mirrorRows: (company: string, from: string, to: string) => Promise<MirrorRef[] | null>;
  /** The mirror's own rows for these GUIDs. Null when it cannot answer. */
  mirrorDetails: (company: string, guids: string[]) => Promise<Array<Record<string, any>> | null>;
  /** Carry out the prune for exactly these rows. */
  prune: (company: string, rows: MirrorRow[]) => Promise<{ removed: string[]; held: Array<{ day: string; guids: string[]; why: string }>; collateral?: Array<{ day: string; guids: string[]; extra: number }>; note: string }>;
  /** Read one day (YYYY-MM-DD) from Tally again and put it into the mirror (the existing one-day read). Used only when a prune took rows it was not asked to. */
  rereadDay?: (company: string, day: string) => Promise<void>;
  log?: (line: string) => void;
}

export type DeletionState = "skipped" | "ok" | "pruned" | "refused" | "failed" | "deferred" | "dryrun";
export interface DeletionReport {
  state: DeletionState;
  /** Plain English: why a run refused, failed, was deferred or skipped. Null otherwise. */
  reason: string | null;
  listed: number;
  /** Mirror rows in the compared window. */
  mirrored: number;
  /** Mirror rows Tally no longer holds. */
  missing: number;
  /** One line per voucher removed: "Payment 1853/26-27 deleted in Tally". */
  lines: string[];
  removed: string[];
  held: Array<{ day: string; guids: string[]; why: string }>;
  /** Dry run only: the Activity lines of what WOULD be removed, and how many of each voucher type. Nothing was removed. */
  wouldRemove: string[];
  byType: Record<string, number>;
  /** Rows a prune took that it was not asked to (a writer got in between), by day, and the days re-read from Tally to put them back. */
  collateral: Array<{ day: string; guids: string[]; extra: number }>;
  reread: string[];
  /** Mirror rows whose key is not a real Tally GUID (never compared, never removed). */
  skippedNonGuid: number;
}

const clean = (s: unknown): string => String(s ?? "").trim();

/** The Activity line for one deleted voucher: "Payment 1853/26-27 deleted in Tally". */
export function activityLine(r: Pick<MirrorRow, "voucher_type" | "voucher_number">): string {
  return `${clean(r.voucher_type) || "Voucher"} ${clean(r.voucher_number) || "(no number)"} deleted in Tally`;
}
/** The log line: the Activity line plus date and party. */
export function detailLine(r: MirrorRow): string {
  const extra = [clean(r.date), clean(r.party_ledger_name)].filter(Boolean).join(", ");
  return `${activityLine(r)}${extra ? ` (${extra})` : ""}`;
}

function report(state: DeletionState, reason: string | null, extra: Partial<DeletionReport> = {}): DeletionReport {
  return { state, reason, listed: 0, mirrored: 0, missing: 0, lines: [], removed: [], held: [], wouldRemove: [], byType: {}, collateral: [], reread: [], skippedNonGuid: 0, ...extra };
}

const isoDay = (d: unknown): string | null => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(clean(d)); return m ? m[1] : null; };

/** One check. Never throws; every way it can go wrong is a report, and none of them prunes. */
export async function runDeletionCheck(deps: DeletionDeps, o: DeletionOptions = deletionOptions(), mode: "on" | "dryrun" = "on"): Promise<DeletionReport> {
  const log = deps.log ?? ((l: string) => console.log(`[deletion] ${l}`));
  const refuse = (reason: string, extra: Partial<DeletionReport> = {}) => { log(`REFUSED, nothing pruned: ${reason}`); return report("refused", reason, extra); };
  const fail = (reason: string, extra: Partial<DeletionReport> = {}) => { log(`failed, nothing pruned: ${reason}`); return report("failed", reason, extra); };
  try {
    const company = deps.company();
    if (!company) return report("skipped", "no company is loaded");

    // 1. The counter read names the company; the list reply cannot.
    let c0: TallyCounters;
    try { c0 = await deps.counters(company); } catch (e) { return fail(`the counter read failed: ${(e as Error).message}`); }
    if (c0.name && !sameCompany(c0.name, company)) return refuse(`Tally answered for another company ("${c0.name}", not "${company}")`);
    if (c0.vouchers === null) return fail("Tally's counter reply carried no voucher counter, so the company could not be confirmed");

    // 2. The list.
    let list: TallyListVoucher[];
    try { list = await deps.list(company); } catch (e) { return fail(`the voucher list read failed: ${(e as Error).message}`); }
    if (!Array.isArray(list) || list.length === 0) return refuse("Tally's voucher list was empty; an empty list is a bad read, never \"every voucher was deleted\"");
    const noKey = list.filter((v) => !clean(v?.k)).length;
    if (noKey > 0) return refuse(`${noKey} voucher(s) in Tally's list carry no GUID, so the list cannot be trusted`, { listed: list.length });
    const tallyKeys = new Set(list.map((v) => clean(v.k)));

    // 3. The window the list itself covers.
    const dates = list.map((v) => isoDay(v.d)).filter((d): d is string => !!d).sort();
    if (dates.length === 0) return refuse("none of the vouchers in Tally's list carried a readable date, so no window can be compared", { listed: list.length });
    const from = dates[0], to = dates[dates.length - 1];

    const mirror = await deps.mirrorRows(company, from, to);
    if (!mirror) return fail("the mirror's rows could not be read", { listed: list.length });
    /* A row keyed any other way than a real Tally GUID (the "Company|type|date|number|party" fallback, a Day Book row) can never be in Tally's list, so it
       is never evidence of a deletion: it is left out of the comparison and of every count. */
    const allKeys = mirror.map((m) => clean(m.guid)).filter(Boolean);
    const mirrorGuids = allKeys.filter((g) => isRealGuidShape(g));
    const skippedNonGuid = allKeys.length - mirrorGuids.length;
    if (skippedNonGuid > 0) log(`${skippedNonGuid} mirror row(s) have a key that is not a real Tally GUID; they are never compared or removed`);
    const mirrored = mirrorGuids.length;
    if (mirrored === 0) return report("ok", null, { listed: list.length, skippedNonGuid });

    // 4. The 80 % floor, both ways.
    if (list.length < o.floor * mirrored) {
      return refuse(`Tally's list has ${list.length} voucher(s) but the mirror holds ${mirrored} for the same dates; a list under ${Math.round(o.floor * 100)}% of the mirror is a bad read`, { listed: list.length, mirrored });
    }
    const missingGuids = [...new Set(mirrorGuids.filter((g) => !tallyKeys.has(g)))];
    if (mirrored - missingGuids.length < o.floor * mirrored) {
      return refuse(`only ${mirrored - missingGuids.length} of the mirror's ${mirrored} voucher(s) are in Tally's list; under ${Math.round(o.floor * 100)}% is a bad read, not a deletion`, { listed: list.length, mirrored, missing: missingGuids.length });
    }
    if (missingGuids.length === 0) return report("ok", null, { listed: list.length, mirrored });

    // 5. The cap.
    if (missingGuids.length > o.cap) {
      return refuse(`${missingGuids.length} vouchers look deleted, above the limit of ${o.cap} for one run; that is far more likely a bad read than real deletions, so nothing was pruned. If they really were deleted in Tally, the nightly sync's own prune will deal with them`, { listed: list.length, mirrored, missing: missingGuids.length });
    }

    // 6. Tally did not move while we compared, and still names the same company.
    let c1: TallyCounters;
    try { c1 = await deps.counters(company); } catch (e) { return fail(`the second counter read failed: ${(e as Error).message}`, { listed: list.length, mirrored, missing: missingGuids.length }); }
    if (c1.name && !sameCompany(c1.name, company)) return refuse(`Tally answered for another company after the list read ("${c1.name}", not "${company}")`, { listed: list.length, mirrored, missing: missingGuids.length });
    if (c1.vouchers === null) return fail("Tally's second counter reply carried no voucher counter", { listed: list.length, mirrored, missing: missingGuids.length });
    const moved = c1.vouchers !== c0.vouchers;
    const forward = moved && c1.vouchers > c0.vouchers;
    if (moved && !forward) {
      log(`Tally's voucher counter went backwards (${c0.vouchers} to ${c1.vouchers}) while the lists were compared; nothing pruned, trying again soon`);
      return report("deferred", "Tally's voucher counter moved while the lists were compared", { listed: list.length, mirrored, missing: missingGuids.length });
    }

    // 7. Name each from the mirror's own row.
    const details = await deps.mirrorDetails(company, missingGuids);
    if (!details) return fail("the mirror's rows for the missing vouchers could not be read, so they cannot be named", { listed: list.length, mirrored, missing: missingGuids.length });
    const byGuid = new Map(details.map((d) => [clean(d.guid), d as MirrorRow]));
    const unnamed = missingGuids.filter((g) => !byGuid.has(g));
    if (unnamed.length > 0) return refuse(`${unnamed.length} missing voucher(s) have no mirror row to name them from (they went while the check ran); nothing pruned, the next run settles it`, { listed: list.length, mirrored, missing: missingGuids.length });
    const rows = missingGuids.map((g) => byGuid.get(g)!);
    if (forward) {
      /* The counter moved forward. A delete does that (by 2), so it is not a reason to wait; a create does too, and that voucher could be missing from
         the list only because it is newer than the list. A row whose AlterID is above 0 and at or below the first counter existed before the list was
         read. An AlterID of 0 (or less) means "not known", exactly like a missing one: Tally never gives 0, the converter writes it for a field that
         was absent, and it must never pass as old. */
      const first = c0.vouchers as number;
      const newer = rows.filter((r) => !(typeof r.alter_id === "number" && Number.isFinite(r.alter_id) && r.alter_id > 0 && r.alter_id <= first));
      if (newer.length > 0) {
        log(`Tally's voucher counter moved (${c0.vouchers} to ${c1.vouchers}) while the lists were compared and ${newer.length} missing voucher(s) are newer than, or cannot be placed before, the first look; nothing pruned, trying again soon`);
        return report("deferred", "Tally's voucher counter moved while the lists were compared", { listed: list.length, mirrored, missing: missingGuids.length });
      }
      log(`Tally's voucher counter moved (${c0.vouchers} to ${c1.vouchers}) while the lists were compared, but every missing voucher was already in Tally at the first look (its AlterID is at or below ${first}); a delete moves the counter too, so this is not a reason to wait`);
    }

    log(`${rows.length} voucher(s) in the mirror are not in Tally: ${rows.map(detailLine).join("; ")}`);
    if (mode === "dryrun") {
      const byType: Record<string, number> = {};
      for (const r of rows) { const t = clean(r.voucher_type) || "Voucher"; byType[t] = (byType[t] ?? 0) + 1; }
      log(`DRY RUN, nothing removed. It WOULD remove ${rows.length} mirror row(s): ${Object.entries(byType).map(([t, n]) => `${t} x${n}`).join(", ")}`);
      for (const r of rows) log(`DRY RUN would remove: ${detailLine(r)} [${r.guid}]`);
      return report("dryrun", null, { listed: list.length, mirrored, missing: missingGuids.length, wouldRemove: rows.map(activityLine), byType, skippedNonGuid });
    }
    const res = await deps.prune(company, rows);
    const collateral = res.collateral ?? [];
    const reread: string[] = [];
    for (const c of collateral) {
      log(`COLLATERAL: the prune took ${c.guids.length} unnamed row(s) off ${c.day}${c.extra ? ` (and ${c.extra} more it did not name)` : ""}: ${c.guids.join(", ") || "(none identified)"}. Re-reading that day from Tally now to put them back`);
      try { if (deps.rereadDay) { await deps.rereadDay(company, c.day); reread.push(c.day); } else log(`no re-read is wired; day ${c.day} must be re-read by hand`); } catch (e) { log(`the re-read of ${c.day} failed: ${(e as Error).message}; the next sync of that day will bring the rows back`); }
    }
    const removedRows = rows.filter((r) => res.removed.includes(r.guid));
    const lines = removedRows.map(activityLine);
    for (const r of removedRows) log(detailLine(r));
    for (const h of res.held) log(`HELD, not removed (${h.guids.length} voucher(s) on ${h.day}): ${h.why}`);
    return report(removedRows.length > 0 ? "pruned" : (res.held.length > 0 ? "refused" : "ok"), res.held.length ? res.held.map((h) => h.why).join("; ") : null, {
      listed: list.length, mirrored, missing: missingGuids.length, lines, removed: removedRows.map((r) => r.guid), held: res.held, collateral, reread, skippedNonGuid,
    });
  } catch (e) {
    return fail(`unexpected: ${(e as Error).message}`);
  }
}

// ── The scheduler ───────────────────────────────────────────────────────────

export type DeletionReason = "scan" | "timer" | "nightly";

export interface CheckerDeps {
  run: () => Promise<DeletionReport>;
  /** Held for the whole of a run (index.ts: beginTallyWork / endTallyWork), so a push, a person's sync and the mirror scans wait for it, the same way they wait for each other. */
  hold?: { begin: () => void; end: () => void };
  /** True while anything else holds Tally: a push, a person's sync, a mirror run, a scan. No run starts then. */
  busy: () => boolean;
  /** False while nothing is listening (no mirror running, no database): nothing runs. Default true. */
  active?: () => boolean;
  log?: (line: string) => void;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

export interface CheckerStatus {
  running: boolean;
  runs: number;
  lastRunAt: string | null;
  lastState: DeletionState | null;
  lastReason: string | null;
  removed: number;
  /** Rows a prune took without being asked, over all runs (each day was re-read from Tally at once); and what the last such run found. */
  collateralRows: number;
  lastCollateral: Array<{ day: string; guids: string[]; extra: number }> | null;
  /** Dry run: what the last run would have removed. */
  lastWouldRemove: string[] | null;
  refusals: number;
  skippedBusy: number;
  /** What is waiting to run, or null. */
  wanted: DeletionReason | null;
}

/** Runs the check one at a time, when Tally is free, on the schedule above. */
export class DeletionChecker {
  readonly status: CheckerStatus = { running: false, runs: 0, lastRunAt: null, lastState: null, lastReason: null, removed: 0, collateralRows: 0, lastCollateral: null, lastWouldRemove: null, refusals: 0, skippedBusy: 0, wanted: null };
  private on = false;
  private inFlight = false;
  private wantedReason: DeletionReason | null = null;
  private retryTimer: unknown = null;
  private tickTimer: unknown = null;
  private lastRunMs = 0;
  private lastRefusedMs = 0;
  private deferred = 0;
  /** True while the wanted run is a retry of one deferred because the counter moved: it is not held back by the minimum gap (it is a few seconds on purpose). */
  private deferRetry = false;

  constructor(private d: CheckerDeps, private o: DeletionOptions = deletionOptions()) {}

  private now(): Date { return (this.d.now ?? (() => new Date()))(); }
  private log(l: string): void { (this.d.log ?? ((x: string) => console.log(`[deletion] ${x}`)))(l); }
  private set(fn: () => void, ms: number): unknown {
    if (this.d.setTimer) return this.d.setTimer(fn, ms);
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  }
  private clear(h: unknown): void {
    if (h === null) return;
    if (this.d.clearTimer) this.d.clearTimer(h); else clearTimeout(h as ReturnType<typeof setTimeout>);
  }

  /** Starts the office-hours timer. The first look is one interval from now, not at once. */
  start(): void {
    if (this.on) return;
    this.on = true;
    this.status.running = true;
    this.arm();
  }

  stop(): void {
    this.on = false;
    this.status.running = false;
    this.clear(this.retryTimer); this.retryTimer = null;
    this.clear(this.tickTimer); this.tickTimer = null;
    this.wantedReason = null; this.status.wanted = null;
  }

  private arm(): void {
    this.clear(this.tickTimer);
    this.tickTimer = this.set(() => this.onTick(), this.o.intervalMs);
  }

  /** The 5-minute timer: only inside office hours, and only when nothing has run the check for a whole interval (a run after a scan counts). */
  private onTick(): void {
    this.tickTimer = null;
    if (!this.on) return;
    if (inOfficeHours(this.now()) && this.now().getTime() - this.lastRunMs >= this.o.intervalMs) this.request("timer");
    this.arm();
  }

  /** A run is wanted: after a triggered scan, from the timer, or after the nightly sync. Never throws. */
  request(reason: DeletionReason): void {
    if (!this.on) return;
    this.deferred = 0;
    this.deferRetry = false;
    // The nightly run outranks the others and is never held back by a cooldown.
    if (this.wantedReason !== "nightly") this.wantedReason = reason === "nightly" ? "nightly" : (this.wantedReason ?? reason);
    this.status.wanted = this.wantedReason;
    void this.drain();
  }

  private later(ms: number): void {
    this.clear(this.retryTimer);
    this.retryTimer = this.set(() => { this.retryTimer = null; void this.drain(); }, ms);
  }

  private async drain(): Promise<void> {
    if (!this.on || this.wantedReason === null || this.inFlight) return;
    if (this.d.active && !this.d.active()) { this.wantedReason = null; this.status.wanted = null; return; }
    if (this.d.busy()) { this.status.skippedBusy++; this.later(this.o.busyRetryMs); return; }
    const reason = this.wantedReason;
    const nowMs = this.now().getTime();
    if (reason !== "nightly") {
      const sinceRun = nowMs - this.lastRunMs;
      if (!this.deferRetry && this.lastRunMs && sinceRun < this.o.minGapMs) { this.later(this.o.minGapMs - sinceRun); return; }
      if (this.lastRefusedMs && nowMs - this.lastRefusedMs < this.o.refusalCooldownMs) { this.wantedReason = null; this.status.wanted = null; return; }
    }
    this.wantedReason = null; this.status.wanted = null;
    this.deferRetry = false;
    this.inFlight = true;
    let rep: DeletionReport;
    let held = false;
    try { this.d.hold?.begin(); held = !!this.d.hold; } catch (e) { this.log(`could not hold the Tally flag: ${(e as Error).message}`); }
    try { rep = await runAsBackground(() => this.d.run()); } catch (e) { rep = report("failed", (e as Error).message); this.log(`run threw: ${rep.reason}`); } finally {
      this.inFlight = false;
      if (held) { try { this.d.hold?.end(); } catch (e) { this.log(`could not release the Tally flag: ${(e as Error).message}`); } }
    }
    this.lastRunMs = this.now().getTime();
    this.status.runs++;
    this.status.lastRunAt = new Date(this.lastRunMs).toISOString();
    this.status.lastState = rep.state;
    this.status.lastReason = rep.reason;
    this.status.removed += rep.removed.length;
    if (rep.collateral.length > 0) {
      this.status.collateralRows += rep.collateral.reduce((n, c) => n + c.guids.length + c.extra, 0);
      this.status.lastCollateral = rep.collateral;
    }
    if (rep.state === "dryrun") this.status.lastWouldRemove = rep.wouldRemove;
    if (rep.state === "refused" || rep.state === "failed") { this.status.refusals++; this.lastRefusedMs = this.lastRunMs; } else this.lastRefusedMs = 0;
    if (rep.state === "deferred" && this.deferred < this.o.deferMax) { this.deferred++; this.wantedReason = reason; this.status.wanted = reason; this.deferRetry = true; this.later(this.o.deferRetryMs); }
    else if (rep.state !== "deferred") this.deferred = 0;
    // A request that arrived while the run was in flight is served now (through the gap rule).
    if (this.wantedReason !== null && !this.retryTimer) void this.drain();
  }
}

/**
 * The real seams. The Tally half is the ERP mirror's own trimmed list read and the proven counter read; the database half is SupabaseSync.
 * `company` is the name the old mirror is keyed on (what RealtimeSync reads from Tally), the same name the counter reply is checked against.
 */
export function realDeletionDeps(tallyUrl: string, sync: SupabaseSync, company: () => string | null, log?: (l: string) => void, rereadDay?: DeletionDeps["rereadDay"]): DeletionDeps {
  return {
    company,
    counters: (co) => readCounters(tallyUrl, co),
    list: async (co) => (await readVoucherList(tallyUrl, co)).vouchers ?? [],
    mirrorRows: (co, from, to) => sync.mirrorDayRows(co, from, to),
    mirrorDetails: (co, guids) => sync.mirrorVoucherDetails(co, guids),
    prune: (co, rows) => sync.pruneDeletedVouchers(co, rows),
    rereadDay,
    log,
  };
}
