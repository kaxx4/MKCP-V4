import { createClient } from "@supabase/supabase-js";
import ws from "ws";
import { isTallyBusy } from "./tallyBusy.js";
import { postTallySync } from "./localSyncClient.js";
import { resolveSyncCompany } from "./scheduledSyncs.js";
import { supabaseClient } from "./supabaseClient.js";
import { refuseSharedWrite } from "./tallyRole.js";
import { inFullRunWindow } from "./nightWindow.js";

// Same WebSocket polyfill used by SupabaseSync / refreshListener.
if (typeof globalThis !== "undefined" && !globalThis.WebSocket) {
  (globalThis as any).WebSocket = ws;
}

let started = false;

const pad2 = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
/** Local calendar day key (YYYY-MM-DD) — used to fire at most once per day. */
const dateKey = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/** Current financial year (Apr 1 → today) as YYYYMMDD. Mirrors refreshListener. */
function currentFyRange(): { from: string; to: string } {
  const now = new Date();
  const fyStartYear = now.getMonth() < 3 ? now.getFullYear() - 1 : now.getFullYear();
  return { from: `${fyStartYear}0401`, to: ymd(now) };
}

/**
 * Pure decision: should the nightly sync fire on this tick?
 * Fires once per local calendar day, at/after the configured hour, and never on
 * the same day it last ran. Exported so the scheduling rule can be unit-tested
 * without waiting for a real midnight.
 */
export function shouldRunNow(now: Date, lastRunDate: string, hour: number): boolean {
  /* Owner, 25-Nov-2026: the full-year sync starts only in the 00:30 to 05:00 India-time slot.
     Before this a failed midnight run retried every minute and could fire in the working day. */
  return dateKey(now) !== lastRunDate && now.getHours() >= hour && inFullRunWindow(now);
}

/**
 * Schedules an automatic full-FY Tally sync every night at a fixed local hour
 * (default 00:00). It POSTs the same guarded /api/tally/sync endpoint the desktop
 * UI and the web-refresh listener use, so syncGuard serialises it with any other
 * sync and the orchestrator uploads to Supabase exactly as normal.
 *
 * Robust to long-timer drift and sleep/wake: instead of one setTimeout to
 * midnight, it polls every 60 s and fires on the first tick of a new local day.
 *
 * Env:
 *   NIGHTLY_SYNC_ENABLED  "false" to disable       (default enabled)
 *   NIGHTLY_SYNC_HOUR     local hour 0-23 to fire  (default 0 = midnight)
 *   NIGHTLY_SYNC_RUN_NOW  "true" to also fire once ~10 s after startup (ops/test)
 *
 * Call once from index.ts inside the app.listen callback.
 */
export function startNightlySync(localPort: number, fallbackCompany: string, hooks: { afterRun?: () => void } = {}): void {
  if (started) return;
  if ((process.env.NIGHTLY_SYNC_ENABLED ?? "true").toLowerCase() === "false") {
    console.log("🌙 [NIGHTLY] Disabled (NIGHTLY_SYNC_ENABLED=false)");
    return;
  }
  /* A duplicate company has nothing to mirror. Offline, the upload is a no-op —
     so this would be a 90-minute full-FY pull that hammers Tally's
     single-threaded port every midnight and writes nothing at the end of it. */
  if (refuseSharedWrite("Nightly sync")) return;
  started = true;

  const hourRaw = parseInt(process.env.NIGHTLY_SYNC_HOUR ?? "0", 10);
  const hour = Number.isFinite(hourRaw) ? Math.min(23, Math.max(0, hourRaw)) : 0;

  // Company resolution reuses the same source of truth the web/refreshListener
  // uses (tally_companies.name). We only build a client if a service key is
  // present in the env (electron.js sets it in packaged builds); otherwise we
  // fall back to the literal — no third hardcoded secret.
  /* Null when offline or unconfigured — the nightly job still runs against
     Tally, it just cannot log a failure row. See supabaseClient.ts. */
  const supabase = supabaseClient();

  /* One definition of "which company", shared with the scheduled syncs — see
     resolveSyncCompany. Two inlined copies of this lookup are two chances to
     drift onto different companies, which shows up as a mirror that is fresh
     for one and stale for another with nothing saying why. */
  const resolveCompany = () => resolveSyncCompany(fallbackCompany);

  // Best-effort failure marker, separate from the per-syncType rows the
  // orchestrator itself writes (masters/vouchers, keyed off internal `errors`
  // arrays, not the overall result.success/thrown-exception cases below). This
  // is the row a human actually needs: "the nightly job didn't complete". The
  // web dashboard's FreshnessChip reads tally_sync_history to warn when data is
  // stale, so this row is what makes a broken nightly run visible there instead
  // of only in this process's console.
  const logNightlyFailure = async (company: string, message: string) => {
    if (!supabase) return;
    try {
      const now = new Date().toISOString();
      const { error } = await supabase.from("tally_sync_history").insert({
        company,
        sync_type: "nightly",
        started_at: now,
        completed_at: now,
        row_counts: null,
        errors: [message],
        success: false,
        duration_ms: 0,
      });
      if (error) console.error(`🌙 [NIGHTLY] Failed to log failure row: ${error.message}`);
    } catch (e: any) {
      console.error(`🌙 [NIGHTLY] Failed to log failure row: ${e.message}`);
    }
  };

  const fire = async (): Promise<NightOutcome> => {
    const company = await resolveCompany();
    const { from, to } = currentFyRange();

    console.log("");
    console.log("🌙 ──────────────────────────────────────────────────────");
    console.log("🌙 [NIGHTLY] Automatic full-FY sync (scheduled)");
    console.log(`🌙 [NIGHTLY]   • company : ${company}`);
    console.log(`🌙 [NIGHTLY]   • range   : ${from} → ${to}  (full FY, daily chunks)`);
    console.log("🌙 ──────────────────────────────────────────────────────");

    try {
      // Uses Node's http client (not fetch) so the ~90-min full-FY sync isn't
      // aborted by undici's 5-min headersTimeout. See localSyncClient.ts.
      const resp = await postTallySync(localPort, {
        company,
        fromDate: from,
        toDate: to,
        mode: "full",
        chunkStrategy: "daily",
      });

      if (resp.ok) {
        const result: any = resp.json;
        const verdict = nightVerdict(result);
        if (verdict === "failed") {
          const msg = result.error || "Tally returned zero rows — check Tally is open";
          console.error(`🌙 [NIGHTLY] ✗ No data: ${msg}`);
          await logNightlyFailure(company, msg);
          return "failed";
        } else if (verdict === "unsaved") {
          /* Tally answered in full; the database did not take it all. Logged as a failure. Not read again tonight: the full-year pull is the
             heaviest thing Tally is asked for, and it must not be asked more often than before (audit 22-Dec item 1). */
          const msg = result.error || "Read from Tally but not all of it was saved";
          console.error(`🌙 [NIGHTLY] ✗ Not saved: ${msg}`);
          await logNightlyFailure(company, msg);
          try { hooks.afterRun?.(); } catch (e: any) { console.warn(`🌙 [NIGHTLY] after-run hook failed: ${e?.message ?? e}`); }
          return "unsaved";
        } else {
          const s = result?.stats;
          console.log(
            s
              ? `🌙 [NIGHTLY] ✓ Completed: ${s.vouchers ?? 0} vouchers, ${s.stockItems ?? 0} items, ` +
                  `${s.ledgers ?? 0} ledgers in ${s.elapsedSeconds ?? "?"}s`
              : "🌙 [NIGHTLY] ✓ Completed"
          );
          try { hooks.afterRun?.(); } catch (e: any) { console.warn(`🌙 [NIGHTLY] after-run hook failed: ${e?.message ?? e}`); }   // P2.2: the deletion check follows the full sync
          return "done";
        }
      } else if (resp.status === 409) {
        // Another sync already had the lock. Not a failure (no failure row), but not a finished night either (deep audit 6-Dec F6): the
        // full re-read of every day only happens here (owner, 25-Nov), and a day sync holding the lock does not re-read old days. Treated
        // like "busy": tried again on a later tick.
        console.log("🌙 [NIGHTLY] ⏭ A sync was already running; the full re-read will try again shortly");
        return "busy";
      } else {
        throw new Error(`HTTP ${resp.status}`);
      }
    } catch (err: any) {
      console.error(`🌙 [NIGHTLY] ✗ Failed: ${err.message}`);
      await logNightlyFailure(company, err.message);
      return "failed";
    }
  };

  // Treat today's slot as already handled so we don't fire a heavy sync every
  // time the app is opened mid-day. First real run is at HOUR:00 on the next day.
  let lastRunDate = dateKey(new Date());

  let deferLogged = false;
  /* Deep audit 6-Dec F5: a failed night used to retry every minute until 05:00 (up to ~270 full-year pulls and failure rows). Now: wait 10
     then 20 minutes between tries, and after NIGHT_MAX_FAILURES failures the night is given up with one clear line. */
  let night = "", failures = 0, notBefore = 0, inFlight = false;
  const tick = () => {
    const now = new Date();
    if (!shouldRunNow(now, lastRunDate, hour)) return;
    const key = dateKey(now);
    if (key !== night) { night = key; failures = 0; notBefore = 0; }
    if (inFlight || now.getTime() < notBefore) return;
    // Tally's XML port is single-threaded. If another sync (e.g. the renderer's
    // 30-min "Today" sync, or a web refresh) is already running, don't pile on —
    // skip this tick without marking the day done, so we retry in 60s and fire as
    // soon as Tally is free.
    if (isTallyBusy()) {
      if (!deferLogged) {
        console.log("🌙 [NIGHTLY] Tally busy with another sync — deferring, will retry each minute");
        deferLogged = true;
      }
      return;
    }
    deferLogged = false;
    // Only mark today done on success. On failure, leave lastRunDate unset so
    // the next 60s tick retries — same deferral behavior as the isTallyBusy()
    // check above, just triggered by a failed attempt instead of a busy port.
    inFlight = true;
    void fire().then((out) => {
      inFlight = false;
      if (closesTheNight(out)) { lastRunDate = key; return; }
      if (out === "busy") return;
      failures++;
      const wait = nightRetryWaitMs(failures);
      if (wait === null) {
        lastRunDate = key;
        console.error(`🌙 [NIGHTLY] The full re-read failed ${failures} times tonight; it will try again tomorrow night. The sync log has each error.`);
      } else {
        notBefore = Date.now() + wait;
        console.log(`🌙 [NIGHTLY] Will try again in ${Math.round(wait / 60_000)} minutes (try ${failures + 1} of ${NIGHT_MAX_FAILURES}).`);
      }
    }, () => { inFlight = false; });
  };

  setInterval(tick, 60_000);
  console.log(
    `🌙 [NIGHTLY] Scheduled automatic full-FY sync from ${pad2(hour)}:00 local, only inside 00:30-05:00 India time (checking every 60s)`
  );

  if ((process.env.NIGHTLY_SYNC_RUN_NOW ?? "").toLowerCase() === "true") {
    console.log("🌙 [NIGHTLY] NIGHTLY_SYNC_RUN_NOW=true — firing one full-FY sync shortly…");
    setTimeout(() => void fire(), 10_000);
  }
}

/** What one nightly try came to: finished, held off by another sync (try again soon, not a failure), read but not saved, or failed. */
export type NightOutcome = "done" | "busy" | "failed" | "unsaved";

/** The sync route's answer, read for the night. */
export function nightVerdict(result: { success?: boolean; saveFailed?: boolean } | null | undefined): "done" | "failed" | "unsaved" {
  if (result?.saveFailed) return "unsaved";
  return result && result.success === false ? "failed" : "done";
}

/** Whether this night is over: "failed" is tried again after a wait and "busy" at the next tick; the others are not. */
export function closesTheNight(out: NightOutcome): boolean { return out === "done" || out === "unsaved"; }

/** Tries one night may fail before it is given up until the next night (deep audit 6-Dec F5). */
export const NIGHT_MAX_FAILURES = 3;

/** How long to wait after the n-th failure of the night (10, then 20 minutes), or null when the night is given up. */
export function nightRetryWaitMs(failures: number): number | null {
  if (failures >= NIGHT_MAX_FAILURES) return null;
  return 10 * 60_000 * 2 ** Math.max(0, failures - 1);
}
