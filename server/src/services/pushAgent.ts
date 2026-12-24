// pushAgent.ts — Push-Queue Drain Agent (queue consumer)
//
// Runs inside the existing Electron-embedded server process. Drains the Supabase
// `push_queue` (Prompt 2 schema, migration 011) into Tally by REUSING the existing,
// `safePush` — which resolves masters, preflights, pushes, and READS THE VOUCHER
// BACK to confirm Tally stored what we sent. This is the only unattended path
// into the books, so it is the last place that should take Tally's word for it.
//
// Safety invariants:
//  - Sequential push per company. Tally is single-threaded per company; parallel pushes
//    corrupt voucher numbering. Jobs are processed one at a time (never Promise.all).
//  - Atomic claims via claim_push_jobs() + FOR UPDATE SKIP LOCKED → restarted/concurrent
//    agents never grab the same row.
//  - Idempotent: unique(idempotency_key) + a pre-push mirror check + periodic reconciliation
//    mean a crash AFTER Tally created the voucher but BEFORE we wrote success never
//    produces a duplicate invoice (the worst failure in the system).
//
// Connects with the service-role key (server-side only — never bundled into any renderer)
// so RLS does not block claims.

import { readAllPages } from "./readAllPages.js";
import { withReadBackMismatch, mayReconcileFromMirror } from "./pushVerdict.js";
import os from "os";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { tallyPost, HEALTH_XML } from "../tally.js";
import { safePush } from "./safePush.js";
import { isTallyBusy, isPushHeld, runAsBackground } from "./tallyBusy.js";
import { TallyBusyError } from "./tallyGate.js";
import type { VoucherPayload, PushResult } from "../types.js";
import { refuseSharedWrite } from "./tallyRole.js";
import { supabaseClient } from "./supabaseClient.js";

// ── Config ──────────────────────────────────────────────────────────────────────
const POLL_MS = 4000;          // fallback/heartbeat tick
const BATCH = 20;              // max rows claimed per tick
const LEASE_SEC = 120;         // claim lease; watchdog reclaims rows past this
const WATCHDOG_MS = 30_000;    // lease watchdog interval
const RECONCILE_MS = 120_000;  // post-push reconciliation interval

/** Exponential backoff with a 5-minute ceiling. attempt is the (incremented) attempt count. */
function backoffMs(attempt: number): number {
  return Math.min(Math.pow(2, attempt) * 5000, 5 * 60 * 1000);
}

const AGENT_ID = `${os.hostname()}#${process.pid}`;
const nowIso = () => new Date().toISOString();

// A push_queue row (mirrors migration 011 columns).
interface PushJob {
  id: string;
  company: string;
  payload: VoucherPayload;
  idempotency_key: string;
  priority: number;
  status: string;
  attempts: number;
  max_attempts: number;
  /** 'web' for the production site, 'preview' for a branch preview (migration 0103). Absent before it is applied. */
  source?: string | null;
}

/* Batch 0.2 (3-Nov-2026). A branch preview of the web app uses the LIVE database,
   and an Owner can switch writing on for a preview session. Its queue rows carry
   source = 'preview' and must never reach Tally. They are dismissed with a
   reason rather than released back to pending: a released row would be claimed
   again on every tick, forever. A row with no source (the column does not exist
   until 0103 is applied) is a normal job. */
export const PREVIEW_DISMISS_REASON =
  "Queued from a preview build, so it was not sent to Tally. Queue it again from the live site if it is real.";

export function partitionPreviewJobs<T extends { source?: string | null }>(jobs: T[]): { run: T[]; preview: T[] } {
  const run: T[] = [], preview: T[] = [];
  for (const j of jobs) (String(j.source ?? "").toLowerCase() === "preview" ? preview : run).push(j);
  return { run, preview };
}

export async function dismissPreviewJobs(c: { from: (t: string) => any }, jobs: { id: string }[]): Promise<void> {
  if (jobs.length === 0) return;
  await c.from("push_queue")
    .update({ status: "dismissed", last_error: PREVIEW_DISMISS_REASON, claimed_by: null, claimed_at: null, lease_until: null })
    .in("id", jobs.map((j) => j.id));
}

// ── Runtime state (exposed via GET /api/push-agent/status) ───────────────────────
interface ResultLogEntry { id: string; idempotency_key: string; status: string; error?: string; at: string; }
const state = {
  enabled: false,
  started: false,
  lastTick: null as string | null,
  tallyHealthy: false,
  claimedCount: 0,
  last10Results: [] as ResultLogEntry[],
  queueStats: { pending: 0, pushing: 0, failed: 0 } as Record<string, number>,
  /* WHEN those counts were last read out of Supabase — null until they have
     been, which is not the same fact as "all three are zero".

     Measured 15-Sep-2026 with the local server stopped: the agent window's
     Queue tile read "0 · nothing waiting" while the queue depth was simply
     unknown. Three separate paths reach that zero — the agent never starts
     (no service key, so `tick()` returns on `!client` and these counters stay
     at their initial value forever), the first tick has not completed yet, or
     the Supabase read inside refreshQueueStats failed. A queue reported as
     empty is a queue nobody goes to look at, which is the whole failure the
     tile exists to prevent. */
  queueStatsAt: null as string | null,
};

function record(id: string, idempotency_key: string, status: string, error?: string) {
  state.last10Results.unshift({ id, idempotency_key, status, error, at: nowIso() });
  if (state.last10Results.length > 10) state.last10Results.length = 10;
}

let client: SupabaseClient | null = null;
let tallyUrl = "http://localhost:9000";
let tickRunning = false;
let timers: NodeJS.Timeout[] = [];
// When the queue is idle we still refresh the Tally-health indicator, but only
// every Nth tick (not every tick) so we don't ping Tally every 4s and collide
// with active pull-syncs (which would time out and spam errors).
let ticksSinceHealth = 0;
const HEALTH_REFRESH_TICKS = 8; // ~32s at POLL_MS=4000 when idle

/** Expose the service-role Supabase client for use in server routes (e.g. /requeue). */
export function getAgentClient() { return client; }

// ── Tally health (reuses the frozen tally.ts health envelope) ────────────────────
async function isTallyHealthy(): Promise<boolean> {
  // A pull-sync in flight already proves Tally is up — don't add a competing ping.
  if (isTallyBusy() || isPushHeld()) return true;
  try {
    // Background: if a push takes the hold between the check above and the ping, the ping waits for it instead of landing beside it.
    await runAsBackground(() => tallyPost(tallyUrl, HEALTH_XML, 3_000));
    return true;
  } catch {
    return false;
  }
}

/** Refresh live queue depth counters from Supabase (called at end of each tick). */
async function refreshQueueStats(): Promise<void> {
  if (!client) return;
  const { data, error } = await client
    .from("push_queue")
    .select("status")
    .in("status", ["pending", "pushing", "failed"]);
  /* A failed read used to land here as `data == null` and be counted as three
     zeros — "the queue is empty" from a query that never answered. Leave the
     last known counts and their timestamp alone instead, so the window shows
     an age rather than a fiction. */
  if (error || !data) {
    if (error) console.warn(`[pushAgent] queue-stat read failed: ${error.message}`);
    return;
  }
  const counts: Record<string, number> = { pending: 0, pushing: 0, failed: 0 };
  for (const row of data) counts[row.status] = (counts[row.status] ?? 0) + 1;
  state.queueStats = counts;
  state.queueStatsAt = nowIso();
}

/** Write a permanent push resolution record to push_sync_log (succeeds or final-fail only). */
async function writePushLog(job: PushJob, status: "succeeded" | "failed", result: PushResult | null, resolvedAt: string): Promise<void> {
  if (!client) return;
  try {
    const payload = job.payload as VoucherPayload;
    await client.from("push_sync_log").insert({
      push_queue_id: job.id,
      company: job.company,
      idempotency_key: job.idempotency_key,
      voucher_type: payload.voucherType ?? null,
      party: payload.partyLedgerName ?? null,
      date: payload.date ?? null,
      status,
      tally_vch_id: result?.lastVoucherId ?? null,
      attempts: job.attempts,
      last_error: result?.lineErrors?.[0] ?? null,
      line_errors: result?.lineErrors?.length ? result.lineErrors : null,
      resolved_at: resolvedAt,
    });
  } catch (e: any) {
    console.warn(`[pushAgent] push_sync_log write failed: ${e.message}`);
    // Non-fatal — push_queue row is the source of truth.
  }
}

/** Every mirror voucher whose `column` is one of `values`; empty when the mirror could not be read in full. */
export async function mirrorRowsIn(sb: any, cols: string, column: string, values: string[]): Promise<any[]> {
  try {
    return await readAllPages((from, to) => sb.from("tally_vouchers").select(cols).in(column, values).order("guid", { ascending: true }).range(from, to));
  } catch (e: any) {
    console.error(`[pushAgent] reconcile: ${e?.message ?? e}`);
    return [];
  }
}

/** Look up an already-created voucher in the pulled-voucher mirror by reference. */
async function findInMirror(idempotencyKey: string): Promise<{ guid: string } | null> {
  if (!client) return null;
  const { data, error } = await client
    .from("tally_vouchers")
    .select("guid")
    .eq("reference", idempotencyKey)
    .limit(1);
  if (error || !data || data.length === 0) return null;
  return { guid: data[0].guid as string };
}

// ── Main tick ─────────────────────────────────────────────────────────────────--
async function tick(): Promise<void> {
  if (tickRunning || !client) return;
  tickRunning = true;
  try {
    state.lastTick = nowIso();

    // Claim FIRST (cheap Supabase call). No point pinging Tally — and colliding
    // with an in-progress pull-sync — when there's nothing to push.
    const { data: jobs, error } = await client.rpc("claim_push_jobs", {
      p_agent: AGENT_ID,
      p_limit: BATCH,
      p_lease_seconds: LEASE_SEC,
    });
    if (error) {
      console.error(`[pushAgent] claim failed: ${error.message}`);
      return;
    }

    const { run: claimed, preview: previewJobs } = partitionPreviewJobs((jobs ?? []) as PushJob[]);
    if (previewJobs.length) {
      try { await dismissPreviewJobs(client, previewJobs); }
      catch (e: any) { console.warn(`[pushAgent] could not dismiss ${previewJobs.length} preview job(s): ${e?.message || e}`); }
    }
    state.claimedCount = claimed.length;

    if (claimed.length === 0) {
      // Idle: refresh the Tally-health indicator only occasionally, not every tick.
      if (++ticksSinceHealth >= HEALTH_REFRESH_TICKS) {
        ticksSinceHealth = 0;
        state.tallyHealthy = await isTallyHealthy();
      }
      await refreshQueueStats();
      return;
    }

    // We have work — but if a pull-sync is hammering Tally's single-threaded
    // port, defer: release the claim and retry next tick once the sync is done.
    if (isTallyBusy()) {
      await releaseClaims(claimed);
      return;
    }

    // Verify Tally is up before pushing.
    ticksSinceHealth = 0;
    const healthy = await isTallyHealthy();
    state.tallyHealthy = healthy;
    if (!healthy) {
      // Tally down: release the claim immediately so the next tick retries
      // (instead of holding the lease for LEASE_SEC).
      await releaseClaims(claimed);
      return;
    }

    // SEQUENTIAL — never parallel to one company (Tally is single-threaded per company).
    for (let i = 0; i < claimed.length; i++) {
      // TALLY-6: busy was only checked once, above. A pull that starts mid-batch
      // would otherwise make every remaining voucher wait out its own timeout.
      if (i > 0 && isTallyBusy()) { await releaseClaims(claimed.slice(i)); break; }
      await processJob(claimed[i]);
    }
    await refreshQueueStats();
  } finally {
    tickRunning = false;
  }
}

/** Return claimed-but-unprocessed rows to `pending` so they retry on the next tick. */
async function releaseClaims(jobs: PushJob[]): Promise<void> {
  if (!client || jobs.length === 0) return;
  try {
    await client.from("push_queue")
      .update({ status: "pending", claimed_by: null, claimed_at: null, lease_until: null })
      .in("id", jobs.map((j) => j.id));
  } catch (e: any) {
    console.warn(`[pushAgent] releaseClaims failed (watchdog will reclaim): ${e?.message || e}`);
  }
}

async function processJob(job: PushJob): Promise<void> {
  if (!client) return;
  const newAttempts = job.attempts + 1;

  // Idempotency guard for retried jobs: if Tally already created this voucher on a prior
  // attempt (and the pull sync has mirrored it), succeed WITHOUT re-pushing. This closes
  // the lease-watchdog re-queue race. NOTE: bounded by pull-sync freshness — a voucher
  // created since the last pull may not yet be in the mirror (see reconcile + docs).
  if (job.attempts > 0) {
    const existing = await findInMirror(job.idempotency_key);
    if (existing) {
      await client.from("push_queue").update({
        status: "succeeded",
        tally_vch_id: existing.guid,
        last_error: "reconciled from mirror (pre-push)",
        pushed_at: nowIso(),
      }).eq("id", job.id);
      record(job.id, job.idempotency_key, "succeeded");
      return;
    }
  }

  await client.from("push_queue").update({ status: "pushing", attempts: newAttempts }).eq("id", job.id);

  try {
    // Goes through safePush, NOT pushVoucherToTally directly.
    //
    // This is the one unattended path into Tally, so it is the last place that
    // should skip checks. Calling the builder directly meant no master
    // resolution, no preflight, and — worst — no read-back: Tally answers
    // CREATED=1 to several kinds of wrong voucher (a ledger name off by one
    // space drops an entire posting, a wrong unit voids quantity and rate), so
    // a job could be marked "succeeded" while the voucher landed incomplete.
    //
    // A payload carrying `remoteId` also becomes correctable later; one without
    // it can only ever be created. The queue's idempotency key is the natural
    // identity, so use it when the producer didn't supply one.
    const payload = job.payload.remoteId
      ? job.payload
      : { ...job.payload, remoteId: job.idempotency_key };

    const res = await safePush(tallyUrl, job.company, payload);
    /* The fallback only runs when safePush refused BEFORE reaching Tally — a
       guard rejection — so nothing was created, altered or deleted. Attributing
       the outcome to `created` alone would be a guess about which action it
       was; all three stay zero, which is what actually happened. */
    const result: PushResult = res.pushResult ?? {
      success: res.ok, created: 0, altered: 0, deleted: 0, exceptions: 0, errors: res.ok ? 0 : 1,
      lastVoucherId: res.voucherId, lineErrors: res.errors, rawResponse: res.responseXml ?? "",
    };

    if (res.ok) {
      const resolvedAt = nowIso();
      await client.from("push_queue").update({
        status: "succeeded",
        tally_vch_id: res.voucherId,
        // Keep the evidence: the exact XML sent and Tally's verbatim reply are
        // the only useful things to look at when a voucher lands wrong.
        result: {
          ...result,
          verified: true,
          warnings: res.warnings,
          requestXml: res.requestXml,
          responseXml: res.responseXml,
        } as unknown as Record<string, unknown>,
        pushed_at: resolvedAt,
      }).eq("id", job.id);
      await writePushLog(job, "succeeded", result, resolvedAt);
      record(job.id, job.idempotency_key, "succeeded");
    } else {
      /* ── Never retry a rejection Tally actually ANSWERED ─────────────────
         safePush says it in its own comment — "an exception is structural, and
         a retry risks a duplicate" — and then this line retried anyway, five
         times, with a byte-identical payload. Five identical attempts can only
         produce five identical failures.

         Observed on the live queue: Payment "1867/26-27" (17-Sep, K.W.
         Engineering) and "1853/26-27" (14-Sep, Birdi) each burned all five
         attempts on the same duplicate-number rejection before being dismissed
         hours later; "CHQ-545/26-27" burned three on a party ledger that does
         not exist. A missing ledger does not appear because it was asked for a
         fourth time.

         The rule is about WHERE the failure came from, not which stage:

           safePush RETURNED  → the guard refused, or Tally replied and said no.
                                The same payload gets the same answer. Structural.
           safePush THREW     → no answer at all: socket, timeout, Tally busy.
                                That lands in the catch below and still retries,
                                which is the case retries were built for.

         So the retry budget is spent only on silence, never on a verdict. The
         operator sees the failure on attempt one, while the money is still in
         front of them, instead of finding it dismissed after lunch. */
      const why = res.differences.length
        ? `stored differently from what was sent: ${res.differences.join("; ")}`
        : res.errors.join("; ") || "push failed";
      /* TALLY-7: a read-back difference means the voucher IS in the books. Say so
         on the row, so neither reconcile() nor a requeue can quietly turn it green. */
      await fail(job, job.max_attempts, why, res.differences.length ? withReadBackMismatch(result, res.differences) : result);
    }
  } catch (e: any) {
    if (e instanceof TallyBusyError) {
      /* TALLY-6: a pull took the port mid-batch. This was not a failed attempt, so
         hand the row back with the attempt it had before, and try again shortly. */
      await client.from("push_queue").update({
        status: "pending", attempts: job.attempts, claimed_by: null, claimed_at: null, lease_until: null,
        last_error: "Tally was busy with a sync; will retry",
        not_before: new Date(Date.now() + 15_000).toISOString(),
      }).eq("id", job.id);
      record(job.id, job.idempotency_key, "retry", "Tally busy with a sync");
      return;
    }
    await fail(job, newAttempts, e?.message ?? String(e), null);
  }
}

async function fail(job: PushJob, newAttempts: number, msg: string, result: PushResult | null): Promise<void> {
  if (!client) return;
  if (newAttempts >= job.max_attempts) {
    const resolvedAt = nowIso();
    await client.from("push_queue").update({
      status: "failed",
      last_error: msg,
      result: (result as unknown as Record<string, unknown>) ?? null,
    }).eq("id", job.id);
    const syntheticResult = { ...(result ?? {}), lineErrors: msg ? [msg] : [] } as PushResult;
    await writePushLog(job, "failed", syntheticResult, resolvedAt);
    record(job.id, job.idempotency_key, "failed", msg);
  } else {
    await client.from("push_queue").update({
      status: "pending",
      last_error: msg,
      result: (result as unknown as Record<string, unknown>) ?? null,
      not_before: new Date(Date.now() + backoffMs(newAttempts)).toISOString(),
    }).eq("id", job.id);
    record(job.id, job.idempotency_key, "retry", msg);
  }
}

// ── Lease watchdog — recover rows orphaned by an agent crash ──────────────────────
async function leaseWatchdog(): Promise<void> {
  if (!client) return;
  const { error } = await client
    .from("push_queue")
    .update({ status: "pending", claimed_by: null, claimed_at: null, lease_until: null })
    .in("status", ["claimed", "pushing"])
    .lt("lease_until", nowIso());
  if (error) console.error(`[pushAgent] leaseWatchdog: ${error.message}`);
}

// ── Reconciliation — the subtle anti-duplicate backstop ───────────────────────────
// Covers the window the lease cannot: Tally created the voucher, but the agent crashed
// before writing `succeeded`. We stamped payload.reference = idempotency_key, and the
// pull sync mirrors it into tally_vouchers.reference (migration 012). If a candidate
// row's key is already in the mirror, mark it succeeded WITHOUT re-pushing.
async function reconcile(): Promise<void> {
  if (!client) return;
  const { data, error } = await client
    .from("push_queue")
    .select("id, idempotency_key, company, payload, result")
    /* `dismissed` belongs here. A dismissed row is one a person read and set
       aside — usually Tally's silent duplicate-number refusal — and the whole
       reason that refusal is dangerous is that the voucher MAY be in the books
       under this row's idempotency key. Dropping dismissed rows out of
       reconciliation would mean the one case where the operator has stopped
       looking is also the one case nothing else is looking at. */
    .in("status", ["pending", "pushing", "failed", "dismissed"])
    .gt("attempts", 0)
    .limit(200);
  if (error || !data) {
    if (error) console.error(`[pushAgent] reconcile: ${error.message}`);
    return;
  }
  if (data.length === 0) return;

  type Cand = {
    id: string;
    idempotency_key: string;
    result?: unknown;
    payload?: {
      reference?: string;
      voucherType?: string;
      voucherNumber?: string;
      partyLedgerName?: string;
    } | null;
  };
  /* TALLY-7: a row whose read-back found differences is NOT confirmed by the
     mirror merely holding a voucher with its key or number -- that voucher is
     the one with the wrong stored quantity. Only rows that never reached Tally
     may be flipped without a field comparison. */
  const rows = (data as Cand[]).filter(mayReconcileFromMirror);
  if (rows.length === 0) return;

  /* TWO ways to recognise a voucher Tally already holds, because there are two
     kinds of voucher.
     
     (a) THE HASH. A Payment, Receipt or Contra has no document of its own, so
         `reference` carries the idempotency key, the pull sync mirrors it
         (migration 012), and finding it here means Tally created the voucher
         before the agent crashed. Unchanged.
     
     (b) THE DOCUMENT NUMBER. A Purchase's `<REFERENCE>` is the SUPPLIER's
         invoice number — accounting data a person reads in Tally and a later
         payment cites with Agst Ref. Stamping the hash over it put 64 hex
         characters on PARTY 114 CYCLES bill 564 (push_queue 70907168, observed
         15-Sep-2026) and destroyed the supplier's own dating with it. Rule 5 on
         the web side now fills only an EMPTY reference — so these rows are no
         longer findable by hash, and this is the half that replaces it:
         ask the mirror whether that supplier's bill already exists.
     
     That is a BETTER question than the hash, not a weaker one. The hash matches
     one particular attempt; the voucher number matches the bill however it got
     into the books — including typed straight into Tally by hand, which the
     hash could never see. It is the same question
     `engine/purchase/alreadyInTally.ts` asks on the web side, deliberately. */
  const keys = rows.map((r) => r.idempotency_key);
  const numbered = rows.filter(
    (r) => r.payload?.voucherNumber && r.payload.reference !== r.idempotency_key,
  );

  /* In pages (audit 22-Dec item 2): a number like "1" is on many vouchers, and a match cut off at 1,000 would look like "not in the books".
     A read that fails matches nothing, as before. */
  const [byRef, byNumber] = await Promise.all([
    mirrorRowsIn(client, "guid, reference", "reference", keys),
    numbered.length
      ? mirrorRowsIn(client, "guid, voucher_number, voucher_type, party_ledger_name, is_cancelled", "voucher_number", numbered.map((r) => r.payload!.voucherNumber!))
      : Promise.resolve([] as any[]),
  ]);

  const mirrorMap = new Map<string, string>(); // idempotency_key → guid
  for (const m of byRef as Array<{ guid: string; reference: string }>) {
    if (m.reference) mirrorMap.set(m.reference, m.guid);
  }

  /* Matched on TYPE + NUMBER + PARTY together. Number alone is not enough:
     suppliers number their own bills, so "564" is exactly the kind of number
     several of them issue in the same year. A cancelled voucher is not a
     booking — it is the absence of one — so it must not stop a re-push. */
  const docMap = new Map<string, string>(); // `${type}|${number}|${party}` → guid
  const docKey = (t: string, n: string, p: string) =>
    `${t.trim().toUpperCase()}|${n.trim().toUpperCase()}|${p.trim().toUpperCase()}`;
  for (const m of byNumber as Array<{
    guid: string; voucher_number: string | null; voucher_type: string | null;
    party_ledger_name: string | null; is_cancelled: boolean | null;
  }>) {
    if (m.is_cancelled) continue;
    if (!m.voucher_number || !m.voucher_type || !m.party_ledger_name) continue;
    docMap.set(docKey(m.voucher_type, m.voucher_number, m.party_ledger_name), m.guid);
  }

  for (const cand of rows) {
    const p = cand.payload;
    const guid =
      mirrorMap.get(cand.idempotency_key) ??
      (p?.voucherType && p.voucherNumber && p.partyLedgerName
        ? docMap.get(docKey(p.voucherType, p.voucherNumber, p.partyLedgerName))
        : undefined);
    if (guid) {
      await client.from("push_queue").update({
        status: "succeeded",
        tally_vch_id: guid,
        last_error: "reconciled from mirror",
        pushed_at: nowIso(),
      }).eq("id", cand.id);
      record(cand.id, cand.idempotency_key, "succeeded");
      console.log(`[pushAgent] reconciled ${cand.idempotency_key} → ${guid} (no re-push)`);
    }
  }
}

// ── Lifecycle ─────────────────────────────────────────────────────────────────--
export function startPushAgent(opts: { tallyUrl: string }): void {
  if (state.started) return;
  tallyUrl = opts.tallyUrl || tallyUrl;

  /* A COPY OF THE COMPANY MUST NEVER DRAIN THE SHARED QUEUE.
     `push_queue` is one table serving both machines. If the agent runs here
     while this Tally holds a duplicate, it claims real jobs and books them into
     the COPY — where they are lost — while the queue row reads "succeeded" and
     the web app reports the invoice as pushed. Nothing anywhere would say the
     voucher never reached the real books. */
  if (refuseSharedWrite("Push-queue draining")) return;

  const url = process.env.SUPABASE_URL || "https://vmkytsytxlofjyeotmgb.supabase.co";
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) {
    console.warn("[pushAgent] Missing SUPABASE_URL/SUPABASE_SERVICE_KEY — push agent disabled");
    return;
  }

  try {
    client = supabaseClient();
    if (!client) return;   // offline, or no service key — see supabaseClient.ts
  } catch (err: any) {
    console.error(`[pushAgent] Failed to init Supabase client: ${err.message}`);
    return;
  }

  state.enabled = true;
  state.started = true;
  console.log(`[pushAgent] started as ${AGENT_ID} → ${tallyUrl}`);

  // Realtime INSERT → immediate drain (low latency). Polling is the real guarantee.
  try {
    client
      .channel("push_queue_inserts")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "push_queue" }, () => { void tick(); })
      .subscribe((status) => console.log(`[pushAgent] realtime: ${status}`));
  } catch (err: any) {
    console.warn(`[pushAgent] realtime subscribe failed (polling fallback active): ${err.message}`);
  }

  timers.push(setInterval(() => { void tick(); }, POLL_MS));
  timers.push(setInterval(() => { void leaseWatchdog(); }, WATCHDOG_MS));
  timers.push(setInterval(() => { void reconcile(); }, RECONCILE_MS));

  void tick(); // drain anything already queued on boot
}

export function stopPushAgent(): void {
  for (const t of timers) clearInterval(t);
  timers = [];
  state.started = false;
}

export function getPushAgentStatus() {
  return {
    enabled: state.enabled,
    agentId: AGENT_ID,
    lastTick: state.lastTick,
    tallyHealthy: state.tallyHealthy,
    claimedCount: state.claimedCount,
    last10Results: state.last10Results,
    queueStats: state.queueStats,
    queueStatsAt: state.queueStatsAt,
  };
}

/** Trigger an immediate drain tick (used by the status window's "Drain Now" button). */
export function drainNow(): void {
  void tick();
}
