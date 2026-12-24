import fs from "node:fs";
import { holdModeOn, requesterFrom } from "./services/pricePullStaging.js";
import path from "node:path";
import "dotenv/config";
import express from "express";
import { requeueRefusal } from "./services/pushVerdict.js";
import { loadAgentAuthConfig, authStartupNotice, installAgentSecurity } from "./services/agentAuth.js";
import { tallyPost, HEALTH_XML } from "./tally.js";
import { convertCompanies } from "./converters/convert.js";
import { SyncOrchestrator } from "./services/syncOrchestrator.js";
import { ChangeDetector } from "./services/changeDetector.js";
import { SupabaseSync } from "./services/supabaseSync.js";
import { RealtimeSync, realtimeSyncStart } from "./services/realtimeSync.js";
import { ChangeWatcher, changeWatcherOn } from "./services/changeWatcher.js";
import { setBeatCounterSource } from "./services/agentBeat.js";
import { pushMirrorOn, setPushMirror, pushMirrorDrain } from "./services/pushMirror.js";
import { DeletionChecker, deletionCheckMode, realDeletionDeps, runDeletionCheck } from "./services/deletionCheck.js";
import { readAlterId, readCounters } from "./services/statusRoutine.js";
import { changedSinceCheaply } from "./services/changedCatchUp.js";
import { startPushAgent, stopPushAgent, getPushAgentStatus, drainNow, getAgentClient } from "./services/pushAgent.js";
import { beginTallyWork, endTallyWork, isTallyBusy, isPushHeld, runAsBackground } from "./services/tallyBusy.js";
/** A pull sync or a push holds Tally: a READ route answers "busy" instead of waiting its turn (push routes still queue). */
const tallyOccupied = (): boolean => isTallyBusy() || isPushHeld();
import { startRefreshListener } from "./services/refreshListener.js";
import { startReportRunner } from "./services/reportRunner.js";
import { startNightlySync } from "./services/nightlySync.js";
import { startScheduledSyncs, noteDaybookSync } from "./services/scheduledSyncs.js";
import { startHousekeeping } from "./services/housekeeping.js";
import { announceRole, tallyRole } from "./services/tallyRole.js";
import { primaryModeOn } from "./services/primaryMode.js";
import { startPrimaryMode, type PrimaryHandle } from "./services/primaryRunner.js";
import { startOfficeProvisioning } from "./services/officeProvision.js";
import { PreflightReporter, runPreflightLines } from "./services/primaryPreflight.js";
import { buildPrimarySummary } from "./services/primarySummary.js";
import { agentMachineId, supabaseClient as dbClient } from "./services/supabaseClient.js";
import { filedThroughOn } from "./services/pushGuard.js";
import { checkDebugXml } from "./services/debugGuard.js";
import { isOffline, offlineReason } from "./services/supabaseClient.js";
import { buildMirrorPanel, configCompanyKey } from "./services/mirrorPanel.js";
import { DEFAULT_TALLY_COMPANY, tallyCompany } from "./config/company.js";
import { vouchersOnDay } from "./services/localSession.js";
import { safePush } from "./services/safePush.js";
import type { VoucherPayload } from "./types.js";
import { planBankRows, pushBankPlan, type BankPlan } from "./services/bankToReceipts.js";
import type { ExtractedBankRow } from "./services/extraction.js";
import { loadMasters } from "./services/tallyMasters.js";
import { fetchPriceList } from "./services/tallyPriceList.js";
import { fetchGstRates } from "./services/tallyGstRates.js";
import { startPriceGstDailySync } from "./services/priceGstDailySync.js";
import { startCashBuyerBackfill } from "./services/cashBuyerBackfill.js";

import {
  startFileTransferSync, pushFileToWeb, listRecentTransfers,
  startWatchFolder, watchFolderStatus,
} from "./services/fileTransferSync.js";
import type { SyncPlan } from "./types.js";
import { refreshProgressWriter } from "./services/refreshProgress.js";

const app = express();
const PORT = parseInt(process.env.PORT || "3100", 10);
const TALLY = process.env.TALLY_URL || "http://localhost:9000";

// Singletons
const changeDetector = new ChangeDetector();
const orchestrator = new SyncOrchestrator(TALLY, changeDetector);
const supabaseSync = new SupabaseSync();
const realtime = new RealtimeSync(TALLY, orchestrator, supabaseSync);

// Duplicate sync lock
const activeSyncs = new Map<string, Promise<any>>();

/**
 * This process can write to the books, so it does not accept requests from any
 * origin a browser happens to be on. Allowed: the Electron renderer (no Origin
 * header at all), anything on localhost, and the deployed dashboard. The origin
 * allowlist (AGENT_ALLOWED_ORIGINS, legacy ALLOWED_ORIGINS) and the bearer-token
 * route auth (AGENT_API_TOKEN) live in services/agentAuth.ts (#98).
 */
const authCfg = loadAgentAuthConfig();
const authNotice = authStartupNotice(authCfg);
(authNotice.level === "warn" ? console.warn : console.log)(authNotice.text);

installAgentSecurity(app, authCfg);
app.use(express.json({ limit: "100mb" }));
/* Every route handler is background work as far as Tally is concerned (dummy run, 1-Dec-2026): its Tally requests wait while a push holds Tally and
   a push waits for the one on the wire (tallyBusy.ts). A handler that pushes goes through safePush, which takes the hold itself and keeps its own
   pass. Classification of every other caller of tallyPost: evidence/P2.1.md, "Who reaches Tally". */
app.use((_req, _res, next) => { runAsBackground(() => next()); });

// ── Request logging ───────────────────────────────────────────────────────────
// One line per request, emitted on "finish" so it carries the real status code
// and elapsed time. Goes through console.log (below) so it lands in logBuffer —
// same stream the root log viewer and AgentStatus.tsx's Logs panel already read,
// no second logging path.
app.use((req, res, next) => {
  const start = Date.now();
  const company = req.body?.company;
  res.on("finish", () => {
    const elapsed = Date.now() - start;
    console.log(`[REQ] ${req.method} ${req.path}${company ? ` company=${company}` : ""} status=${res.statusCode} ${elapsed}ms`);
  });
  next();
});

// ── Log buffer + SSE streaming ────────────────────────────────────────────────
const logBuffer: string[] = [];
const MAX_LOGS = 500;
const TRIM_AT = 600; // trim back to MAX in a single splice once we exceed this
let lastRawXml: { request: string; response: string; timestamp: string; label: string } | null = null;

// Push + amortized trim: instead of an O(n) Array.shift() on EVERY log line once at
// cap (O(n²) during a chatty sync), let the buffer grow to TRIM_AT then drop the
// oldest 100 in one splice — same "keep ~most-recent MAX lines" behavior, O(1) amortized.
function pushLog(line: string) {
  logBuffer.push(line);
  if (logBuffer.length >= TRIM_AT) logBuffer.splice(0, logBuffer.length - MAX_LOGS);
}

const originalLog = console.log;
const originalError = console.error;
console.log = (...args: any[]) => {
  const msg = args.join(" ");
  pushLog(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
  originalLog(...args);
};
console.error = (...args: any[]) => {
  const msg = args.join(" ");
  pushLog(`[${new Date().toISOString().slice(11, 19)}] ❌ ${msg}`);
  originalError(...args);
};

// ── Middleware: duplicate sync guard ─────────────────────────────────────────
function syncGuard(req: express.Request, res: express.Response, next: express.NextFunction) {
  const company = req.body?.company;
  if (!company) return res.status(400).json({ success: false, error: "company required" });
  // One lock per company (not per company+path): all /api/tally/* sync routes
  // share Tally's single-threaded XML port, so two different routes for the
  // same company must serialize too, not just two calls to the same route.
  const lockKey = `${company}`;
  if (activeSyncs.has(lockKey)) {
    const origin = req.body?.origin || "manual";
    console.log(`[SYNC] ✗ rejected (already in progress) origin=${origin} company=${company}`);
    return res.status(409).json({ success: false, error: "Sync already in progress for this company" });
  }
  activeSyncs.set(lockKey, Promise.resolve());
  // Mark Tally as busy so health pings skip the (now-saturated) port until done.
  beginTallyWork();
  let released = false;
  const release = () => { if (released) return; released = true; activeSyncs.delete(lockKey); endTallyWork(); };
  res.on("finish", release);
  res.on("close", release);
  // A pull sync (nightly, scheduled, price and GST, a person's Sync now) is background work: its requests give way to a push (tallyBusy.ts).
  runAsBackground(() => next());
}

// ── Root — Live log viewer ─────────────────────────────────────────────────────
app.get("/", (_req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.send(`<!DOCTYPE html><html><head><title>MKCP Tally Proxy</title><meta charset="utf-8">
<style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:Consolas,monospace;background:#0d1117;color:#c9d1d9;padding:20px}
h1{color:#58a6ff;margin-bottom:10px}#logs{background:#161b22;border:1px solid #30363d;border-radius:6px;padding:16px;height:calc(100vh - 100px);overflow-y:auto;font-size:13px;line-height:1.6}
.log-line{margin:2px 0;white-space:pre-wrap}.success{color:#3fb950}.error{color:#f85149}.warn{color:#d29922}</style></head>
<body><h1>🔌 MKCP Tally Proxy → ${TALLY}</h1><div id="logs"></div>
<script>const l=document.getElementById('logs');let last=0,auto=true;l.addEventListener('scroll',()=>{auto=l.scrollHeight-l.scrollTop<=l.clientHeight+50});
setInterval(async()=>{const r=await fetch('/api/tally/logs');const d=await r.json();l.innerHTML=d.map(x=>{let c='log-line';if(x.includes('✓'))c+=' success';else if(x.includes('✗')||x.includes('❌'))c+=' error';else if(x.includes('⚠'))c+=' warn';const e=document.createElement('div');e.textContent=x;return'<div class="'+c+'">'+e.innerHTML+'</div>'}).join('');if(auto)l.scrollTop=l.scrollHeight},500);</script></body></html>`);
});

// ── Utility endpoints ──────────────────────────────────────────────────────────
app.get("/api/tally/logs", (_req, res) => res.json(logBuffer));

app.get("/api/tally/progress", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  let lastIndex = logBuffer.length;
  const interval = setInterval(() => {
    while (lastIndex < logBuffer.length) {
      res.write(`data: ${JSON.stringify(logBuffer[lastIndex])}\n\n`);
      lastIndex++;
    }
  }, 300);
  req.on("close", () => clearInterval(interval));
});

app.get("/api/tally/health", async (_req, res) => {
  // A sync in flight IS proof Tally is reachable. Skip the ping so it doesn't
  // queue behind the sync on Tally's single-threaded port and time out (which
  // would flap the connected indicator and spam errors).
  if (tallyOccupied()) {
    return res.json({ connected: true, tallyUrl: TALLY, busy: true });
  }
  try {
    await tallyPost(TALLY, HEALTH_XML, 10_000);
    res.json({ connected: true, tallyUrl: TALLY });
  } catch (e: any) {
    res.json({ connected: false, error: e.message, tallyUrl: TALLY });
  }
});

app.get("/api/tally/company", async (_req, res) => {
  try {
    const parsed = await tallyPost(TALLY, HEALTH_XML, 10_000);
    const companies = convertCompanies(parsed);
    res.json({ success: true, companies, current: companies[0]?.name ?? null });
  } catch (e: any) {
    res.json({ success: false, error: e.message, companies: [], current: null });
  }
});

// ── Sync endpoints ─────────────────────────────────────────────────────────────
app.post("/api/tally/sync", syncGuard, async (req, res) => {
  const { company, fromDate, toDate, mode = "full", chunkStrategy = "smart", progressIds, selective } = req.body;
  const ac = new AbortController();
  const progress = refreshProgressWriter(progressIds);
  res.on("close", () => { if (!res.writableEnded) ac.abort(); });
  res.setTimeout(0); // No server socket timeout: a finite ceiling destroys the socket mid-sync → res.on("close") → ac.abort() → truncated upload. Per-chunk (orchestrator) + client (postTallySync 2h / browser) timeouts bound it.

  const plan: SyncPlan = {
    company, fromDate: fromDate ?? "", toDate: toDate ?? "",
    mode, chunkStrategy, signal: ac.signal, selective: selective === true,
  };

  try {
    const result = await orchestrator.syncAll(plan, (p) => {
      console.log(`[SYNC] ${p.phase} ${p.step}/${p.totalSteps}: ${p.detail}`);
      progress.onProgress(p);
    });
    await progress.flush();
    /* Mark the day-book clock for this path too (it only was for /sync-daybook), so the server-side scheduler stands down for half its interval
       after a web "Sync now" instead of pulling the same day from Tally again minutes later (speed pass S3, 28-Nov-2026). Only a pull that
       actually read vouchers counts. */
    if ((result.success || result.saveFailed) && mode !== "masters-only" && toDate) noteDaybookSync(company);   // a failed save still read Tally: no earlier re-read
    realtime.nudge(); // a person pressed Sync: the next tick looks at vouchers and goes back to the fast rate
    if (!res.writableEnded) res.json(result);
  } catch (e: any) {
    if (!res.writableEnded) res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/api/tally/sync-masters", syncGuard, async (req, res) => {
  const { company, origin = "manual" } = req.body;
  const t0 = Date.now();
  console.log(`[SYNC] origin=${origin} company=${company} route=sync-masters`);
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); });
  res.setTimeout(0); // No server socket timeout (see /api/tally/sync) — avoids destroying the socket mid-sync.

  try {
    const result = await orchestrator.syncMastersOnly(company, ac.signal, (p) => {
      console.log(`[MASTERS] ${p.step}/${p.totalSteps}: ${p.detail}`);
    });
    if (!res.writableEnded) res.json(result);
    console.log(`[SYNC] ✓ origin=${origin} company=${company} route=sync-masters items=${result.stats?.stockItems ?? 0} ledgers=${result.stats?.ledgers ?? 0} ${Date.now() - t0}ms`);
  } catch (e: any) {
    if (!res.writableEnded) res.status(500).json({ success: false, error: e.message });
    console.log(`[SYNC] ✗ origin=${origin} company=${company} route=sync-masters error="${e.message}" ${Date.now() - t0}ms`);
  }
});

/**
 * Pull the dealer price list and nothing else.
 *
 * The whole catalogue is one Tally request — 490 items, 1.3 MB, measured at
 * 0.18s against the live company. It is already pulled on every masters run,
 * but a masters run is minutes and a price refresh should not be: the operator
 * wanting today's rates on screen should not have to re-sync the books to get
 * them.
 *
 * Behind `syncGuard` like every other Tally route, because Tally's XML port is
 * single-threaded — a quick request is still a request, and jumping the queue
 * would wedge a sync that is already running.
 *
 * NEVER deletes. `syncPriceList` upserts on (company, item, level, date): a row
 * missing from today's pull means Tally no longer reports that revision, not
 * that the price never existed, and pruning it would silently re-price every
 * backdated voucher that referenced it.
 *
 * `includeGst: true` also pulls `tally_gst_rates` — the SAME `fetchGstRates` +
 * `syncGstRates` calls `syncMastersOnly` makes for GST (syncOrchestrator.ts),
 * reused here rather than duplicated, and just as cheap (~0.06s, see
 * tallyGstRates.ts). Used by the daily price/GST scheduler
 * (priceGstDailySync.ts) and by the web dashboard's price-list refresh command
 * (refreshListener.ts) — the owner asked that a manual price-list refresh also
 * refresh GST. A GST failure is reported (`gstError`) but does not fail the
 * whole request: the price list, which is what most callers came here for,
 * already landed by the time GST is attempted.
 */
app.post("/api/tally/sync-price-list", syncGuard, async (req, res) => {
  const { company, origin = "manual", includeGst = false, requestedBy } = req.body;
  const t0 = Date.now();
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); });
  try {
    const entries = await fetchPriceList(TALLY, company, ac.signal);
    /* An empty pull is not a successful one. The commonest cause is the wrong
       company name or Tally closed, and reporting it as success would leave the
       page showing yesterday's rates with a fresh timestamp on them — worse
       than an error, because it looks settled. */
    if (entries.length === 0) {
      if (!res.writableEnded) res.status(200).json({ success: false, error: "Tally returned no price rows — check the company name and that Tally is open.", count: 0 });
      console.log(`[SYNC] ✗ origin=${origin} company=${company} route=sync-price-list rows=0 ${Date.now() - t0}ms`);
      return;
    }
    /* F11 agent half: in hold mode (MKCP_PRICE_PULL_HOLD=on, default off) the pull waits in staging for an Owner or Checker, with the
       person who asked written at insert; an accepted pull is copied into the list below. Off: straight to the list, as it always was. */
    if (holdModeOn()) {
      const staged = await supabaseSync.stagePriceList(entries, company, origin, requestedBy);
      console.log(`[SYNC] price pull held for a decision origin=${origin} staged=${staged ?? "none"} requester=${requesterFrom(requestedBy) ? "named" : "nobody"}`);
      await supabaseSync.applyAcceptedPulls(company);
    } else {
      await supabaseSync.syncPriceList(entries, company, origin);
    }
    const items = new Set(entries.map((e) => e.itemName)).size;

    let gst: { rows: number } | undefined;
    let gstError: string | undefined;
    if (includeGst && !ac.signal.aborted) {
      try {
        const gstRows = await fetchGstRates(TALLY, company);
        await supabaseSync.syncGstRates(gstRows, company);
        gst = { rows: gstRows.length };
      } catch (e: any) {
        // Does not fail the response — see the doc comment above.
        gstError = e?.message ?? String(e);
        console.error(`[SYNC] ✗ origin=${origin} company=${company} route=sync-price-list gst-error="${gstError}"`);
      }
    }

    if (!res.writableEnded) res.json({ success: true, count: entries.length, items, elapsedMs: Date.now() - t0, gst, gstError });
    console.log(`[SYNC] ✓ origin=${origin} company=${company} route=sync-price-list rows=${entries.length} items=${items}${gst ? ` gstRows=${gst.rows}` : ""} ${Date.now() - t0}ms`);
  } catch (e: any) {
    if (!res.writableEnded) res.status(500).json({ success: false, error: e.message });
    console.log(`[SYNC] ✗ origin=${origin} company=${company} route=sync-price-list error="${e.message}" ${Date.now() - t0}ms`);
  }
});

app.post("/api/tally/sync-daybook", syncGuard, async (req, res) => {
  const { company, fromDate, toDate, chunkMode = "smart", origin = "manual" } = req.body;
  if (!fromDate || !toDate) return res.status(400).json({ success: false, error: "fromDate and toDate required (YYYYMMDD)" });
  if (fromDate.length !== 8 || toDate.length !== 8) return res.status(400).json({ success: false, error: "Invalid date format — expected YYYYMMDD" });

  const t0 = Date.now();
  console.log(`[SYNC] origin=${origin} company=${company} route=sync-daybook range=${fromDate}-${toDate}`);

  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); });
  res.setTimeout(0); // No server socket timeout: a finite ceiling destroys the socket mid-sync → res.on("close") → ac.abort() → truncated upload. Per-chunk (orchestrator) + client (postTallySync 2h / browser) timeouts bound it.

  const strategy: "smart" | "monthly" | "weekly" | "daily" =
    ["smart","monthly","weekly","daily"].includes(chunkMode) ? chunkMode : "smart";

  try {
    const result = await orchestrator.syncVouchersOnly(company, fromDate, toDate, strategy, ac.signal, (p) => {
      console.log(`[DAYBOOK] ${p.step}/${p.totalSteps}: ${p.detail}`);
    });
    if (!res.writableEnded) res.json(result);
    // Mark the clock for EVERY caller — the renderer's scheduler, the nightly
    // job, a person pressing Sync. The server-side scheduler stands down when a
    // window was refreshed recently, so while the Electron window is open the
    // two schedulers cooperate instead of pulling Tally twice as often.
    noteDaybookSync(company);
    realtime.nudge();
    console.log(`[SYNC] ✓ origin=${origin} company=${company} route=sync-daybook vouchers=${result.stats?.vouchers ?? 0} ${Date.now() - t0}ms`);
  } catch (e: any) {
    if (!res.writableEnded) res.status(500).json({ success: false, error: e.message });
    console.log(`[SYNC] ✗ origin=${origin} company=${company} route=sync-daybook error="${e.message}" ${Date.now() - t0}ms`);
  }
});

// Incremental: fetch vouchers edited since a given AlterID watermark (any date),
// so edits to OLD vouchers outside the daybook window still propagate.
app.post("/api/tally/changed-vouchers", syncGuard, async (req, res) => {
  const { company, sinceAlterId } = req.body as { company?: string; sinceAlterId?: number };
  if (!company) return res.status(400).json({ success: false, error: "company required" });
  const since = Number(sinceAlterId) || 0;

  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); });
  res.setTimeout(0); // No server socket timeout: a finite ceiling destroys the socket mid-sync → res.on("close") → ac.abort() → truncated upload. Per-chunk (orchestrator) + client (postTallySync 2h / browser) timeouts bound it.

  try {
    const { converted, asked } = await changedSinceCheaply(since, () => readAlterId(TALLY, company), () => orchestrator.syncChangedVouchers(company, since, ac.signal));
    if (!asked) console.log(`[CHANGED] Tally's voucher counter has not moved past ${since}: the long read is not needed`);
    if (!res.writableEnded) {
      res.json({ success: true, data: converted, stats: { vouchers: converted.tallymessage.length, sinceAlterId: since } });
    }
  } catch (e: any) {
    if (!res.writableEnded) res.status(500).json({ success: false, error: e.message });
  }
});

// ── Supabase sync endpoint ─────────────────────────────────────────────────────
// Masters (items/ledgers) only. Vouchers are deliberately NOT accepted here as
// a routine path: this used to be a pure unguarded upsert with no pruning
// metadata, so if the caller's local copy still held a voucher Tally (and the
// orchestrator's per-day-pruned sync-daybook push) had already deleted, this
// endpoint re-inserted exactly what was just pruned, every cycle. Vouchers now
// only ever reach Supabase via that per-day-pruned path. The `vouchers` field
// is still accepted for backward compatibility with any caller that explicitly
// sends it (graceful no-op otherwise) — as of this fix, pushAll (the only
// caller found repo-wide) no longer sends it.
app.post("/api/supabase/sync", async (req: express.Request, res: express.Response) => {
  const { company, items = [], ledgers = [], vouchers } = req.body;
  if (!company) return res.status(400).json({ success: false, error: "company required" });

  const hasVouchers = Array.isArray(vouchers) && vouchers.length > 0;

  try {
    console.log(`[Supabase] Manual sync initiated: ${items.length} items, ${ledgers.length} ledgers${hasVouchers ? `, ${vouchers.length} vouchers (explicit caller)` : ""}`);
    // Build master messages from frontend data
    const masterMessages = [
      ...items.map((item: any) => ({
        name: item.name,
        guid: item.itemId,
        metadata: { type: "Stock Item" },
        parent: item.group || "Primary",
        /* `gstapplicable` is NOT sent from here, and must not be.
           ────────────────────────────────────────────────────────────────
           It used to be `gstapplicable: item.gstRate ?? 0`, and that is a
           column misalignment, not a value bug. `mapStockItem` writes this
           field straight into `tally_stock_items.gst_applicable`, whose
           meaning is Tally's GSTAPPLICABLE ENUM — "Applicable",
           "Not Applicable", "Undefined". `CanonicalItem.gstRate` is a
           PERCENTAGE. The two sync paths were therefore writing different
           types into one text column: the Tally path (collections.ts fetches
           GSTApplicable → convertStockItems → mapStockItem) wrote
           "Applicable" on 492 rows, while this path wrote "0", "5" and "18"
           on 459 — measured on the live mirror 15-Sep-2026.

           There is no correct value to send instead: the browser's canonical
           item carries no GSTAPPLICABLE enum, because nothing ever fetched
           one into it. Omitting the key leaves `m.gstapplicable` undefined,
           which the Supabase client drops from the upsert, so an existing
           row keeps whatever the authoritative Tally path last wrote rather
           than having it overwritten with a rate.

           The rate itself is not lost: it lives in `tally_gst_rates` (dated,
           both scopes) and in `tally_stock_items.gst_details`, which now
           carries APPLICABLEFROM so it can actually be resolved. Nothing
           reads `gst_applicable` today — the web app's dataset.ts does not
           reference it — which is precisely why this rotted unseen. */
      })),
      ...ledgers.map((ledger: any) => ({
        name: ledger.name,
        guid: ledger.ledgerId,
        metadata: { type: "Ledger" },
        parent: ledger.parent || "Unsorted",
      })),
    ];

    const notSaved: string[] = [];   // a table that did not save does not throw: the caller must hear of it (audit 22-Dec item 1)
    // Sync masters
    if (masterMessages.length > 0) {
      notSaved.push(...((await supabaseSync.syncMasters(masterMessages, company))?.errors ?? []));
    }

    // Vouchers: only if the caller explicitly sent a non-empty array (see
    // route comment above — not exercised by any current caller).
    let voucherCount = 0;
    if (hasVouchers) {
      const voucherMessages = vouchers.map((v: any) => ({
        guid: v.voucherId,
        metadata: { type: "Voucher" },
        vouchertypename: v.voucherType,
        vouchernumber: v.voucherNumber,
        date: v.date,
        partyledgername: v.partyName,
        allledgerentries: v.lines
          .filter((l: any) => l.type === "ledger")
          .map((l: any) => ({
            ledgername: l.name,
            isdeemedpositive: l.isDebit,
            ispartyledger: false,
            amount: l.amount,
          })),
        // BUGFIX (2026-05-19): canonical line type is "inventory", not "stock".
        // Before this fix, every voucher pushed via /api/supabase/sync was stripped
        // of its inventory entries — that's why Delivery Notes and most older
        // vouchers showed up in the web dashboard with no item lines.
        allinventoryentries: v.lines
          .filter((l: any) => l.type === "inventory")
          .map((l: any) => ({
            stockitemname: l.itemId ?? l.name,
            actualqty: l.qtyBase ?? l.qty,
            billedqty: l.qtyBase ?? l.qty,
            rate: l.ratePerBase ?? l.rate,
            amount: l.lineAmount ?? l.amount,
            isdeemedpositive: l.isDebit ?? false,
          })),
      }));
      voucherCount = voucherMessages.length;
      const written = await supabaseSync.syncVouchers(voucherMessages, company);
      if (written?.unsaved) notSaved.push(...written.errors);
    }

    if (notSaved.length > 0) {
      console.error(`[Supabase] Manual sync: not all of it was saved: ${notSaved.join("; ")}`);
      return res.status(500).json({ success: false, error: `Not all of it was saved: ${notSaved.join("; ")}`.slice(0, 500) });
    }
    console.log(`[Supabase] Manual sync completed successfully`);
    res.json({
      success: true,
      message: `Synced ${masterMessages.length} masters${hasVouchers ? ` and ${voucherCount} vouchers` : ""} to Supabase`,
      itemsCount: items.length,
      ledgersCount: ledgers.length,
      vouchersCount: voucherCount,
    });
  } catch (e: any) {
    console.error(`[Supabase] Manual sync failed: ${e.message}`);
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── Supabase config sync (all dashboard-edited data) ────────────────────────────
app.post("/api/supabase/sync-config", async (req: express.Request, res: express.Response) => {
  const {
    company = configCompanyKey(DEFAULT_TALLY_COMPANY),
    discountRules = [],
    orderGroups = [],
    unitOverrides = {},
    rateOverrides = [],
    gstOverrides = {},
    itemCategoryOverrides = {},
    categoryColors = {},
    vendorGroupAssignments = {},
    itemNotes = {},
    callingList = [],
    tallyPriceListImports = {},
    tallyPriceListImportedAt = null,
    voucherOverrides = {},
    appSettings = {},
    orderDraftLines = [],
  } = req.body;

  try {
    console.log(
      `[Supabase] Config sync initiated: ${discountRules.length} rules, ${orderGroups.length} groups, ` +
      `${Object.keys(unitOverrides).length} units, ${rateOverrides.length} rates, ` +
      `${Object.keys(itemCategoryOverrides).length} cat overrides, ${Object.keys(categoryColors).length} colors, ` +
      `${Object.keys(vendorGroupAssignments).length} vendor assignments, ${Object.keys(itemNotes).length} notes, ` +
      `${callingList.length} calling entries, ${Object.keys(tallyPriceListImports).length} tally prices`
    );
    // Sync each table in parallel — Promise.allSettled means one failure doesn't break others.
    // Each entry is labeled so we can report exactly which table failed.
    const syncTasks: Array<{ label: string; promise: Promise<void> }> = [
      // WEB-OWNED tables (web always holds priority) — the desktop must not
      // write these: its writer used the old normalized schema / a stale
      // local snapshot and called deleteOrphans, which would overwrite/
      // delete data the web app just created. Intentionally skipped here so
      // the web remains the single source of truth:
      //   discount_rules, order_groups        — see web migration 0021_discount_order_web_owned.sql
      //   item_category_overrides, category_colors — same feature as discount_rules
      //     (the web dashboard's Discount Rules page — Item Assignments +
      //     Color tabs); missed when the above exclusion was first added,
      //     which meant every scheduled quick-sync silently reverted
      //     whatever the web app had just written. Fixed 2026-08-25.
      //   tally_price_list_imports            — the web dashboard's Price List
      //     page (apiUploadPriceList) is the only current writer; the
      //     desktop's local price-list store has no UI left to populate it,
      //     so it only ever pushed a stale/empty snapshot. Fixed 2026-08-25.
      //   unit_overrides, gst_overrides, rate_overrides, vendor_group_assignments
      //     — same mechanism, found when the operator asked to check the
      //     other tables this bug could hit. None of the four have an
      //     editing UI anywhere in this desktop app (their store setters
      //     have zero callers beyond a one-time boot restore); the web
      //     dashboard's Edit Units / Price List / Vendors pages are the only
      //     real writers. Fixed 2026-08-25.
      { label: "item_notes", promise: Object.keys(itemNotes).length > 0 ? supabaseSync.syncItemNotes(itemNotes, company) : Promise.resolve() },
      { label: "calling_list_entries", promise: callingList.length > 0 ? supabaseSync.syncCallingList(callingList, company) : Promise.resolve() },
      { label: "voucher_overrides", promise: Object.keys(voucherOverrides).length > 0 ? supabaseSync.syncVoucherOverrides(voucherOverrides, company) : Promise.resolve() },
      { label: "app_settings", promise: Object.keys(appSettings).length > 0 ? supabaseSync.syncAppSettings(appSettings, company) : Promise.resolve() },
      //   order_draft_lines — same mechanism as the four above, and the last
      //     one left unguarded. It used to fire unconditionally on the reading
      //     that "an empty array means clear the cloud draft". That reading is
      //     only safe if the desktop can ever produce a NON-empty one, and it
      //     cannot: `orderDraftLines` comes from `useOrderStore.getState().lines`
      //     (useSupabaseConfigSync.ts:87), whose `setLine`/`removeLine` have
      //     zero callers anywhere in the renderer. So the array is always `[]`,
      //     the DELETE branch is the only reachable one, and the upsert below it
      //     is dead code.
      //     Nothing is being lost today — no writer means no rows to lose — but
      //     this is a landmine for the web-app order desk: the moment anything
      //     there writes the table, a scheduled quick-sync would wipe it within
      //     30 minutes, which is exactly the bug fixed for the tables above on
      //     2026-08-25. Guarded now, while it is still harmless.
      { label: "order_draft_lines", promise: orderDraftLines.length > 0 ? supabaseSync.syncOrderDraftLines(orderDraftLines, company) : Promise.resolve() },
    ];

    // Run sync tasks sequentially — firing 14 tasks in parallel overwhelms Supabase's
    // connection pool (~15 slots) causing "TypeError: fetch failed" on the overflow.
    const results: PromiseSettledResult<void>[] = [];
    for (const task of syncTasks) {
      results.push(await Promise.allSettled([task.promise]).then(r => r[0]));
    }

    const errors = results
      .map((r, i) => ({ r, label: syncTasks[i].label }))
      .filter(({ r }) => r.status === "rejected")
      .map(({ r, label }) => `${label}: ${(r as PromiseRejectedResult).reason?.message || String((r as PromiseRejectedResult).reason)}`);

    if (errors.length > 0) {
      // Surface each failing table in the log buffer (console.error → ❌ in the
      // Logs panel) so the exact failure is visible for debugging, not just a count.
      for (const e of errors) console.error(`[Supabase] Config sync error → ${e}`);
    }
    console.log(`[Supabase] Config sync completed (${errors.length} error${errors.length === 1 ? "" : "s"})`);
    res.json({
      success: true,
      message: "Configuration data synced to Supabase",
      // These tables are web-owned and intentionally not written by the
      // desktop (see the syncTasks comment above), so report 0 written
      // regardless of what was received.
      discountRulesCount: 0,
      orderGroupsCount: 0,
      itemCategoryOverridesCount: 0,
      categoryColorsCount: 0,
      tallyPriceListImportsCount: 0,
      unitOverridesCount: 0,
      rateOverridesCount: 0,
      gstOverridesCount: 0,
      vendorGroupAssignmentsCount: 0,
      itemNotesCount: Object.keys(itemNotes).length,
      callingListCount: callingList.length,
      voucherOverridesCount: Object.keys(voucherOverrides).length,
      appSettingsCount: Object.keys(appSettings).length,
      orderDraftLinesCount: orderDraftLines.length,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (e: any) {
    console.error(`[Supabase] Config sync failed: ${e.message}`);
    res.status(500).json({ success: false, error: e.message });
  }
});

const WRITE_PATH_MESSAGE =
  "Raw XML writes are disabled. Every voucher must go through the push_queue → safePush path, " +
  "which resolves master names, runs the preflight guard, serialises access to Tally's " +
  "single-threaded port, then reads the voucher back and diffs it field by field. " +
  "A raw write skips all of that: a bill reference belonging to another party, for example, is " +
  "silently rewritten by Tally from 'Agst Ref' to 'New Ref' — creating a liability instead of " +
  "clearing one — while still reporting created=1. Only the read-back catches it.";

// ── Legacy raw import endpoint ────────────────────────────────────────────────
// Kept as an explicit refusal rather than deleted, so anything still pointing
// here fails loudly and visibly instead of silently losing its voucher.
app.post("/api/tally/import", express.text({ type: "application/xml" }), async (req, res) => {
  const xml = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  console.warn(`[security] refused raw /api/tally/import from ${req.ip} (${xml.length} bytes)`);
  return res.status(410).json({ error: "Endpoint retired.", detail: WRITE_PATH_MESSAGE });
});

/* D-M.248 (file 19): on the single primary (MKCP_PRIMARY_MODE=on) the two doors that put a voucher or arbitrary XML into the live books by hand are
   shut. Everything the live books receive comes through the ERP queue. Off by default: with the mode off these routes are exactly as before. */
const primaryClosed: express.RequestHandler = (_req, res, next) => {
  if (!primaryModeOn()) return next();
  res.status(403).json({ error: "This door is closed on the office PC. Everything that goes into the live books goes through the ERP queue." });
};

// ── Debug endpoints ─────────────────────────────────────────────────────────────
app.post("/api/tally/debug", primaryClosed, async (req, res) => {
  const { company, xml: customXml } = req.body;
  if (!company && !customXml) return res.status(400).json({ error: "company or xml required" });
  if (customXml !== undefined && typeof customXml !== "string") {
    return res.status(400).json({ error: "xml must be a string" });
  }
  // A debug endpoint that accepts arbitrary XML will execute an Import envelope
  // as readily as an Export one. Reads only: allowlist, applied after decoding.
  if (typeof customXml === "string") {
    const verdict = checkDebugXml(customXml);
    if (!verdict.allowed) {
      console.warn(`[security] refused a non-read envelope on /api/tally/debug from ${req.ip}: ${verdict.reason}`);
      return res.status(403).json({ error: "This endpoint is read-only.", detail: WRITE_PATH_MESSAGE });
    }
  }
  try {
    const xml = customXml ?? HEALTH_XML;
    const raw = await tallyPost(TALLY, xml, 60_000, true);
    res.json({ success: true, responseLength: raw.length, responsePreview: raw.slice(0, 3000) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/tally/debug/raw", (_req, res) => {
  res.json(lastRawXml ?? { stored: false });
});

// ── NIC e-Waybill distance proxy ───────────────────────────────────────────────
app.get("/api/distance", async (req, res) => {
  const { from = "700001", to } = req.query as { from?: string; to?: string };
  if (!to || !/^\d{6}$/.test(to)) return res.status(400).json({ error: "Valid 6-digit 'to' pincode required" });
  if (!/^\d{6}$/.test(from)) return res.status(400).json({ error: "Valid 6-digit 'from' pincode required" });
  try {
    const url = `https://ewaybillgst.gov.in/apipre/api/v1.0/Distance/pincode?srcpincode=${from}&dstpincode=${to}`;
    const response = await fetch(url, {
      headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`NIC API ${response.status}`);
    const data = await response.json() as any;
    const distance: number | null = data?.data?.distance ?? data?.distance ?? null;
    console.log(`[DISTANCE] ${from} → ${to}: ${distance} km`);
    res.json({ distance, from, to });
  } catch (e: any) {
    console.error(`[DISTANCE] ${from} → ${to} failed: ${e.message}`);
    res.status(502).json({ error: e.message });
  }
});

/**
 * ── Bind to the LOOPBACK interface, not to every interface ─────────────────
 *
 * `app.listen(PORT)` with no host binds 0.0.0.0 — every interface on the
 * machine. The log line below has said "localhost" since this file was
 * written, but that was display text, not a bind, and nothing else in the
 * server contradicted it.
 *
 * None of these thirty routes authenticates. CORS is the only gate and it is
 * not an access control: it permits requests carrying NO Origin header at all,
 * which is every curl, script and non-browser client. So anyone who could
 * reach TCP 3100 — another machine on the shop LAN, a guest on the same Wi-Fi,
 * a phone — could:
 *
 *   · POST /api/local/push          create, alter, cancel or delete a voucher
 *                                   in the live books
 *   · POST /api/bank/push           book receipts and payments against bills
 *   · POST /api/file-transfer/push  read ANY file on this machine and upload it
 *                                   — including server/.env and the
 *                                   service-role key in it
 *   · POST /api/tally/debug         send arbitrary XML to TallyPrime
 *
 * The listener serves exactly two clients, both on this machine: the Electron
 * renderer, and a browser tab the operator has open. Neither needs the port
 * published to the network.
 *
 * `MKCP_BIND_HOST` exists for the case where a second machine on the LAN
 * genuinely has to reach this agent. Setting it is a deliberate act with the
 * above as its consequence, which is the point.
 */
const BIND_HOST = process.env.MKCP_BIND_HOST || "127.0.0.1";

// ── Start ──────────────────────────────────────────────────────────────────────
let primary: PrimaryHandle | null = null;
let preflightReporter: PreflightReporter | null = null;

/**
 * P2.1: the change watcher (on unless CHANGE_WATCHER=off, default on since 1.5.35, owner, 4-Dec-2026). It reads Tally's voucher counter every 3 s and,
 * when it moves, asks the old mirror (`realtime`) and the ERP mirror loop (`primary`) for one scan each. Both mirrors stand down their blind
 * voucher scans ONLY while the watcher is healthy (`watcherHealthy`: reads work); if reads fail for 5 minutes they go back to their own timed
 * scans, and return to being driven when reads work again. It reads only while something is listening, and stands down while anything else holds Tally.
 */
let watcher: ChangeWatcher | null = null;
let watcherHealthy = false;
function watchedCompany(): string | null {
  return realtime.getStatus().company ?? (primary ? primary.status().company : null);
}
/** Tell both mirrors whether the watcher is healthy. Called when its health changes, and again whenever the primary mode starts (it may start later than the watcher). */
function applyWatcherHealth(): void {
  realtime.setWatched(watcherHealthy);
  primary?.setMirrorWatched(watcherHealthy);
}
function startChangeWatcher(): void {
  if (watcher) return;
  if (!changeWatcherOn()) { console.log("[watcher] CHANGE_WATCHER=off: timed scans, exactly as before"); return; }
  watcher = new ChangeWatcher({
    read: () => readCounters(TALLY, watchedCompany() ?? ""),
    expectName: watchedCompany,
    nudge: (side) => realtime.nudge(side),
    /* Office PC lag (owner, 5-Dec-2026): an ERP mirror pass holds Tally for about 19 s on the real books (a 7 s read of every voucher for the highest AlterID,
       then a 12 s filtered read), and it ran after every voucher saved. The web does not read that mirror until the tally_swap switch is on, so it keeps its
       own 30-minute timer instead. ERP_MIRROR_KICK=on brings the kick back. */
    kickMirror: process.env.ERP_MIRROR_KICK === "on" ? () => primary?.nudgeMirror() : undefined,
    busy: () => isTallyBusy() || isPushHeld() || realtime.isBusy() || !!primary?.isBusy(),
    active: () => watchedCompany() !== null && (realtime.getStatus().running || primary !== null),
    onHealth: (ok) => { watcherHealthy = ok; applyWatcherHealth(); },
  });
  watcher.start();
  realtime.setCounterSource(() => watcher?.status.counters?.vouchers ?? null);   // one Tally read per change (owner, 5-Dec-2026)
  setBeatCounterSource(() => watcher?.status.counters?.vouchers ?? null);   // P2.8: the office PC's beat carries the last counter this watcher read
}
/**
 * P2.7: a pushed voucher shows at once (on unless PUSH_MIRROR_NOW=off, default on since 1.5.35). safePush, after its read-back, writes that one voucher into the old
 * mirror through the sync's own `syncVouchers`, and tells the change watcher so the counter move is not scanned twice. Only for the company the
 * old mirror keeps, and only with a live client: with none, nothing is written and nothing is credited to the watcher.
 */
function startPushMirror(): void {
  if (!pushMirrorOn()) { console.log("[push-mirror] PUSH_MIRROR_NOW=off: a pushed voucher waits for the next scan, exactly as before"); return; }
  /* A voucher's mirror write that is already on the wire gets up to 3 s to finish before the process ends (otherwise the scan brings it in). Registered only
     with the switch on, so with it off nothing about ending the process changes. */
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => { void pushMirrorDrain(3_000).finally(() => process.exit(sig === "SIGINT" ? 130 : 143)); });
  }
  setPushMirror({
    write: (messages, company) => supabaseSync.syncVouchers(messages, company, { afterPush: true }),
    mirrors: (company) => supabaseSync.getClient() !== null && watchedCompany() === company,
    nudge: (at) => watcher?.nudge(at) ?? (() => {}),
  });
}
/** Stop the watcher and hand both mirrors back to their own timers (shutdown, and /api/realtime/stop). */
function stopChangeWatcher(): void {
  watcher?.stop();
  watcher = null;
  realtime.setCounterSource(null);
  setBeatCounterSource(null);
  watcherHealthy = false;
  applyWatcherHealth();
}
process.on("exit", () => { try { watcher?.stop(); } catch { /* the process is ending */ } });


/**
 * P2.2: the deletion check (on unless DELETION_CHECK=off, default on since 1.5.35; DELETION_CHECK=dryrun never prunes). A deletion moves the counter by 2 but Tally cannot name what went, so it is found by comparing Tally's trimmed voucher list with
 * the old mirror's rows (deletionCheck.ts). It runs right after a counter-triggered scan (the realtime scan listener, only while the watcher is
 * healthy), every 5 minutes in office hours, and after the nightly sync; never while anything else holds Tally; one at a time.
 */
let deletion: DeletionChecker | null = null;
function startDeletionCheck(): void {
  if (deletion) return;
  const mode = deletionCheckMode();
  if (mode === "off") { console.log("[deletion] DELETION_CHECK=off: deletions wait for the nightly sync, exactly as before"); return; }
  if (mode === "dryrun") console.log("[deletion] DELETION_CHECK=dryrun: it will find and log what it WOULD remove, and remove nothing");
  const company = () => realtime.getStatus().company;
  /* The one-day read the old mirror already has (syncVouchersOnly, daily): used only when a prune took a row it was not asked to, so that day comes back at once. */
  const rereadDay = async (co: string, day: string) => { const d = day.replace(/-/g, ""); await orchestrator.syncVouchersOnly(co, d, d, "daily"); };
  const deps = realDeletionDeps(TALLY, supabaseSync, company, undefined, rereadDay);
  deletion = new DeletionChecker({
    run: () => runDeletionCheck(deps, undefined, mode),
    /* Held for the whole run, the same flag a push and a person's sync respect: the old mirror scans, the watcher's reads and the push agent wait for it. */
    hold: { begin: beginTallyWork, end: endTallyWork },
    busy: () => isTallyBusy() || isPushHeld() || realtime.isBusy() || !!primary?.isBusy(),
    active: () => company() !== null && realtime.getStatus().running && supabaseSync.getClient() !== null,
  });
  realtime.setScanListener(() => deletion?.request("scan"));
  deletion.start();
}
function stopDeletionCheck(): void {
  realtime.setScanListener(null);
  deletion?.stop();
  deletion = null;
}
process.on("exit", () => { try { deletion?.stop(); } catch { /* the process is ending */ } });

/**
 * D-M.286: the office PC provisions itself (officeProvision.ts) and reports its own preflight (primaryPreflight.ts). Both are OFF on a sandbox and
 * whenever MKCP_PRIMARY_MODE is explicitly off. Nobody types anything on the office PC: if the primary mode is not on yet, the agent proves it is the
 * office PC (the company open in Tally carries the office GUID), writes its own settings into the app's .env, stops the old push agent and starts the
 * primary mode in this process. The machine key is made here once and never leaves the machine.
 */
function startOfficeBoot(): void {
  const readListing = async (): Promise<string> => (await runAsBackground(() => tallyPost(TALLY, HEALTH_XML, 10_000, true))) as string;
  const startReporter = (): void => {
    if (preflightReporter || tallyRole() === "sandbox") return;
    const c = dbClient();
    const machine = agentMachineId();
    const key = (process.env.MKCP_ERP_AGENT_KEY ?? "").trim();
    if (!c || machine === "unnamed-machine" || !key) return;
    preflightReporter = new PreflightReporter({
      run: () => runPreflightLines({ tallyUrl: TALLY, env: process.env, readListing, client: c as any }),
      send: async (args) => { const { error } = await (c as any).rpc("erp_agent_preflight_report", args); if (error) throw new Error(error.message); },
      machine, key, version: process.env.MKCP_APP_VERSION ?? null,
      log: (l) => console.log(`[preflight] ${l}`),
    });
    preflightReporter.start();
  };
  if (primary) { startReporter(); return; }
  if ((process.env.MKCP_PRIMARY_MODE ?? "").trim().toLowerCase() === "off" || tallyRole() === "sandbox") return;
  startOfficeProvisioning({
    env: process.env, userDataDir: (process.env.MKCP_USER_DATA_DIR ?? "").trim() || null,
    hasClient: () => dbClient() !== null, readListing, shouldRun: () => !primary,
    onReady: () => {
      stopPushAgent();                       // the old push agent never runs beside the primary
      primary = startPrimaryMode(TALLY);
      applyWatcherHealth();
      startReporter();
    },
  });
  // a machine whose settings are written but whose mode could not start still reports why
  startReporter();
}
const httpServer = app.listen(PORT, BIND_HOST, () => {
  console.log(`\n✓ MKCP Tally Proxy → http://${BIND_HOST}:${PORT}`);
  if (BIND_HOST !== "127.0.0.1") {
    console.log(`   ⚠ MKCP_BIND_HOST=${BIND_HOST} — this port is reachable from the network`);
    console.log(`     and NONE of its routes require authentication.`);
  }
  console.log(`   Target: ${TALLY}\n`);

  // Remote refresh: web dashboard can trigger a Tally sync via Supabase Realtime.
  // Reads company name from env so it matches whatever the web inserted.
  const company =
    tallyCompany();
  startRefreshListener(PORT, company);

  /* On-demand Tally REPORTS. Reads only, and behind the same single-threaded
     gate as everything else — the first call to Stock Summary in a Tally
     session takes over a minute, which is why it is a tracked job the operator
     can walk away from rather than a request a page waits on. */
  startReportRunner(TALLY);

  // Nightly automatic full-FY sync at 00:00 local (configurable via NIGHTLY_SYNC_*).
  // Say which machine this is before anything writes. Two machines share one
  // Supabase mirror and the company name cannot tell them apart.
  announceRole();
  startNightlySync(PORT, company, { afterRun: () => deletion?.request("nightly") });
  // The recurring quick syncs, which used to run only while the Electron window
  // was open — see scheduledSyncs.ts.
  startScheduledSyncs(PORT, company);
  // Daily price list + GST pull at 18:00 local (configurable via PRICE_GST_SYNC_*).
  startPriceGstDailySync(PORT, company);
  // Cash-bill buyer backfill (CASH-P2): once a day, primary only, READ-ONLY toward
  // Tally — one day per header-only request, stops at the first Tally error.
  startCashBuyerBackfill(TALLY, company);

  // Outbound file hand-off to the web dashboard (fileTransferSync.ts). The inbound XML half was removed (TALLY-26).
  startFileTransferSync();
  startHousekeeping();
  // Outbound half: anything dropped in the watch folder is sent up automatically.
  startWatchFolder(company);
  /* D-M.248: the single-primary mode (queue loop and mirror loop). OFF unless MKCP_PRIMARY_MODE=on; refuses to start, saying why, on any
     missing setting. The database switches live_claims and live_mirror still decide whether any work is handed out. */
  primary = startPrimaryMode(TALLY);
  applyWatcherHealth();
  startOfficeBoot();
  startChangeWatcher();
  startPushMirror();
  startDeletionCheck();
});

httpServer.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    // Port already occupied — log but do NOT crash Electron (we run in the main process)
    console.error(`❌ Port ${PORT} already in use — server did not start. Close any other instance and restart.`);
  } else {
    console.error(`❌ Server error: ${err.message}`);
  }
});

// ── Push-Queue Drain Agent (additive — Prompt 3) ─────────────────────────────────
// Status route for the strip-down status UI (Prompt 4). Always available; reports
// `enabled:false` when the agent isn't running.
/* ── Who is actually answering on this port ───────────────────────────────
 *
 * Port 3100 can be held by a DIFFERENT MK Cycles server: a leftover standalone
 * `node dist/index.js` from an earlier session, or a second copy of the app.
 * When that happens the new app's own server never binds — `EADDRINUSE` is
 * logged to a console nobody reads — and the window talks to the stale one,
 * which may be weeks old and was started with a different environment.
 *
 * Observed 14-Sep-2026: a server from the previous evening held the port. The
 * new build's routes 404'd, the push agent read as disabled because that
 * process had loaded its env before MKCP_TALLY_ROLE was set, and the UI offered
 * advice about a .env file that was already correct. Two wrong readings, one
 * invisible cause.
 *
 * So the renderer can now ask, and compare against the build it knows itself to
 * be. `startedAt` and `pid` are here because those are exactly what turned a
 * puzzle into a one-line diagnosis.
 */
/* Read from the app's package.json at startup rather than baked in, so a
   version bump cannot leave this lying. Falls back to "unknown", never to a
   stale literal — a wrong version here would defeat the whole check. */
const APP_VERSION: string = (() => {
  /* The APP's package.json, not the server's. Ordered most-specific first, and
     a candidate whose `name` is the proxy is rejected outright — `server/` has
     its own package.json and picking it up is exactly the mistake this guards
     against. */
  for (const candidate of [
    /* `resourcesPath` exists only under Electron, which is where this
       server actually runs in production — but it is not on Node's own
       Process type, hence the cast rather than a lie about the shape. */
    path.join((process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? "", "app.asar", "package.json"),
    path.join(process.cwd(), "..", "package.json"),
    path.join(process.cwd(), "package.json"),
  ]) {
    try {
      const raw = fs.readFileSync(candidate, "utf8");
      const pkg = JSON.parse(raw);
      if (pkg?.name === "mkcp-tally-proxy") continue;   // the server's own, not the app's
      if (typeof pkg?.version === "string" && pkg.version) return pkg.version;
    } catch { /* try the next one */ }
  }
  return "unknown";
})();

const SERVER_STARTED_AT = new Date().toISOString();
app.get("/api/whoami", (_req, res) =>
  res.json({
    app: "mkcp-tally-proxy",
    /* APP_VERSION only. `npm_package_version` is whatever npm script happened
       to launch the process — running from server/ it reports the proxy's own
       3.0.0, not the app's, which would make the stale-server check fire on
       every healthy launch. Verified: it did. */
    version: APP_VERSION,
    pid: process.pid,
    startedAt: SERVER_STARTED_AT,
    role: process.env.MKCP_TALLY_ROLE ?? null,
    pushAgentEnabledEnv: (process.env.PUSH_AGENT_ENABLED ?? "").toLowerCase() === "true",
    hasSupabaseKey: !!process.env.SUPABASE_SERVICE_KEY,
  }),
);

/* Deep audit 6-Dec F3: the auto-install probe (electron.js) reads tallyBusy. In primary mode an ERP push holds Tally with withTallyHold
   (isPushHeld) and the old pushAgent claims nothing, so the old answer said "quiet" in the middle of a push and the agent could quit between
   the import and its read-back. A held push or a queue round now counts as busy. */
app.get("/api/push-agent/status", (_req, res) => res.json({ ...getPushAgentStatus(), tallyBusy: isTallyBusy() || isPushHeld() || !!primary?.isBusy() }));
/* A-2 (19-Nov-2026): "was an install asked for from the website?" The Electron side asks every few minutes; the answer is the time of
   the latest request (erp_control 'agent_install_now', migration 0342) or null. A sandbox, an offline machine or an old database
   answers null, and null only ever means "install at night as usual". */
app.get("/api/update/install-request", async (_req, res) => {
  const c = dbClient();
  if (!c) return res.json({ at: null });
  try {
    const { data, error } = await (c as any).rpc("erp_agent_install_request");
    res.json({ at: !error && typeof data === "string" ? data : null });
  } catch { res.json({ at: null }); }
});
app.get("/api/primary/status", (_req, res) => res.json(primary ? primary.status() : { mode: primaryModeOn() ? "on-but-not-running" : "off" }));
/* The agent window's "office computer" card (agent-ui lane). Read-only, behind the same agent auth as every route above; asks nothing of Tally or the
   database. The machine key is never in the answer, only its sha-256 (primarySummary.ts). */
app.get("/api/primary/summary", (_req, res) => res.json(buildPrimarySummary({ env: process.env, tallyUrl: TALLY, primary: primary ? primary.status() : null, preflight: preflightReporter ? preflightReporter.status : null })));

/* ── What the agent can tell you about the mirror, without a browser ──────
 *
 * The web dashboard has sync logs, a data snapshot and a per-voucher push log.
 * This machine — the one actually doing the work — had counters and a console
 * log, so the screen open in the office could say a push had failed but not
 * which voucher, for which party, or why. The operator standing in front of it
 * had to go and open the web app on another device.
 *
 * Read-only, and it never throws: a panel that 500s when Supabase is slow is
 * worse than one that says it could not look. */
app.get("/api/mirror/panel", async (req, res) => {
  const company =
    tallyCompany(String(req.query?.company || ""));
  const limit = Math.min(100, Math.max(5, Number(req.query?.limit ?? 25) || 25));
  try {
    res.json(await buildMirrorPanel(company, limit));
  } catch (e: any) {
    res.json({
      company, offline: true, syncs: [], lastFullSyncAt: null, snapshot: [], pushes: [],
      pushLatency: { count: 0, medianSeconds: null, slowestSeconds: null },
      error: e?.message ?? String(e),
    });
  }
});

// Trigger an immediate drain tick from the status window's "Drain Now" button.
/* ── Bank statement → receipts and payments ────────────────────────────────
 *
 * `bankToReceipts` has been complete for a long time and had no route, so
 * nothing could reach it. This is that route.
 *
 * Deliberately TWO endpoints, not one. Planning reads Tally and decides nothing
 * that anyone has to live with; pushing books real money against real bills. A
 * single "import my statement" call would collapse the step where a person
 * looks at what is about to happen — and the thing they are looking for is the
 * one this cannot get right alone: which party a bank narration refers to.
 *
 * Rows the planner cannot resolve come back carrying a `question` and are never
 * pushed. That is the module's own rule; the routes only expose it.
 */
app.post("/api/bank/plan", async (req, res) => {
  const { company, rows, bankLedger, learnedPayers } = req.body as {
    company?: string;
    rows?: ExtractedBankRow[];
    bankLedger?: string;
    learnedPayers?: Record<string, string>;
  };
  if (!company) return res.status(400).json({ error: "company required" });
  if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: "rows required" });

  // Reading open bills touches Tally's single-threaded port, so it queues
  // behind any sync in flight rather than contending with it.
  if (tallyOccupied()) return res.status(409).json({ error: "Tally is busy with a sync — try again in a moment" });

  try {
    const masters = await loadMasters(TALLY, company);
    const plan = await planBankRows(
      TALLY, company, rows, masters,
      bankLedger || "HDFC BANK",
      learnedPayers ? new Map(Object.entries(learnedPayers)) : undefined,
    );
    res.json({ ok: true, plan });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/bank/push", primaryClosed, async (req, res) => {
  const { company, plan } = req.body as { company?: string; plan?: BankPlan };
  if (!company) return res.status(400).json({ error: "company required" });
  if (!plan || !Array.isArray(plan.rows)) return res.status(400).json({ error: "plan required" });
  if (isTallyBusy()) return res.status(409).json({ error: "Tally is busy with a sync — try again in a moment" });

  /* The plan is echoed back by the caller rather than recomputed here, so what
     a person approved on screen is exactly what is booked. Re-planning would
     re-read open bills, and a bill settled in the seconds between review and
     approval would silently change the allocation out from under them.

     Through the gate: every voucher goes via safePush, which guards, pushes and
     diffs the stored voucher — and the circuit breaker stops a run dead rather
     than hammering a Tally that has started refusing. */
  try {
    /* NOT wrapped in withTally — pushBankPlan calls safePush, which goes
       through the gate itself, and nesting the gate deadlocks. */
    const result = await pushBankPlan(TALLY, company, plan);
    res.json({ ok: true, ...result });
  } catch (e: any) {
    res.status(503).json({ error: e.message });
  }
});

/* ── Local session ────────────────────────────────────────────────────────
 *
 * A full round trip against the Tally on THIS machine, with Supabase out of the
 * picture entirely — see supabaseClient.ts. It is what makes the dummy company
 * useful: every write path the rebuild added can be exercised end to end, and
 * nothing can reach the shared mirror while it is.
 *
 * These routes deliberately do NOT read or write Supabase. The write still goes
 * through `safePush`, so it is guarded, serialised and read back exactly as a
 * queued push would be — testing an easier path than the real one would prove
 * nothing.
 */
app.get("/api/local/status", async (_req, res) => {
  try {
    const companies = convertCompanies(await tallyPost(TALLY, HEALTH_XML, 10_000));
    res.json({
      ok: true,
      role: tallyRole(),
      offline: isOffline(),
      offlineReason: offlineReason(),
      filedThrough: filedThroughOn(),
      company: companies[0]?.name ?? null,
      companies: companies.map((c) => c.name),
      tallyUrl: TALLY,
    });
  } catch (e: any) {
    res.status(503).json({ ok: false, error: `Tally is not answering on ${TALLY}: ${e.message}` });
  }
});

app.get("/api/local/vouchers", async (req, res) => {
  const date = String(req.query.date ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: "date=YYYY-MM-DD required" });
  }
  if (tallyOccupied()) return res.status(409).json({ error: "Tally is busy — try again in a moment" });
  try {
    const company = String(req.query.company ?? "")
      || convertCompanies(await tallyPost(TALLY, HEALTH_XML, 10_000))[0]?.name;
    if (!company) return res.status(503).json({ error: "No company open in Tally" });
    const vouchers = await vouchersOnDay(TALLY, company, date);
    res.json({ ok: true, company, date, count: vouchers.length, vouchers });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/** Ledgers and items, for pickers. Names must match Tally EXACTLY — a
 *  near-miss is dropped silently rather than refused. */
app.get("/api/local/masters", async (req, res) => {
  if (tallyOccupied()) return res.status(409).json({ error: "Tally is busy — try again in a moment" });
  try {
    const company = String(req.query.company ?? "")
      || convertCompanies(await tallyPost(TALLY, HEALTH_XML, 10_000))[0]?.name;
    if (!company) return res.status(503).json({ error: "No company open in Tally" });
    const m = await loadMasters(TALLY, company);
    res.json({
      ok: true,
      company,
      ledgers: [...m.ledgers.values()].map((l) => ({
        name: l.name, parent: l.parent, state: l.state, gstin: l.gstin,
      })),
      items: [...m.items.values()].map((i) => ({
        name: i.name, baseUnit: i.baseUnit, closingRate: i.closingRate, closingStock: i.closingStock,
      })),
      voucherTypes: [...m.voucherTypes],
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Create, alter, cancel or delete one voucher against the local Tally.
 *
 * Through `safePush` — guarded, serialised and read back. The whole point of a
 * dummy session is to exercise the REAL path; a route that posted raw XML would
 * be testing something the app never does.
 */
app.post("/api/local/push", primaryClosed, async (req, res) => {
  const payload = req.body?.payload as VoucherPayload | undefined;
  if (!payload || !payload.voucherType) {
    return res.status(400).json({ error: "payload required" });
  }
  if (isTallyBusy()) return res.status(409).json({ error: "Tally is busy — try again in a moment" });
  try {
    const company = String(req.body?.company ?? "")
      || convertCompanies(await tallyPost(TALLY, HEALTH_XML, 10_000))[0]?.name;
    if (!company) return res.status(503).json({ error: "No company open in Tally" });
    /* NOT wrapped in withTally — safePush goes through the gate itself, and
       nesting the gate deadlocks (the inner call queues behind the outer). */
    const result = await safePush(TALLY, company, payload);
    res.json({
      ok: result.ok,
      stage: result.stage,
      voucherId: result.voucherId,
      errors: result.errors,
      warnings: result.warnings,
      differences: result.differences,
    });
  } catch (e: any) {
    res.status(503).json({ error: e.message });
  }
});

app.post("/api/push-agent/drain", primaryClosed, (_req, res) => {
  drainNow();
  res.json({ ok: true, drainedAt: new Date().toISOString() });
});

// Re-queue a failed push_queue row so it can be retried immediately.
// Only requeues rows with status='failed' — succeeded rows are immutable.
app.post("/api/push-agent/requeue", primaryClosed, async (req: express.Request, res: express.Response) => {
  const { id } = req.body as { id?: string };
  if (!id) return res.status(400).json({ error: "id required" });
  const client = getAgentClient();
  if (!client) return res.status(503).json({ error: "Push agent not running (no Supabase client)" });
  /* TALLY-7: a row whose read-back found Tally storing something different is not
     retried blindly -- the same payload reproduces the same difference. */
  const { data: row } = await client.from("push_queue").select("result").eq("id", id).eq("status", "failed").maybeSingle();
  const refusal = requeueRefusal(row ?? {});
  if (refusal) return res.status(409).json({ error: refusal });
  const { error } = await client
    .from("push_queue")
    .update({ status: "pending", attempts: 0, not_before: new Date().toISOString(), last_error: null })
    .eq("id", id)
    .eq("status", "failed");
  if (error) return res.status(500).json({ error: error.message });
  drainNow();
  res.json({ ok: true });
});

// Start the drain loop only when explicitly enabled, so it can be turned off without
// a code change.
if (process.env.PUSH_AGENT_ENABLED === "true" && !primaryModeOn()) {   // D-M.256 item 7: never beside the single primary
  startPushAgent({ tallyUrl: TALLY });
}

/**
 * Near-real-time pull. It costs time on Tally's single-threaded port (~4s per voucher scan), so before 1.5.36 it was off unless
 * REALTIME_SYNC_ENABLED=true. Owner, 4-Dec-2026: it also starts whenever the change watcher is on (the default since 1.5.35), because the watcher
 * reads only while a mirror listens and its nudges turn the blind 30 s scans into one scan per real change. REALTIME_SYNC_ENABLED=false still
 * keeps it off, and a sandbox copy or an offline machine is never started on the watcher's say-so (realtimeSyncStart).
 */
{
  const rs = realtimeSyncStart();
  if (rs.start) void realtime.start();
  console.log(`[realtime] ${rs.start ? "starting" : "not started"}: ${rs.why}`);
}

/** Something likely changed (a push landed, a person pressed Sync): check vouchers on the next tick and go back to the fast rate. */
app.post("/api/realtime/nudge", (_req, res) => {
  realtime.nudge();
  res.json(realtime.getStatus());
});
app.get("/api/realtime/status", (_req, res) => res.json({ ...realtime.getStatus(), watcher: watcher ? watcher.status : null, deletion: deletion ? deletion.status : null }));

app.post("/api/realtime/start", async (_req, res) => {
  await realtime.start();
  startChangeWatcher();                      // unless CHANGE_WATCHER=off; no-op if already running
  startDeletionCheck();                      // unless DELETION_CHECK=off; no-op if already running
  res.json(realtime.getStatus());
});

app.post("/api/realtime/stop", async (_req, res) => {
  stopDeletionCheck();
  stopChangeWatcher();
  await pushMirrorDrain(3_000);              // P2.7: a pushed voucher's write already on the wire gets a moment to finish (returns at once when none)
  realtime.stop();
  res.json(realtime.getStatus());
});

// ── File transfer (web ↔ desktop) ────────────────────────────────────────────
// Only the outgoing (desktop -> web) direction remains: the inbound XML hand-off
// was removed 19-Oct-2026 (TALLY-26). These routes cover the AgentStatus UI's
// read (status panel) and the push, which needs a local file path picked via a
// native dialog in the renderer first.
app.get("/api/file-transfer/status", async (req, res) => {
  const company = String(req.query.company || process.env.TALLY_COMPANY || "");
  if (!company) return res.status(400).json({ error: "company query param required" });
  /* `ok` travels with the rows: an empty list because there is nothing to
     show and an empty list because Supabase could not be asked are different
     answers, and the window used to render both as "Nothing yet." */
  const { ok, rows, error } = await listRecentTransfers(company);
  res.json({ ok, rows, error, watch: watchFolderStatus() });
});

app.get("/api/file-transfer/watch", (_req, res) => {
  res.json(watchFolderStatus());
});

/** Restart the watcher after the operator picks a different folder — the env
 *  var is updated in-process by electron.js, but chokidar has already bound
 *  to the old path and has to be rebuilt. */
app.post("/api/file-transfer/watch/restart", (req: express.Request, res: express.Response) => {
  const company =
    tallyCompany(String(req.body?.company || ""));
  const result = startWatchFolder(company);
  res.status(result.ok ? 200 : 400).json(result);
});

app.post("/api/file-transfer/push", async (req: express.Request, res: express.Response) => {
  const { company, filePath, note } = req.body as { company?: string; filePath?: string; note?: string };
  if (!company || !filePath) return res.status(400).json({ error: "company and filePath required" });
  try {
    const result = await pushFileToWeb(company, filePath, note || null);
    res.json({ ok: true, id: result.id });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});
