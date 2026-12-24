/**
 * Runs the report jobs the web app asks for.
 *
 * ── The shape, and why it is a queue rather than an endpoint ──────────────
 *
 * A browser cannot reach Tally — the XML port is on the operator's machine —
 * and it could not wait anyway: the first call to Stock Summary in a Tally
 * session takes over a minute. So the web writes an intent to
 * `tally_report_jobs`, this picks it up, and the answer goes back through
 * `tally_report_snapshots`.
 *
 * ── One at a time, always ─────────────────────────────────────────────────
 *
 * Tally's port is single-threaded and every request here shares it with the
 * voucher pushes and the masters sync. Two at once is how a hang starts, so
 * jobs run strictly in sequence, behind the same `withTally` gate everything
 * else uses. A report is a READ, so it can never corrupt the books — the worst
 * it can do is make the office wait, and the gate is what stops that.
 *
 * ── Progress is written, not inferred ─────────────────────────────────────
 *
 * The `progress` column carries a sentence the operator can read, updated at
 * each real step. It is not a percentage: nothing here knows how far through
 * Tally is, and a bar that moves on a timer is a lie about work that has not
 * happened.
 */
import { indiaDateOf } from "./voucherSeries.js";
import { readAlterId } from "./statusRoutine.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseClient, offlineReason } from "./supabaseClient.js";
import { withTally } from "./tallyGate.js";
import { fetchReport, reportByKey, REPORTS } from "./tallyReports.js";
import { resolveSyncCompany } from "./scheduledSyncs.js";
import { backoffMs } from "./jobPoll.js";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// ── The daily refresh ─────────────────────────────────────────────────────
//
// Owner, 24-Sep-2026: "each report you pull from Tally is data for seasonal
// demand, cash flow, margins, dead stock." A report that only refreshes when
// somebody presses a button is not data an algorithm can stand on: measured
// that day, every snapshot in `tally_report_snapshots` was one or two days old
// and `reorder-status` had never been fetched at all, because nothing but a
// click had ever asked. The web pages now read these snapshots as ground truth
// (web-dashboard/src/engine/tallyBooks.ts), so the agent asks for every report
// once a day on its own, through the same queue a click uses.
//
// Once per report per day, never more: a report is due when its snapshot was
// captured before today's hour AND no daily job for it has been created since
// then. The second half is what stops a closed Tally from turning into a job a
// minute all evening — a failed attempt is a job row, so it counts as "asked".

/** `requested_by` on a job this agent queued for itself. */
export const DAILY_REQUESTER = "agent-daily";

/** Local hour after which the day's refresh is due. Evening, beside the 18:00
 *  price/GST pull: the office has finished typing the day's vouchers. */
export function dailyReportHour(): number {
  const h = parseInt(process.env.REPORTS_DAILY_HOUR ?? "18", 10);
  return Number.isFinite(h) ? Math.min(23, Math.max(0, h)) : 18;
}

/**
 * Which reports to queue now. Pure: every input is a value, so the schedule is
 * testable without a clock, Tally or Supabase (scripts/test-report-schedule.ts).
 *
 * @param snapshots  the company's latest snapshot per report
 * @param jobs       the company's recent jobs (any status)
 */
export function reportsDueForDailyRefresh(
  now: Date,
  hour: number,
  keys: readonly string[],
  snapshots: readonly { report: string; captured_at: string | null }[],
  jobs: readonly { report: string; status: string; created_at: string; requested_by?: string | null }[],
): string[] {
  if (now.getHours() < hour) return [];
  const threshold = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0).getTime();
  const capturedAt = new Map(snapshots.map((s) => [s.report, s.captured_at ? Date.parse(s.captured_at) : NaN]));
  return keys.filter((key) => {
    const t = capturedAt.get(key);
    if (t !== undefined && Number.isFinite(t) && t >= threshold) return false; // already fresh today
    return !jobs.some((j) =>
      j.report === key &&
      (j.status === "pending" || j.status === "running" ||
        (j.requested_by === DAILY_REQUESTER && Date.parse(j.created_at) >= threshold)));
  });
}

export interface ReportJob {
  id: string;
  company: string;
  report: string;
  from_date: string | null;
  to_date: string | null;
  status: string;
}

// -- A job left running by an agent that stopped (rebuild task 1-5, E3 and E6) --
//
// A report is one request to Tally, so it cannot resume half way: "resume"
// means the job is asked again, once, by the next boot, and the screen keeps
// the job and its progress line the whole time (the web lists the job until
// it is dismissed, so a screen closed and opened again finds it). Before this,
// a job whose agent died stayed "running" for ever: no result, no error.
//
//  - E3: at boot, a job left "running" by the previous boot goes back to
//    "pending" with a progress line saying so, and runs again. Each job is
//    asked again at most REPORT_RESUME_MAX times, counted on disk, so a report
//    that itself brings the agent down cannot loop.
//  - E6: a job "running" for longer than REPORT_STUCK_MS that this process is
//    not running is marked "error", with why. REPORT_STUCK_MS is well above the
//    slow reports' 420 s timeout (tallyReports.ts).
// Each change is compare-and-set on status "running" and started_at, so a job
// that finished meanwhile is never touched. The previous snapshot stays.

export const REPORT_RESUME_MAX = 1;
export const REPORT_STUCK_MS = 20 * 60_000;

export interface RunningReportJob { id: string; status: string; started_at: string | null }

/**
 * Pure: what to do with the "running" jobs this process is not running.
 * At boot every such job was left by an earlier boot: asked again if it has
 * resumes left, else failed. Later (the timer), only one running for longer
 * than REPORT_STUCK_MS is failed; a younger one is left alone.
 */
export function planOrphanReports(now: number, atBoot: boolean, jobs: readonly RunningReportJob[], resumes: (id: string) => number, mine: string | null,
  claimedHere: (id: string) => boolean = () => true)
  : { resume: string[]; fail: { id: string; why: string }[] } {
  const resume: string[] = [], fail: { id: string; why: string }[] = [];
  for (const j of jobs) {
    if (j.status !== "running" || j.id === mine) continue;
    const started = j.started_at ? Date.parse(j.started_at) : NaN;
    /* Thread 7 review 2: two machines share one Supabase. At boot only a job THIS
       machine claimed (its own on-disk claim log) is asked again; a "running" job
       nobody here claimed may be alive on another machine, so it is left alone
       until it passes the stuck time. "running" now means "on Tally": the claim
       is made inside the Tally gate, so started_at is when Tally was asked. */
    if (atBoot && claimedHere(j.id)) {
      const n = resumes(j.id);
      if (n < REPORT_RESUME_MAX) resume.push(j.id);
      else fail.push({ id: j.id, why: `The office PC stopped while this report ran, and it had already been asked again ${n} time(s). Ask for it again when Tally is free.` });
    } else if (!Number.isFinite(started) || now - started > REPORT_STUCK_MS) {
      fail.push({ id: j.id, why: `No result was written within ${Math.round(REPORT_STUCK_MS / 60_000)} minutes: the agent stopped while this report ran. Ask for it again.` });
    }
  }
  return { resume, fail };
}

/**
 * The jobs this machine claimed, on disk (thread 7 review 2). A job's id is
 * written when this machine takes it, so a later boot can tell its own
 * leftovers from a job running on another machine. Unreadable means "not
 * mine": the job is then left to the stuck rule, never put back in the queue.
 */
export function reportClaimLog(path = join(process.cwd(), "server", "data", "report-claims.jsonl")) {
  const ids = (): Set<string> => {
    try { return new Set(readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => String(JSON.parse(l).id))); }
    catch { return new Set(); }
  };
  return {
    has(id: string): boolean { return ids().has(id); },
    add(id: string): void {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, JSON.stringify({ id, at: new Date().toISOString() }) + "\n");
      /* Kept small: past 64 KB only the newest 200 lines stay. */
      const text = readFileSync(path, "utf8");
      if (text.length > 64_000) writeFileSync(path, text.split("\n").filter((l) => l.trim()).slice(-200).join("\n") + "\n");
    },
  };
}

/** The on-disk count of resumes per job (one line per resume). An unreadable file counts as "already resumed": failing a job is safe, looping is not. */
export function reportResumeLog(path = join(process.cwd(), "server", "data", "report-resumes.jsonl")) {
  const counts = (): Map<string, number> | null => {
    try {
      const m = new Map<string, number>();
      for (const line of readFileSync(path, "utf8").split("\n")) { if (!line.trim()) continue; const id = String(JSON.parse(line).id); m.set(id, (m.get(id) ?? 0) + 1); }
      return m;
    } catch (e) { return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? new Map() : null; }
  };
  return {
    count(id: string): number { const m = counts(); return m ? (m.get(id) ?? 0) : REPORT_RESUME_MAX; },
    add(id: string): void { mkdirSync(dirname(path), { recursive: true }); appendFileSync(path, JSON.stringify({ id, at: new Date().toISOString() }) + "\n"); },
  };
}

/** Financial year to date, which is what every one of these reports means by
 *  "now" unless the caller says otherwise. */
export function defaultPeriod(): { from: string; to: string } {
  const today = indiaDateOf();   // India's day, for the year too: in UTC, 1 April before 5:30 am is still March
  const y = Number(today.slice(5, 7)) >= 4 ? Number(today.slice(0, 4)) : Number(today.slice(0, 4)) - 1;
  return { from: `${y}-04-01`, to: today };
}

/**
 * How often the runner looks for a pending report job when no event arrived. A new job is announced by the database (the INSERT event) and
 * looked at at once; this timer is only the backstop for an event missed while asleep or reconnecting. 60 s, was 20 s: every look is two
 * database calls, and at 20 s the office made 360 of them an hour with nobody asking for a report (load check, 19-Nov-2026).
 */
export const REPORT_POLL_MS = 60_000;
/** A timer look sweeps for stuck "running" jobs at most this often. A job is stuck only after REPORT_STUCK_MS (20 min), so 5 min loses nothing. */
export const REPORT_SWEEP_EVERY_MS = 5 * 60_000;

export class ReportRunner {
  private busy = false;
  private stopped = false;
  /** Lane agent-poll: a failed read of the queue slows the 20 s timer (20, 40, 80, 160, 300 s) until one read works. Nothing written changes. */
  private queueFails = 0;
  private retryAt = 0;
  private current: string | null = null;
  private bootSwept = false;
  private lastSweepAt = Number.NEGATIVE_INFINITY;
  private readonly askedAgain = new Set<string>();

  constructor(
    private readonly client: SupabaseClient,
    private readonly tallyUrl: string,
    private readonly resumes: { count(id: string): number; add(id: string): void } = reportResumeLog(),
    private readonly now: () => number = Date.now,
    private readonly claims: { has(id: string): boolean; add(id: string): void } = reportClaimLog(),
  ) {}

  /** E3 and E6: settle the "running" jobs this process is not running. A failed read or write is logged; the next drain tries again. */
  async sweepOrphans(): Promise<{ resumed: string[]; failed: string[] }> {
    const atBoot = !this.bootSwept;
    const out = { resumed: [] as string[], failed: [] as string[] };
    const { data, error } = await this.client.from("tally_report_jobs").select("id, status, started_at").eq("status", "running");
    if (error) { console.error(`[reports] could not read running jobs: ${error.message}`); return out; }
    const jobs = (data ?? []) as RunningReportJob[];
    const plan = planOrphanReports(this.now(), atBoot, jobs, (id) => this.resumes.count(id), this.current, (id) => this.claims.has(id));
    const startedOf = new Map(jobs.map((j) => [j.id, j.started_at]));
    /* Compare-and-set: still running, still the same start. */
    const cas = (q: any, id: string) => { const at = startedOf.get(id); return at ? q.eq("id", id).eq("status", "running").eq("started_at", at) : q.eq("id", id).eq("status", "running").is("started_at", null); };
    for (const id of plan.resume) {
      try { this.resumes.add(id); }   // counted before the job can run again
      catch (err) {
        /* Review 1: a resume that cannot be recorded is not allowed (it could loop). Close the job instead; never throw out of the sweep. */
        console.error(`[reports] could not record the resume of job ${id}: ${(err as Error).message}`);
        const { error: e2 } = await cas(this.client.from("tally_report_jobs").update({ status: "error", progress: null, error: "The office PC stopped while this report ran, and it could not record that it was asked again, so it was not asked again. Ask for it again when Tally is free.", finished_at: new Date(this.now()).toISOString() }), id);
        if (e2) console.error(`[reports] could not close job ${id}: ${e2.message}`); else out.failed.push(id);
        continue;
      }
      const { error: e } = await cas(this.client.from("tally_report_jobs").update({ status: "pending", started_at: null, progress: "The office PC stopped while this report ran. It will be asked again." }), id);
      if (e) console.error(`[reports] could not put job ${id} back in the queue: ${e.message}`); else { out.resumed.push(id); this.askedAgain.add(id); }
    }
    for (const f of plan.fail) {
      const { error: e } = await cas(this.client.from("tally_report_jobs").update({ status: "error", progress: null, error: f.why, finished_at: new Date(this.now()).toISOString() }), f.id);
      if (e) console.error(`[reports] could not close stuck job ${f.id}: ${e.message}`); else out.failed.push(f.id);
    }
    this.bootSwept = true;
    if (out.resumed.length || out.failed.length) console.log(`[reports] left by a stopped agent: ${out.resumed.length} asked again, ${out.failed.length} closed as errors`);
    return out;
  }

  /** Claim and run everything pending, oldest first. Safe to call often. */
  async drain(fromTimer = false): Promise<void> {
    if (this.busy || this.stopped) return;
    /* Only the timer waits out a back-off; a new job announced by the database (the INSERT event) always looks at once. */
    if (fromTimer && this.now() < this.retryAt) return;
    this.busy = true;
    try {
      /* Review 1: a sweep that fails (a read-only disk, a database error) never stops the queue. */
      /* The boot sweep and every announced job sweep; a timer look sweeps only every REPORT_SWEEP_EVERY_MS (19-Nov-2026 load check). */
      if (!fromTimer || !this.bootSwept || this.now() - this.lastSweepAt >= REPORT_SWEEP_EVERY_MS) {
        this.lastSweepAt = this.now();
        try { await this.sweepOrphans(); } catch (e) { console.error(`[reports] sweep failed, the queue goes on: ${(e as Error)?.message ?? e}`); }
      }
      const tried = new Set<string>();
      for (;;) {
        const { data, error } = await this.client
          .from("tally_report_jobs")
          .select("id, company, report, from_date, to_date, status")
          .eq("status", "pending")
          .order("created_at", { ascending: true })
          .limit(1);
        if (error) {
          this.queueFails++;
          const wait = backoffMs(REPORT_POLL_MS, this.queueFails);
          this.retryAt = this.now() + wait;
          console.error(`[reports] could not read the queue (${this.queueFails} in a row): ${error.message}. Next try in ${Math.round(wait / 1000)} s.`);
          return;
        }
        this.queueFails = 0; this.retryAt = 0;
        const job = (data ?? [])[0] as ReportJob | undefined;
        if (!job || tried.has(job.id)) return;   // a job that cannot be claimed or closed is not asked for again in this pass
        tried.add(job.id);
        this.current = job.id;
        try { await this.run(job); } finally { this.current = null; }
      }
    } finally {
      this.busy = false;
    }
  }

  /** Take a pending job at the moment Tally is asked: running, started now. False when another machine took it first. */
  private async claim(id: string): Promise<boolean> {
    const { data, error } = await this.client.from("tally_report_jobs").update({ status: "running", started_at: new Date(this.now()).toISOString() }).eq("id", id).eq("status", "pending").select("id");
    if (error) throw new Error(`could not claim the job: ${error.message}`);
    const got = (data ?? []).length > 0;
    if (got) { try { this.claims.add(id); } catch (e) { console.error(`[reports] could not record the claim of job ${id}; it is left to the stuck rule if the agent stops: ${(e as Error).message}`); } }
    return got;
  }

  private async note(id: string, progress: string): Promise<void> {
    await this.client.from("tally_report_jobs").update({ progress }).eq("id", id);
  }

  private async run(job: ReportJob): Promise<void> {
    const def = reportByKey(job.report);
    if (!def) {
      /* An unknown key is a bug in the caller, not a Tally problem, and it must
         not be retried for ever. Named plainly so whoever reads the queue can
         see which key was asked for and what the real ones are. */
      await this.client.from("tally_report_jobs").update({
        status: "error",
        error: `No report called "${job.report}". Known: ${REPORTS.map((r) => r.key).join(", ")}`,
        finished_at: new Date().toISOString(),
      }).eq("id", job.id);
      return;
    }

    const period = job.from_date && job.to_date
      ? { from: job.from_date, to: job.to_date }
      : defaultPeriod();

    /* Review 2: the job stays "pending" while it waits for the Tally gate (only the
       progress line changes). It becomes "running" inside the gate, by a
       compare-and-set on pending, at the moment Tally is asked. */
    await this.client.from("tally_report_jobs").update({
      progress: (def.slow
        ? `Asking Tally for ${def.label}. This one takes about a minute the first time.`
        : `Asking Tally for ${def.label}…`) + (this.askedAgain.has(job.id) ? " Asked again: the office PC stopped during the first try." : ""),
    }).eq("id", job.id).eq("status", "pending");

    try {
      const result = await withTally(this.tallyUrl, `report ${def.key}`, async () => {
        if (!(await this.claim(job.id))) return null;
        /* F1 (30-Nov-2026): Tally's change counter just before the report, so a reader can tell which vouchers were entered or
           changed after it (a voucher's alter id above the mark). One small read; null if Tally does not answer it. */
        const alterIdAtCapture = await readAlterId(this.tallyUrl, job.company);
        return { ...(await fetchReport(this.tallyUrl, job.company, def, period)), alterIdAtCapture };
      });
      if (!result) { console.log(`[reports] job ${job.id} was taken by another machine; left to it`); return; }

      await this.note(job.id, `Storing ${result.rows.length} rows…`);

      /* The snapshot is written BEFORE the job is marked done. A page watching
         for `done` and then reading the snapshot must never find the old one —
         that race would show yesterday's figures under today's timestamp, which
         is worse than showing nothing. */
      const { error: snapErr } = await this.client.from("tally_report_snapshots").upsert({
        company: job.company,
        report: def.key,
        job_id: job.id,
        from_date: def.period ? period.from : null,
        to_date: def.period ? period.to : null,
        rows: result.rows,
        row_count: result.rows.length,
        elapsed_ms: result.elapsedMs,
        captured_at: new Date().toISOString(),
        alter_id_at_capture: result.alterIdAtCapture,
      }, { onConflict: "company,report" });
      if (snapErr) throw new Error(`stored nothing: ${snapErr.message}`);

      await this.client.from("tally_report_jobs").update({
        status: "done",
        progress: null,
        row_count: result.rows.length,
        bytes: result.bytes,
        elapsed_ms: result.elapsedMs,
        finished_at: new Date().toISOString(),
      }).eq("id", job.id);

      console.log(`[reports] ✓ ${def.key}: ${result.rows.length} rows in ${result.elapsedMs}ms`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      /* A failed run leaves the previous snapshot standing. A refresh that
         fails should not blank a screen that was showing good figures a
         moment ago. */
      await this.client.from("tally_report_jobs").update({
        status: "error",
        progress: null,
        error: msg,
        finished_at: new Date().toISOString(),
      }).eq("id", job.id);
      console.error(`[reports] ✗ ${def.key}: ${msg}`);
    }
  }

  /**
   * Watch for new jobs, and sweep on a timer as a backstop.
   *
   * Realtime alone is not enough: a job inserted while the agent was asleep or
   * between reconnects arrives as no event at all, and would sit pending for
   * ever with the operator watching a chip that never moves. The timer is what
   * makes "it will get there" true.
   */
  start(pollMs = REPORT_POLL_MS): () => void {
    const channel = this.client
      .channel("report-jobs")
      .on("postgres_changes",
        { event: "INSERT", schema: "public", table: "tally_report_jobs" },
        () => { void this.drain(); })
      .subscribe();

    const timer = setInterval(() => { void this.drain(true); }, pollMs);
    void this.drain();

    /* The daily refresh checks once a minute, like the other schedules, so a
       machine asleep at the hour catches up the moment it wakes. */
    const daily = (process.env.REPORTS_DAILY_ENABLED ?? "true").toLowerCase() !== "false";
    const dailyTimer = daily ? setInterval(() => { void this.queueDaily(); }, 60_000) : null;
    if (daily) void this.queueDaily();
    else console.log("📊 [REPORTS] daily refresh OFF (REPORTS_DAILY_ENABLED=false)");

    return () => {
      this.stopped = true;
      clearInterval(timer);
      if (dailyTimer) clearInterval(dailyTimer);
      void this.client.removeChannel(channel);
    };
  }

  /** Queue today's refresh for every report that is due. See the note at the
   *  top of this file. Errors are logged and the next minute tries again. */
  private async queueDaily(): Promise<void> {
    if (this.stopped) return;
    const now = new Date();
    const hour = dailyReportHour();
    if (now.getHours() < hour) return;
    try {
      const company = await resolveSyncCompany("");
      if (!company) return;
      const since = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour).toISOString();
      const [snaps, jobs] = await Promise.all([
        this.client.from("tally_report_snapshots").select("report, captured_at").eq("company", company),
        this.client.from("tally_report_jobs")
          .select("report, status, created_at, requested_by")
          .eq("company", company)
          .or(`status.in.(pending,running),created_at.gte.${since}`),
      ]);
      if (snaps.error) throw new Error(snaps.error.message);
      if (jobs.error) throw new Error(jobs.error.message);
      const due = reportsDueForDailyRefresh(now, hour, REPORTS.map((r) => r.key), snaps.data ?? [], jobs.data ?? []);
      if (!due.length) return;
      const { error } = await this.client.from("tally_report_jobs").insert(
        /* Born DISMISSED. The web's report dock lists every undismissed job,
           and fifteen notices every evening for a refresh nobody asked for
           would train the office to ignore the dock. The pages that read these
           snapshots state each figure's capture time, which is where a failed
           refresh shows: as an old date, not as a toast. */
        due.map((report) => ({ company, report, requested_by: DAILY_REQUESTER, dismissed_at: new Date().toISOString() })),
      );
      if (error) throw new Error(error.message);
      console.log(`📊 [REPORTS] daily refresh queued: ${due.join(", ")}`);
      void this.drain();
    } catch (e) {
      console.error(`📊 [REPORTS] daily refresh could not queue: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/**
 * Start the runner, or say plainly why it cannot.
 *
 * Mirrors `startPushListener`: without a service key it logs and returns rather
 * than crashing the proxy. A missing key must not take Tally offline for the
 * whole office because a report cannot be fetched.
 */
export function startReportRunner(tally: string): () => void {
  /* THROUGH THE CHOKEPOINT, like the other eight services.
     This was the one module still calling `createClient` directly, so the
     sandbox short-circuit in supabaseClient.ts — which is what actually keeps a
     copy of the company off the shared mirror — did not apply to it. It reads
     from Tally but WRITES `tally_report_snapshots`, a shared table keyed on a
     company name the copy shares with the real books: a report someone asked
     for on the web would have been answered from the SANDBOX and stored as the
     company's own figures, with nothing on screen saying which machine
     answered. "Read-only against Tally" is not "safe to run from a copy".

     `scripts/test-offline-mode.ts` asserts this exact property and had been
     FAILING on this file — a red test nobody was running. Fixed by joining the
     chokepoint rather than by adding a ninth hand-written guard, which is the
     argument supabaseClient.ts makes in its own header. */
  const client = supabaseClient();
  if (!client) {
    /* Say which, and say it here. `supabaseClient()` logs the offline reason
       once for the whole process, and the other six services each announce
       their own refusal by name — a service that simply never starts is
       indistinguishable from one that started and is doing nothing, which is
       the failure mode this repo keeps producing. */
    console.log(`📊 [REPORTS] on-demand reports OFF — ${offlineReason() ?? "SUPABASE_SERVICE_KEY is not set"}`);
    return () => {};
  }
  const runner = new ReportRunner(client, tally);
  console.log("📊 [REPORTS] on-demand report runner listening");
  return runner.start();
}
