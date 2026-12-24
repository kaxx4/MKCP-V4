import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { readAllPages } from "./readAllPages.js";
import { stagingRow, writePull, applyAccepted } from "./pricePullStaging.js";
import type { PriceListEntry } from "./tallyPriceList.js";
import { recordPricePull } from "./priceChangeLog.js";
import { postgrestInList } from "./postgrestFilter.js";
import ws from "ws";
import { supabaseClient } from "./supabaseClient.js";
import { voucherTotal, newAndEdited, deletedEvents, EVENT_CEILING, type ChangeEventRow, type PriorVoucher } from "./changeEvents.js";
import {
  emitMirrorChanges,
  selectMovedChanges,
  describeSelection,
  summarizeVoucherSync,
  SIGNAL_CEILING,
  type PriorVersions,
  type EntryCounts,
} from "./mirrorSignal.js";
import { diffMasterRows, sumChanged, withFreshnessStamp, mapLimit } from "./masterDiff.js";

/**
 * The shape of a real Tally GUID: hex groups joined by hyphens, at least two groups, long enough that a short coded name cannot pass by accident.
 * The one definition (G1): `hasRealGuid` and the deletion check (P2.2) both use it. A row keyed any other way (`safeGuid`'s "Company|type|date|number|party"
 * fallback, a Day Book row) can never match a voucher list from Tally, so it is never evidence of a deletion.
 */
export function isRealGuidShape(g: unknown): boolean {
  return typeof g === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]+$/i.test(g.trim());
}

/** Length of an entry array as stored or mapped; anything else is 0. */
function entryCount(v: unknown): number {
  return Array.isArray(v) ? v.length : 0;
}

// Polyfill WebSocket for Node.js 20 (Supabase needs it for realtime)
if (typeof globalThis !== 'undefined' && !globalThis.WebSocket) {
  (globalThis as any).WebSocket = ws;
}

/**
 * Normalize Tally XML→JSON entry arrays.
 *
 * Tally's XML→JSON conversion is inconsistent across voucher types:
 *   • Old format / multiple rows: m.allinventoryentries is the array directly
 *   • New format / nested:        m.allinventoryentries.inventoryentries is the array
 *   • Single row (nested):        m.allinventoryentries.inventoryentries is a single object
 *   • Single row (flat):          m.allinventoryentries itself is a single object
 *   • Empty:                       null / undefined
 *
 * This normalizer returns a consistent array so downstream `Array.isArray(...)`
 * checks always succeed and entries actually get pushed to the denormalized
 * tally_voucher_inventory_entries / tally_voucher_ledger_entries tables.
 *
 * NOTE: this lives in the Supabase sync layer — it does NOT modify how Tally
 * XML is parsed, fetched, or imported. The Tally import path is untouched.
 */
/**
 * The one row shape both price-list writers put into `price_list_change_signal`.
 *
 * Exported and pure so the write can be pinned by a test without a Supabase
 * connection — this machine is sandbox-role and may not write. It must stay
 * byte-identical in column set to the file-import writer in MKCP MOB2's
 * `web-dashboard/api/price-list.ts`, or the web side cannot tell which path
 * produced a given row (G1). See `bumpPriceListSignal` for the full account.
 */
export function priceListSignalRow(
  company: string,
  itemCount: number,
  now: Date = new Date(),
): { company: string; updated_at: string; item_count: number } {
  return { company, updated_at: now.toISOString(), item_count: itemCount };
}

/** Normalize a Tally date to ISO YYYY-MM-DD. Accepts "20260401" or "2026-04-01". */
function toIsoDate(raw: any): any {
  if (raw == null) return raw;
  const s = String(raw).trim();
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return s;
}

function normalizeTallyEntries(raw: any, innerKey: string): any[] {
  if (raw == null) return [];
  // Already an array (old format / multiple rows)
  if (Array.isArray(raw)) return raw;
  // Wrapped: { inventoryentries: ... }
  if (typeof raw === "object" && innerKey in raw) {
    const inner = raw[innerKey];
    if (inner == null) return [];
    if (Array.isArray(inner)) return inner;
    if (typeof inner === "object") return [inner]; // single nested entry
    return [];
  }
  // Single entry object passed directly (no wrapper)
  if (typeof raw === "object") return [raw];
  return [];
}

/**
 * The ledger and inventory child rows of ONE mapped voucher: the rows of tally_voucher_ledger_entries and
 * tally_voucher_inventory_entries. One definition, used by the sync below and by the ERP mirror's tally block
 * (erpTallyShape.ts, go-live swap D-1-5.58), so the two can never disagree about a column.
 */
export function voucherChildRows(v: any, company: string): { ledger: any[]; inventory: any[] } {
  const ledger: any[] = [];
  const inventory: any[] = [];
  // Ledger entries
  if (v.ledger_entries && Array.isArray(v.ledger_entries)) {
    for (const le of v.ledger_entries) {
      ledger.push({
        voucher_guid: v.guid,
        company,
        ledger_name: le.ledgername,
        is_debit: le.isdeemedpositive === true,
        is_party_ledger: le.ispartyledger === true,
        amount: le.amount,
        bill_allocations: le.billallocations || null,
        synced_at: new Date().toISOString(),
      });
    }
  }

  // Inventory entries
  if (v.inventory_entries && Array.isArray(v.inventory_entries)) {
    for (const ie of v.inventory_entries) {
      inventory.push({
        voucher_guid: v.guid,
        company,
        stock_item_name: ie.stockitemname,
        actual_qty: ie.actualqty,
        billed_qty: ie.billedqty,
        rate: ie.rate,
        amount: ie.amount,
        is_deemed_positive: ie.isdeemedpositive === true,
        /* The location key (Phase 2.4). Tally carries godown and batch on
           BATCHALLOCATIONS.LIST for every inventory line; this table had
           nowhere to put them, so the mirror could not say where anything
           physically was. `?? null` rather than `?? ""` — a row whose
           allocation Tally did not send must read as "no key", not as an
           empty godown name. */
        godown_name: ie.godownname || null,
        batch_name: ie.batchname || null,
        destination_godown_name: ie.destinationgodownname || null,
        batch_allocations: ie.batchallocations?.length ? ie.batchallocations : null,
        is_split_across_godowns: ie.issplitacrossgodowns === true,
        synced_at: new Date().toISOString(),
      });
    }
  }

  return { ledger, inventory };
}

/**
 * One declared GST rate as a tally_gst_rates row (without synced_at). One definition: the old sync and the ERP masters
 * (services/erpMasters.ts, go-live swap) both build the row here.
 */
export function gstRateRow(
  r: { scope: "item" | "stock_group"; name: string; effectiveFrom: string; gstRate: number; cgst: number; sgst: number; igst: number; taxability: string; parent?: string },
  company: string,
): Record<string, unknown> {
  return {
    company,
    scope: r.scope,
    name: r.name,
    effective_from: r.effectiveFrom,
    gst_rate: r.gstRate,
    cgst_rate: r.cgst,
    sgst_rate: r.sgst,
    igst_rate: r.igst,
    taxability: r.taxability || null,
    parent: r.parent || null,
  };
}

/** How many pre-image reads (100 GUIDs each) run at once. Four keeps a busy Micro database from seeing a burst while cutting six waits to two. */
const PRE_IMAGE_PARALLEL = 4;

/** What one `syncVouchers` call did: the problems it met without throwing (a child-row failure, say), and how many vouchers it left alone. Empty errors: all landed. */
export interface VoucherWriteOutcome {
  errors: string[]; skipped: number;
  /** How many of the vouchers handed in were NOT saved (their lines did not land). A warning in `errors` (a refused prune) is not one. */
  unsaved?: number;
}

export class SupabaseSync {
  private client: SupabaseClient | null;

  constructor() {
    // Service-role key must come from the env — no hardcoded fallback. A
    // literal key used to sit here (and in refreshListener.ts), got committed
    // and pushed to the repo, and must be treated as a rotated/dead credential
    // going forward: even a private repo's git history keeps it, and a
    // service-role key bypasses RLS entirely, so a leaked one is a full-DB
    // read/write credential, not a "speed bump" like the client-side
    // MKC_API_SECRET. Fail closed instead of silently reusing it.
    const url = process.env.SUPABASE_URL || "https://vmkytsytxlofjyeotmgb.supabase.co";
    const key = process.env.SUPABASE_SERVICE_KEY;

    if (!url || !key) {
      console.warn("[Supabase] Missing Supabase credentials — sync disabled");
      this.client = null;
      return;
    }

    try {
      /* Through the one chokepoint, so OFFLINE MODE reaches every writer at
         once. This class is the main one — masters, vouchers, config, and the
         prunes — so a machine holding a duplicate company must not get a live
         client here under any circumstances. See supabaseClient.ts. */
      this.client = supabaseClient({ realtime: { params: { eventsPerSecond: 10 } } });
      if (!this.client) return;
      console.log("[Supabase] Client initialized");
    } catch (err: any) {
      console.error(`[Supabase] Failed to initialize client: ${err.message}`);
      console.error(`[Supabase] WebSocket support: ${typeof WebSocket}`);
      this.client = null;
    }
  }

  /**
   * The client, or null when this process must not touch Supabase.
   *
   * Exposed for readers that need the mirror to answer a question rather than
   * to receive a write — the incremental-sync cursor is the first: "what is the
   * highest AlterID I actually hold" is a question only the mirror can answer,
   * and it is the difference between resuming correctly after a restart and
   * silently skipping everything edited while the agent was down.
   *
   * Null is a normal answer (offline mode, no service key) and every caller
   * must handle it — see services/syncCursor.ts, which reports the degraded
   * cursor rather than pretending it has one.
   */
  getClient(): SupabaseClient | null {
    return this.client;
  }

  /**
   * @param related changes to tables the dataset reads that were written just
   *   before this call as part of the same masters pass (the GST rates, see
   *   syncMastersOnly). `{ changed: undefined }` means "could not tell" and
   *   makes this row's `changed` unknown; omit `related` when nothing else was
   *   written.
   */
  async syncMasters(messages: any[], company: string, related?: { changed?: number }): Promise<{ errors: string[] } | void> {
    if (!this.client) return;
    if (!messages || messages.length === 0) return;

    const t0 = Date.now();
    const errors: string[] = [];

    try {
      const groups = messages
        .filter((m) => m.metadata?.type === "Stock Group")
        .map((m) => this.mapStockGroup(m, company))
        .filter(Boolean);
      const units = messages
        .filter((m) => m.metadata?.type === "Unit")
        .map((m) => this.mapUnit(m, company))
        .filter(Boolean);
      const godowns = messages
        .filter((m) => m.metadata?.type === "Godown")
        .map((m) => this.mapGodown(m, company))
        .filter(Boolean);
      const costCentres = messages
        .filter((m) => m.metadata?.type === "Cost Centre")
        .map((m) => this.mapCostCentre(m, company))
        .filter(Boolean);
      const items = messages
        .filter((m) => m.metadata?.type === "Stock Item")
        .map((m) => this.mapStockItem(m, company))
        .filter(Boolean);
      const ledgers = messages
        .filter((m) => m.metadata?.type === "Ledger")
        .map((m) => this.mapLedger(m, company))
        .filter(Boolean);
      const companies = messages
        .filter((m) => m.metadata?.type === "Company")
        .map((m) => this.mapCompany(m))
        .filter(Boolean);

      /* Write only what differs from the mirror, and count it (see
         masterDiff.ts). Each table reads its own pre-image; a table whose
         read fails is written in full and makes `changed` unknown. The
         company row is always written: its synced_at is what
         resolveSyncCompany orders by, and it is not part of "what changed". */
      const writeChanged = async (table: string, rows: any[]): Promise<number | undefined> => {
        const prior = await this.priorMasterRows(table, company, rows);
        const diff = diffMasterRows(rows, prior);
        // Batch large tables (stock items, ledgers) to avoid exceeding REST payload limits
        await this.batchAndUpsert(table, diff.toWrite);
        return diff.changed;
      };
      const results = await Promise.allSettled([
        writeChanged("tally_stock_groups", groups),
        writeChanged("tally_units", units),
        writeChanged("tally_godowns", godowns),
        writeChanged("tally_cost_centres", costCentres),
        writeChanged("tally_stock_items", items),
        writeChanged("tally_ledgers", ledgers),
        this.upsertBatch("tally_companies", companies, "name").then(() => 0),
      ]);
      const changed = sumChanged([
        ...results.map((r) => (r.status === "fulfilled" ? r.value : undefined)),
        ...(related ? [related.changed] : []),
      ]);

      // Log any failures from Promise.allSettled
      const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      failed.forEach((r) => {
        const msg = `[Supabase] Masters upsert failed: ${r.reason?.message || String(r.reason)}`;
        errors.push(msg);
        console.error(msg);
      });

      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(
        `[Supabase] ✓ Masters synced: ${groups.length} groups, ${units.length} units, ${godowns.length} godowns, ${costCentres.length} cost centres, ${items.length} items, ${ledgers.length} ledgers (${elapsed}s)`
      );

      await this.logSyncHistory(company, "masters", t0, {
        groups: groups.length,
        units: units.length,
        godowns: godowns.length,
        costCentres: costCentres.length,
        items: items.length,
        ledgers: ledgers.length,
        /* Same contract as the voucher row: omitted when unknown, never a
           guessed zero. A masters pass never deletes, so `deleted` is 0. */
        ...(changed !== undefined ? { changed } : {}),
        deleted: 0,
      }, errors.length === 0 ? null : errors);
      return { errors: [...errors] };   // a table that did not save does not throw (the others still save): the caller must hear of it
    } catch (e: any) {
      const msg = `[Supabase] Masters sync error: ${e.message}`;
      console.error(msg);
      await this.logSyncHistory(company, "masters", t0, null, [msg], false);
      throw e;
    }
  }

  async syncVouchers(
    messages: any[],
    company: string,
    meta?: {
      chunkCount?: number; pruneRange?: { from: string; to: string }; pruneDays?: string[];
      /** P2.7, the write right after a push (pushMirror.ts). Writes no tally_sync_history row (a "vouchers" success row makes every client's freshness chip look just-synced
       *  and carries no maxAlterId), and never overwrites a row the mirror already holds with a numeric AlterID (a scan that landed first wins). */
      afterPush?: boolean;
    }
  ): Promise<VoucherWriteOutcome | void> {
    if (!this.client) return;
    // If there are days to prune we must run even with zero pulled vouchers
    // (those days may be empty in Tally now and need their stale rows cleared).
    if ((!messages || messages.length === 0) && !meta?.pruneDays?.length) return;

    const t0 = Date.now();
    const errors: string[] = [];

    try {
      let vouchers = messages
        .filter((m) => m.metadata?.type === "Voucher")
        .map((m) => this.mapVoucher(m, company))
        .filter(Boolean);

      // Per-day prune can clear empty days even with nothing to upsert.
      if (vouchers.length === 0 && !meta?.pruneDays?.length) return;

      /* ── Read the AlterIDs we are about to overwrite ─────────────────────
         This MUST happen before the upsert: the pre-image is the whole point.
         Skipped above the ceiling, where emitMirrorChanges stays silent anyway
         and this would only be a large read to feed a discarded answer. A null
         result means "could not tell" and every voucher is then announced. */
      const prior =
        vouchers.length > 0 && vouchers.length <= SIGNAL_CEILING
          ? await this.priorVoucherState(company, vouchers.map((v: any) => String(v.guid)))
          : null;
      const priorAlterIds: PriorVersions | null = prior?.alterIds ?? null;

      /* P2.7: insert-only after a push. A row that already holds a numeric AlterID was written by a scan (it landed first, after the push's Tally hold was
         released) and is complete: it is left alone. A row with a null AlterID is an earlier provisional write or an un-stamped header and may be written
         again. When the mirror cannot be asked, nothing is written (the scan is the floor). */
      if (meta?.afterPush) {
        if (!prior) return { errors: ["the mirror could not be asked whether a scan already holds this voucher, so nothing was written"], skipped: vouchers.length };
        const held = vouchers.filter((v: any) => typeof prior.alterIds.get(String(v.guid)) === "number");
        if (held.length === vouchers.length) return { errors: [], skipped: held.length };
        if (held.length > 0) vouchers = vouchers.filter((v: any) => typeof prior.alterIds.get(String(v.guid)) !== "number");
      }

      /* Same before/after AlterID comparison the mirror signal already needs,
         reused for two things: which GUIDs are safe to skip re-upserting
         below, and (once `deleted` is known further down) what
         row_counts.changed/deleted/maxAlterId says in tally_sync_history. See
         mirrorSignal.ts. `deleted: 0` here is a placeholder — the real prune
         count is filled in just before logSyncHistory, not used above. */
      const changeSummary = summarizeVoucherSync(
        vouchers.map((v: any) => ({
          guid: String(v.guid),
          alterId: typeof v.alter_id === "number" ? v.alter_id : null,
          ledgerCount: entryCount(v.ledger_entries),
          inventoryCount: entryCount(v.inventory_entries),
        })),
        priorAlterIds,
        0,
        prior?.entries ?? null,
      );
      /* Same AlterID, fewer entries than the mirror holds: a partial Tally
         response, not an edit (see summarizeVoucherSync). The stored row and
         its child entries are kept as they are. */
      const partialGuids = changeSummary.partialGuids;
      if (partialGuids.size > 0) {
        console.warn(
          `[Supabase] ⚠ ${partialGuids.size} voucher(s) came back with fewer entries than the mirror holds at the same AlterID — ` +
          `partial Tally response, keeping the stored entries`
        );
      }

      // Batch vouchers in chunks of 200 (smaller than stock items due to JSONB payload)
      // Rows whose AlterID provably did not move (changeSummary.unchangedGuids)
      // are skipped — every 200-row write chunk is a network round trip, and on
      // a normal pass most of the pulled window is unchanged. This ONLY affects
      // which rows get re-upserted: `vouchers` (the full pulled set) still feeds
      // voucherGuids / the per-day and range orphan prune below unchanged, so
      // deletion authority for the day/range is exactly as strong as before —
      // unchangedGuids never removes anything from that set, only from what
      // gets written back.
      const BATCH_SIZE = 200;
      const vouchersToUpsert =
        changeSummary.unchangedGuids.size > 0
          ? vouchers.filter((v: any) => !changeSummary.unchangedGuids.has(String(v.guid)))
          : vouchers;
      if (meta?.afterPush) {
        /* P2.7: the header write itself is conditional, so a scan that lands between the pre-image read above and this write is never overwritten
           (insert-or-ignore for a new row, update-where-alter_id-is-null for a provisional one). Everything after it (the signal, the change list,
           the lines) is done only for the vouchers whose header write took effect. */
        const took = await this.writeVouchersAfterPush(vouchersToUpsert, prior!.alterIds);
        const asked = vouchers.length;
        vouchers = vouchers.filter((v: any) => took.has(String(v.guid)));
        if (vouchers.length === 0) return { errors: [], skipped: asked };
      } else {
        for (let i = 0; i < vouchersToUpsert.length; i += BATCH_SIZE) {
          const batch = vouchersToUpsert.slice(i, i + BATCH_SIZE);
          await this.upsertVoucherBatch(batch);
        }
      }

      /* H-2: list what is new or edited in Tally, with old and new totals (changeEvents.ts). Only when the before-read worked. */
      if (prior) {
        const before = new Map<string, PriorVoucher>();
        for (const [g, a] of prior.alterIds) before.set(g, { alterId: a, total: prior.totals.get(g) ?? null });
        await this.writeChangeEvents(newAndEdited(company, vouchers, before));
      }

      // Extract and sync denormalized ledger and inventory entries
      const ledgerEntries: any[] = [];
      const inventoryEntries: any[] = [];
      const voucherGuids: Set<string> = new Set();

      /* GUIDs whose child entries are rewritten this pass: every pulled
         voucher except a partial one. `voucherGuids` (below) still holds EVERY
         pulled GUID, because it is what the orphan prune treats as present. */
      const rewriteGuids: Set<string> = new Set();

      for (const v of vouchers) {
        voucherGuids.add(v.guid);
        if (partialGuids.has(String(v.guid))) continue;
        rewriteGuids.add(v.guid);

        const kids = voucherChildRows(v, company);
        for (const r of kids.ledger) ledgerEntries.push(r);
        for (const r of kids.inventory) inventoryEntries.push(r);
      }

      // Replace child rows for these vouchers atomically per chunk (#112): one RPC
      // per 100 vouchers deletes and re-inserts in a single transaction, so a
      // failure cannot leave a voucher with its children deleted and not re-inserted.
      const childFailed: Set<string> = new Set();
      if (rewriteGuids.size > 0) {
        const childRes = await this.replaceVoucherChildren(company, Array.from(rewriteGuids), ledgerEntries, inventoryEntries);
        for (const g of childRes.failedGuids) childFailed.add(String(g));
        if (childRes.failedGuids.length > 0) {
          // The header was upserted above with its new alter_id. Its children did not land,
          // so un-stamp it: the next incremental pass must re-pull it instead of treating it as synced.
          await this.clearHeaderAlterIds(company, childRes.failedGuids);
          const msg = `Voucher children not replaced for ${childRes.failedGuids.length} voucher(s); they will be re-pulled. ${childRes.lastError ?? ""}`.trim();
          console.error(`[Supabase] ${msg}`);
          errors.push(msg);
        }
      }

      /* ── Say WHICH vouchers moved (Phase 4.2) ────────────────────────────
         Emitted AFTER the header upsert AND after the child rows (ledger and
         inventory lines) are written, never before: a client that reacts
         instantly must not be sent looking for a row, or for lines, that have
         not landed. Web live pages patch about 400 ms after a signal and read
         the voucher's ledger lines then, so a signal sent between the header
         and the lines made them patch a voucher with its old lines (audit,
         owner approved the order, 4-Dec-2026). A voucher whose lines could not
         be replaced (`childFailed`, header un-stamped above) is not announced:
         the next pass re-pulls it and announces it then. A partial voucher
         (lines kept as stored) is announced as before. Never throws, and stays
         silent above a ceiling: a full sync rewrites every voucher, and 2,792
         individual hints would cost more than the single reload they were
         meant to replace. A client that misses or ignores all of this does
         exactly what it does today. See services/mirrorSignal.ts. */
      const candidates = vouchers
        .filter((v: any) => !childFailed.has(String(v.guid)))
        .map((v: any) => ({
          table: "tally_vouchers",
          pk: String(v.guid),
          // Upserts, so an existing voucher is an update and a new one an
          // insert, indistinguishable from here, and the client treats both
          // the same way (fetch that row). "update" is the honest label for
          // "this row now differs from what you hold".
          op: "update" as const,
          version: typeof v.alter_id === "number" ? v.alter_id : null,
        }));

      /* Drop the ones whose AlterID did not move since the mirror row we just
         overwrote. A pass re-emitting its whole window was producing 4,918
         signals for 106 vouchers in 24 h (measured 15-Sep-2026); replayed
         against those rows this leaves 115. Nothing is dropped on any weaker
         evidence than "both AlterIDs are numbers and they are equal"; see
         selectMovedChanges. */
      const selection = selectMovedChanges(candidates, priorAlterIds ?? new Map());

      const signal = await emitMirrorChanges(this.client, company, selection.emit);
      if (selection.unchangedAlterId.length > 0 || signal.suppressed || signal.emitted === 0) {
        console.log(
          `[Supabase] mirror signals: ${describeSelection(selection)}` +
          `${priorAlterIds ? "" : " [no pre-image available, nothing deduped]"} → ${signal.note}`
        );
      }

      // Remove vouchers deleted or converted in Tally — but ONLY within the date
      // window that was actually pulled (meta.pruneDays / meta.pruneRange). A
      // daybook/range sync pulls a SUBSET of vouchers, so deleting every GUID not
      // in that subset would wipe the entire history outside the range. Scoping
      // the delete to the pulled days/range makes that pull authoritative only
      // for what it covers and leaves all other dates untouched.
      //
      // The only caller that omits both (a pure upsert, no deletion) is the
      // /api/supabase/sync masters-only route's LEGACY vouchers path — as of the
      // per-day-pruned Delivery Note fix, no current caller sends vouchers there
      // at all (voucher pushes only ever go through the meta.pruneDays path
      // above, from syncOrchestrator). Omitting the meta here used to be exactly
      // how a stale, already-deleted voucher got silently re-inserted every
      // cycle — do not resurrect an unmeta'd voucher push without pruning.
      let deleted = 0;
      let guardRefusals = 0; // #117: prunes the mass-deletion guard refused this run; surfaced in the summary
      let prunedForSignal: any[] | null | undefined; // per-day prune: the orphans read before it, announced once their removal is confirmed (below)
      /* H-2: which vouchers the prune is about to remove, read first; listed as deleted only if the prune removed exactly them. When they
         cannot all be read, nothing is pruned: the next sync of these days does it (audit 22-Dec item 2). */
      const orphans = meta?.pruneDays?.length ? await this.dayOrphans(company, meta.pruneDays, voucherGuids) : null;
      if (orphans === "unread") {
        const msg = `The mirror could not be read in full, so these ${meta!.pruneDays!.length} day(s) were not pruned; nothing was removed.`;
        console.warn(`[Supabase] ⚠ ${msg}`);
        errors.push(msg);
      } else if (meta?.pruneDays?.length) {
        // Per-day prune: each successfully-pulled day is authoritative for itself,
        // so deletions (incl. old Delivery Notes) clear even if other days failed.
        // Empty days are pruned too (their stale rows have no matching pulled GUID) —
        // UNLESS the mass-deletion guard (migration 026) refuses a wide, mostly-
        // empty batch; see deleteVoucherOrphansForDays below.
        const r = await this.deleteVoucherOrphansForDays(company, meta.pruneDays, Array.from(voucherGuids));
        deleted = r.deleted;
        if (orphans && !r.guardTripped && r.deleted > 0 && r.deleted === orphans.length) {
          await this.writeChangeEvents(deletedEvents(company, orphans));
        } else if (r.deleted > 0) {
          console.log(`[Supabase] change list: ${r.deleted} voucher(s) removed but the list could not say which; not listed`);
        }
        if (!r.guardTripped && r.deleted > 0) prunedForSignal = orphans;
        if (r.guardTripped) {
          guardRefusals++;
          const msg = `Mass-deletion guard refused per-day prune across ${meta.pruneDays.length} day(s) — ` +
            `too much of the existing data would have been removed for too little fresh data pulled back. ` +
            `Nothing was deleted; existing vouchers on these days were left untouched.`;
          console.warn(`[Supabase] ⚠ ${msg}`);
          errors.push(msg);
        }
      } else if (meta?.pruneRange?.from && meta?.pruneRange?.to) {
        const r = await this.deleteVoucherOrphansInRange(
          company,
          meta.pruneRange.from,
          meta.pruneRange.to,
          Array.from(voucherGuids)
        );
        deleted = r.deleted;
        if (r.guardTripped) {
          guardRefusals++;
          const msg = `Mass-deletion guard refused range prune for ${meta.pruneRange.from}–${meta.pruneRange.to} — ` +
            `too much of the existing data would have been removed for too little fresh data pulled back. ` +
            `Nothing was deleted; existing vouchers in this range were left untouched.`;
          console.warn(`[Supabase] ⚠ ${msg}`);
          errors.push(msg);
        }
      }
      if (deleted > 0) {
        // Clean up child rows whose parent was just deleted.
        await this.cleanupOrphanEntries(company);
      }
      // Delete signals for the per-day prune, after the rows and their lines are gone (owner, 4-Dec-2026; see signalPrunedVouchers).
      if (prunedForSignal !== undefined) await this.signalPrunedVouchers(company, prunedForSignal, deleted);

      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(
        `[Supabase] ✓ Vouchers synced: ${vouchers.length} vouchers, ${ledgerEntries.length} ledger entries, ${inventoryEntries.length} inventory entries${deleted > 0 ? `, ${deleted} orphan(s) removed` : ""} (${elapsed}s)`
      );

      /* row_counts.changed/deleted/maxAlterId (Phase perf): a history row now
         says WHETHER anything actually moved, not just that a pass completed —
         so a client can skip its whole-dataset reload when changed is 0 rather
         than reloading on every successful no-op sync. `changed` is OMITTED
         (not written, not zero) when the pre-image read failed or was skipped
         above SIGNAL_CEILING — the web side must treat a missing `changed` as
         "unknown, reload to be safe", never as "nothing changed" (see
         summarizeVoucherSync in mirrorSignal.ts). `deleted` is always known —
         it is the real prune count from below, authoritative regardless of
         whether the AlterID pre-image read succeeded. `maxAlterId` is the
         highest AlterID seen among the vouchers pulled this pass, or null when
         none carried one. Documented in the Table Ownership Matrix vault note. */
      if (!meta?.afterPush) await this.logSyncHistory(
        company,
        "vouchers",
        t0,
        {
          vouchers: vouchers.length,
          ledgerEntries: ledgerEntries.length,
          inventoryEntries: inventoryEntries.length,
          ...(changeSummary.changed !== undefined ? { changed: changeSummary.changed } : {}),
          deleted,
          ...(guardRefusals > 0 ? { guard_refused: guardRefusals } : {}),
          ...(partialGuids.size > 0 ? { partial: partialGuids.size } : {}),
          maxAlterId: changeSummary.maxAlterId,
        },
        errors.length === 0 ? null : errors,
        undefined,
        meta?.chunkCount
      );
      return { errors: [...errors], skipped: 0, unsaved: childFailed.size };
    } catch (e: any) {
      const msg = `[Supabase] Vouchers sync error: ${e.message}`;
      console.error(msg);
      if (!meta?.afterPush) await this.logSyncHistory(company, "vouchers", t0, null, [msg], false);
      throw e;
    }
  }

  /**
   * The AlterIDs the mirror holds for these GUIDs, read BEFORE the upsert.
   *
   * This is the source of truth for "what did the last signal announce",
   * not a cache of it: a signal is only ever emitted after a successful upsert
   * (see the emit site), so the AlterID sitting in `tally_vouchers` when this
   * runs is exactly the one the previous signal carried. An in-process map
   * would have said the same thing while the agent stayed up and forgotten it
   * across the restarts that happen several times a day.
   *
   * Cost, measured on this dataset 15-Sep-2026: 2,839 vouchers total, and a
   * normal pass carries a few dozen — two columns for at most SIGNAL_CEILING
   * (300) GUIDs, chunked 100 at a time because `.in()` is a GET and the GUIDs
   * are 36 chars each. That is the same chunk size the child-row deletes below
   * have used against this table without hitting a URL limit.
   *
   * Returns null when it CANNOT answer — a failed read, a missing column, no
   * client. Null is not "nothing changed"; the caller turns it into "announce
   * everything", which is the behaviour that existed before this read did.
   *
   * TRAP: `tally_vouchers` also has a column literally called `version`, and it
   * is 0 on every row (checked 15-Sep-2026, integer, never written by this
   * agent). `mirror_change_signal.version` is `tally_vouchers.alter_id` —
   * verified by join, 100 of 100 matched pairs. Read alter_id, never version.
   */
  private async priorVoucherState(
    company: string,
    guids: string[],
  ): Promise<{ alterIds: PriorVersions; entries: Map<string, EntryCounts>; totals: Map<string, number | null> } | null> {
    if (!this.client) return null;
    const clean = (guids || []).filter((g): g is string => typeof g === "string" && g.length > 0);
    if (clean.length === 0) return { alterIds: new Map(), entries: new Map(), totals: new Map() };

    const held = new Map<string, number | null>();
    /* Entry counts of the stored row, so a partial pull (same AlterID, fewer
       entries) can be told apart from an edit. The inline arrays are written
       in the same pass as the child rows, so their lengths are the child
       counts. Costs the two JSONB columns for at most SIGNAL_CEILING rows; a
       normal "Today" pass is ~20. See summarizeVoucherSync. */
    const entries = new Map<string, EntryCounts>();
    /* H-2: the stored total, so an edit can say old and new (changeEvents.ts). */
    const totals = new Map<string, number | null>();
    const CHUNK = 100;
    const chunks: string[][] = [];
    for (let i = 0; i < clean.length; i += CHUNK) chunks.push(clean.slice(i, i + CHUNK));
    try {
      /* Up to four chunks at once (speed pass S3); a pass over the 300-voucher ceiling was three requests in a row. */
      const pages = await mapLimit(chunks, PRE_IMAGE_PARALLEL, async (chunk) => {
        const { data, error } = await this.withRetry("select prior alter_id", async () => {
          const res = await this.client!
            .from("tally_vouchers")
            .select("guid, alter_id, ledger_entries, inventory_entries")
            .eq("company", company)
            .in("guid", chunk);
          if (res.error && this.isTransient(res.error)) throw res.error;
          return res;
        });
        if (error) throw new Error(error.message);
        return data ?? [];
      });
      for (const data of pages) {
        for (const row of data) {
          /* A row with no alter_id is recorded as null, NOT omitted: "the row
             exists but carries no AlterID" and "there is no row" are different
             facts (G7). Both are emitted, but they are not the same thing and
             the log says which. */
          const a = (row as any).alter_id;
          held.set(String((row as any).guid), typeof a === "number" ? a : null);
          entries.set(String((row as any).guid), {
            ledger: entryCount((row as any).ledger_entries),
            inventory: entryCount((row as any).inventory_entries),
          });
          totals.set(String((row as any).guid), voucherTotal((row as any).ledger_entries));
        }
      }
      return { alterIds: held, entries, totals };
    } catch (e: any) {
      console.warn(`[Supabase] mirror signals: pre-image read failed (${e?.message || e}) — announcing every voucher this pass`);
      return null;
    }
  }

  /**
   * The mirror's current copy of these master rows, keyed by guid, for
   * diffMasterRows. Reads exactly the columns the pass is about to write
   * (minus synced_at), 100 GUIDs per request like priorVoucherState. Null
   * when it cannot answer: the caller then writes every row and reports
   * `changed` as unknown.
   */
  private async priorMasterRows(
    table: string,
    company: string,
    rows: any[],
  ): Promise<Map<string, Record<string, unknown>> | null> {
    if (!this.client) return null;
    if (rows.length === 0) return new Map();
    const cols = new Set<string>(["guid"]);
    for (const r of rows) for (const k of Object.keys(r)) if (k !== "synced_at") cols.add(k);
    const guids = Array.from(new Set(rows.map((r) => String(r.guid)).filter(Boolean)));
    const held = new Map<string, Record<string, unknown>>();
    const CHUNK = 100;
    const chunks: string[][] = [];
    for (let i = 0; i < guids.length; i += CHUNK) chunks.push(guids.slice(i, i + CHUNK));
    try {
      /* Four requests at a time rather than one after another (speed pass S3): 513 stock items were six requests in a row, each waiting for the last. */
      const pages = await mapLimit(chunks, PRE_IMAGE_PARALLEL, async (chunk) => {
        const { data, error } = await this.withRetry(`select prior ${table}`, async () => {
          const res = await this.client!
            .from(table)
            .select(Array.from(cols).join(","))
            .eq("company", company)
            .in("guid", chunk);
          if (res.error && this.isTransient(res.error)) throw res.error;
          return res;
        });
        if (error) throw new Error(error.message);
        return (data ?? []) as unknown as Record<string, unknown>[];
      });
      for (const page of pages) for (const row of page) held.set(String(row.guid), row);
      return held;
    } catch (e: any) {
      console.warn(`[Supabase] masters pre-image for ${table} failed (${e?.message || e}) — writing every row, changed unknown`);
      return null;
    }
  }

  /** A whole company's rows of a small table, keyed by `keyOf`. Null when unreadable. */
  private async priorRowsByKey(
    table: string,
    company: string,
    columns: string,
    keyOf: (r: Record<string, unknown>) => string,
    orderBy: string[],
  ): Promise<Map<string, Record<string, unknown>> | null> {
    if (!this.client) return null;
    try {
      const rows = await readAllPages<Record<string, unknown>>((from, to) => this.withRetry(`select prior ${table}`, async () => {
        let q = this.client!.from(table).select(columns).eq("company", company);
        // A total order, or range paging can skip or repeat rows.
        for (const c of orderBy) q = q.order(c);
        const res = await q.range(from, to);
        if (res.error && this.isTransient(res.error)) throw res.error;
        return res;
      }));
      return new Map(rows.map((row) => [keyOf(row), row] as const));
    } catch (e: any) {
      console.warn(`[Supabase] pre-image for ${table} failed (${e?.message || e}) — changed unknown`);
      return null;
    }
  }

  private async logSyncHistory(
    company: string,
    syncType: "masters" | "vouchers",
    startedAtMs: number,
    rowCounts: any,
    errors: string[] | null = null,
    success: boolean = !errors || errors.length === 0,
    chunkCount?: number
  ): Promise<void> {
    if (!this.client) return;

    try {
      const startedAt = new Date(startedAtMs).toISOString();
      const completedAt = new Date().toISOString();

      await this.withRetry("insert tally_sync_history", async () => {
        const { error } = await this.client!.from("tally_sync_history").insert({
          company,
          sync_type: syncType,
          started_at: startedAt,
          completed_at: completedAt,
          row_counts: rowCounts,
          errors: errors,
          success,
          duration_ms: Date.now() - startedAtMs,
          ...(chunkCount != null ? { chunk_count: chunkCount } : {}),
        });
        if (error) throw new Error(error.message);
      });
    } catch (e: any) {
      console.error(`[Supabase] Failed to log sync history: ${e.message}`);
    }
  }

  /**
   * Propagate local deletes to Supabase by removing cloud rows whose unique
   * key is NOT in the list the client just pushed.
   *
   * Safety:
   *   • Empty `validKeys` is a no-op — protects against a partially-hydrated
   *     store accidentally wiping a populated cloud.
   *   • Database function additionally allowlists (table, keyCol) — see
   *     migration 010_orphan_cleanup_function.sql.
   *   • Failures are logged but never thrown — orphan cleanup is best-effort.
   *     The push itself has already succeeded; stale cloud rows are a smaller
   *     problem than a 500 on the whole sync.
   */
  private async deleteOrphans(
    table: string,
    company: string,
    keyCol: string,
    validKeys: string[]
  ): Promise<number> {
    if (!this.client) return 0;
    // Defensive filter: a single null/undefined/empty key in the array would
    // poison the DB-side `<>ALL($2)` comparison (NULL propagation) and quietly
    // skip the cleanup. Strip them client-side so the cleanup is reliable.
    const clean = (validKeys || []).filter(
      (k): k is string => typeof k === "string" && k.length > 0
    );
    if (clean.length === 0) return 0;
    try {
      const { data, error } = await this.withRetry(`rpc delete_orphans (${table})`, async () => {
        const res = await this.client!.rpc("delete_orphans", {
          p_table: table,
          p_company: company,
          p_key_col: keyCol,
          p_valid_keys: clean,
        });
        // postgrest resolves a transient fetch failure into { error } (it does NOT throw
        // and won't auto-retry a POST), so re-throw transient errors to trigger withRetry's
        // backoff. Non-transient errors fall through to the best-effort handler below.
        if (res.error && this.isTransient(res.error)) throw res.error;
        return res;
      });
      if (error) {
        // Most likely cause: migration not applied yet. Log + continue.
        console.warn(`[Supabase] Orphan cleanup skipped for ${table}: ${error.message}`);
        return 0;
      }
      const n = typeof data === "number" ? data : 0;
      if (n > 0) {
        console.log(`[Supabase] ⌫ Cleaned ${n} orphan rows from ${table}`);
      }
      return n;
    } catch (e: any) {
      console.warn(`[Supabase] Orphan cleanup error in ${table}: ${e?.message || e}`);
      return 0;
    }
  }

  /**
   * Delete vouchers within [from, to] whose GUID is NOT in the just-pulled set.
   * This is how a range sync propagates Tally deletions/conversions to the cloud
   * WITHOUT touching vouchers dated outside the pulled window.
   *
   * Uses an RPC (migration 017, mass-deletion-guarded by 026) so the GUID list
   * ships in the POST body — a plain .not("guid","in",...) DELETE would put
   * hundreds of 36-char GUIDs in the URL query string and overflow the length
   * limit. Best-effort: a missing migration or any error logs a warning and
   * returns { deleted: 0 } (never throws, never over-deletes). The RPC itself
   * returns -1 (mapped to guardTripped: true here) when it refused a prune that
   * would have removed too much of the existing range for too little confirmed
   * fresh data — see migration 026's header for the incident that motivated it.
   */
  private async deleteVoucherOrphansInRange(
    company: string,
    from: string,
    to: string,
    validGuids: string[]
  ): Promise<{ deleted: number; guardTripped: boolean }> {
    if (!this.client) return { deleted: 0, guardTripped: false };
    const clean = (validGuids || []).filter((g): g is string => typeof g === "string" && g.length > 0);
    // Empty valid set is ambiguous (genuinely-empty range vs failed pull) — refuse
    // to delete-all-in-range. The early `vouchers.length === 0` return upstream
    // already guards this, but keep the belt-and-braces check here too.
    if (clean.length === 0) return { deleted: 0, guardTripped: false };
    try {
      const { data, error } = await this.withRetry("rpc delete_voucher_orphans_in_range", async () => {
        const res = await this.client!.rpc("delete_voucher_orphans_in_range", {
          p_company: company,
          p_from: toIsoDate(from),
          p_to: toIsoDate(to),
          p_valid_guids: clean,
        });
        if (res.error && this.isTransient(res.error)) throw res.error; // postgrest returns fetch errors as {error}
        return res;
      });
      if (error) {
        console.warn(`[Supabase] Voucher range cleanup skipped (${from}–${to}): ${error.message}`);
        return { deleted: 0, guardTripped: false };
      }
      const n = typeof data === "number" ? data : 0;
      if (n === -1) return { deleted: 0, guardTripped: true };
      if (n > 0) console.log(`[Supabase] ⌫ Removed ${n} voucher(s) deleted in Tally within ${from}–${to}`);
      return { deleted: n, guardTripped: false };
    } catch (e: any) {
      console.warn(`[Supabase] Voucher range cleanup error: ${e?.message || e}`);
      return { deleted: 0, guardTripped: false };
    }
  }

  /**
   * Delete vouchers on the given days whose GUID isn't in the just-pulled set.
   * One RPC for all days (migration 019, mass-deletion-guarded by 026). Each day
   * must be one we pulled cleanly; an empty pulled set for a day normally means
   * that day is empty in Tally now, so its stale rows are removed — UNLESS the
   * batch spans more than a few days and would remove most of what's on file,
   * in which case the RPC refuses (returns -1, mapped to guardTripped: true
   * here) rather than trusting an all-empty response across a wide window. See
   * migration 026's header for the incident that motivated this. Best-effort: a
   * missing migration warns and returns { deleted: 0 }.
   */
  private async deleteVoucherOrphansForDays(
    company: string,
    days: string[],
    validGuids: string[],
    /** P2.2: the deletion check passes true. The operator override MKCP_ALLOW_BIG_PRUNE=1 is for a person's big cleanup and is never inherited by an automatic run. */
    neverForce = false,
  ): Promise<{ deleted: number; guardTripped: boolean }> {
    if (!this.client) return { deleted: 0, guardTripped: false };
    // Days arrive as YYYYMMDD (chunk dates) — convert to ISO to match the stored
    // tally_vouchers.date column (normalized to ISO above).
    const cleanDays = (days || [])
      .filter((d): d is string => typeof d === "string" && /^\d{8}$/.test(d))
      .map((d) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`);
    if (cleanDays.length === 0) return { deleted: 0, guardTripped: false };
    const cleanGuids = (validGuids || []).filter((g): g is string => typeof g === "string" && g.length > 0);
    try {
      const { data, error } = await this.withRetry("rpc delete_voucher_orphans_for_days", async () => {
        const res = await this.client!.rpc("delete_voucher_orphans_for_days", {
          p_company: company,
          p_days: cleanDays,
          p_valid_guids: cleanGuids,
          // #117: explicit operator override, default OFF. Only an operator who has
          // checked the books sets MKCP_ALLOW_BIG_PRUNE=1 to let a big real cleanup through.
          p_force: neverForce ? false : process.env.MKCP_ALLOW_BIG_PRUNE === "1",
        });
        if (res.error && this.isTransient(res.error)) throw res.error; // postgrest returns fetch errors as {error}
        return res;
      });
      if (error) {
        console.warn(`[Supabase] Per-day voucher prune skipped: ${error.message}`);
        return { deleted: 0, guardTripped: false };
      }
      const n = typeof data === "number" ? data : 0;
      if (n === -1) return { deleted: 0, guardTripped: true };
      if (n > 0) console.log(`[Supabase] ⌫ Removed ${n} voucher(s) deleted in Tally across ${cleanDays.length} day(s)`);
      return { deleted: n, guardTripped: false };
    } catch (e: any) {
      console.warn(`[Supabase] Per-day voucher prune error: ${e?.message || e}`);
      return { deleted: 0, guardTripped: false };
    }
  }

  /**
   * #112: replace ledger + inventory child rows for the given vouchers, one RPC
   * per 100 vouchers (migration 045). Each RPC deletes and inserts in ONE
   * transaction. A failed chunk does not stop later chunks; its vouchers are
   * returned in failedGuids so the caller can un-stamp their headers.
   * If the RPC is not installed (PGRST202 / function not found, i.e. 045 not yet
   * applied) the chunk falls back to the legacy non-atomic delete + insert.
   */
  private async replaceVoucherChildren(
    company: string,
    guids: string[],
    ledgerRows: any[],
    inventoryRows: any[]
  ): Promise<{ ledger: number; inventory: number; failedGuids: string[]; lastError?: string }> {
    if (!this.client || guids.length === 0) return { ledger: 0, inventory: 0, failedGuids: [] };
    const group = (rows: any[]) => {
      const m = new Map<string, any[]>();
      for (const r of rows) {
        const list = m.get(r.voucher_guid);
        if (list) list.push(r);
        else m.set(r.voucher_guid, [r]);
      }
      return m;
    };
    const ledgerByGuid = group(ledgerRows);
    const inventoryByGuid = group(inventoryRows);
    const CHUNK = 100;
    let ledger = 0;
    let inventory = 0;
    const failedGuids: string[] = [];
    let lastError: string | undefined;
    for (let i = 0; i < guids.length; i += CHUNK) {
      const chunk = guids.slice(i, i + CHUNK);
      const pl: any[] = [];
      const pi: any[] = [];
      for (const g of chunk) {
        for (const r of ledgerByGuid.get(g) ?? []) pl.push(r);
        for (const r of inventoryByGuid.get(g) ?? []) pi.push(r);
      }
      try {
        const { data, error } = await this.withRetry("rpc replace_voucher_children", async () => {
          const res = await this.client!.rpc("replace_voucher_children", {
            p_company: company,
            p_guids: chunk,
            p_ledger: pl,
            p_inventory: pi,
          });
          if (res.error) throw res.error;
          return res;
        });
        if (error) throw error;
        ledger += Number((data as any)?.ledger ?? pl.length);
        inventory += Number((data as any)?.inventory ?? pi.length);
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        const missing = e?.code === "PGRST202" || /PGRST202|could not find the function/i.test(msg);
        if (missing) {
          // 045 not applied yet: legacy path, same as before #112 (not atomic).
          console.warn("[Supabase] replace_voucher_children missing (045 not applied): using legacy delete + insert for this chunk");
          try {
            await this.legacyReplaceChildren(company, chunk, pl, pi);
            ledger += pl.length;
            inventory += pi.length;
            continue;
          } catch (le: any) {
            lastError = String(le?.message ?? le);
          }
        } else {
          lastError = msg;
        }
        failedGuids.push(...chunk);
      }
    }
    return { ledger, inventory, failedGuids, lastError };
  }

  /** Pre-045 behaviour for one chunk: delete the old rows, then insert the new ones. */
  private async legacyReplaceChildren(company: string, chunk: string[], pl: any[], pi: any[]): Promise<void> {
    await this.withRetry("delete tally_voucher_ledger_entries", async () => {
      const { error } = await this.client!.from("tally_voucher_ledger_entries").delete().in("voucher_guid", chunk).eq("company", company);
      if (error) throw new Error(`tally_voucher_ledger_entries: ${error.message}`);
    });
    await this.withRetry("delete tally_voucher_inventory_entries", async () => {
      const { error } = await this.client!.from("tally_voucher_inventory_entries").delete().in("voucher_guid", chunk).eq("company", company);
      if (error) throw new Error(`tally_voucher_inventory_entries: ${error.message}`);
    });
    if (pl.length > 0) await this.batchAndInsert("tally_voucher_ledger_entries", pl);
    if (pi.length > 0) await this.batchAndInsert("tally_voucher_inventory_entries", pi);
  }

  /** Un-stamp headers whose children did not land (alter_id null forces a re-pull). */
  private async clearHeaderAlterIds(company: string, guids: string[]): Promise<void> {
    if (!this.client) return;
    for (let i = 0; i < guids.length; i += 100) {
      const chunk = guids.slice(i, i + 100);
      try {
        await this.withRetry("clear alter_id after failed child replace", async () => {
          const { error } = await this.client!.from("tally_vouchers").update({ alter_id: null }).eq("company", company).in("guid", chunk);
          if (error) throw new Error(`tally_vouchers: ${error.message}`);
        });
      } catch (e: any) {
        console.error(`[Supabase] could not un-stamp ${chunk.length} voucher header(s): ${e?.message || e}`);
      }
    }
  }

  /** Remove ledger + inventory entries for vouchers no longer in tally_vouchers. */
  private async cleanupOrphanEntries(company: string): Promise<void> {
    if (!this.client) return;
    try {
      const { data, error } = await this.withRetry("rpc cleanup_orphan_voucher_entries", async () => {
        const res = await this.client!.rpc("cleanup_orphan_voucher_entries", { p_company: company });
        if (res.error && this.isTransient(res.error)) throw res.error; // postgrest returns fetch errors as {error}
        return res;
      });
      if (error) {
        console.warn(`[Supabase] Orphan entry cleanup skipped: ${error.message}`);
        return;
      }
      if (typeof data === "number" && data > 0) {
        console.log(`[Supabase] ⌫ Cleaned ${data} orphan entry rows (ledger + inventory)`);
      }
    } catch (e: any) {
      console.warn(`[Supabase] Orphan entry cleanup error: ${e?.message || e}`);
    }
  }

  /** True for connection-level blips worth retrying (NOT data/constraint errors). */
  /* ── Selective sync (A-3, 19-Nov-2026) ────────────────────────────────
     The fingerprint of pulled vouchers, read through the SAME mapVoucher the upload uses, so a day compares the way it would be
     stored. Then the mirror's own guid, date and alter_id for a window. Both feed dayFingerprint.daysToRead; null means "could not
     tell" and the caller reads every day. */
  fingerprintRowsOf(messages: any[], company: string): Array<{ guid: unknown; date: unknown; alterId: unknown }> {
    return (messages || [])
      .filter((m) => m?.metadata?.type === "Voucher")
      .map((m) => this.mapVoucher(m, company))
      .filter(Boolean)
      .map((v: any) => ({ guid: v.guid, date: v.date, alterId: v.alter_id }));
  }

  async mirrorDayRows(company: string, fromYmd: string, toYmd: string): Promise<Array<{ guid: unknown; date: unknown; alterId: unknown }> | null> {
    if (!this.client) return null;
    try {
      const rows = await readAllPages<any>((from, to) => this.withRetry("select mirror day fingerprint", async () => {
        const res = await this.client!
          .from("tally_vouchers")
          .select("guid, date, alter_id")
          .eq("company", company)
          .gte("date", toIsoDate(fromYmd))
          .lte("date", toIsoDate(toYmd))
          .order("guid", { ascending: true })
          .range(from, to);
        if (res.error && this.isTransient(res.error)) throw res.error;
        return res;
      }));
      return rows.map((r) => ({ guid: r.guid, date: r.date, alterId: r.alter_id }));
    } catch (e: any) {
      console.warn(`[Supabase] selective sync: mirror read failed (${e?.message || e}) — reading every day`);
      return null;
    }
  }

  /**
   * P2.2: the mirror's own rows for these GUIDs, with what is needed to NAME each one (type, number, date, party) and its total.
   * Null when it cannot answer; the caller then prunes nothing (a deletion nobody can name is not announced).
   */
  async mirrorVoucherDetails(company: string, guids: string[]): Promise<Array<Record<string, any>> | null> {
    if (!this.client) return null;
    const clean = (guids || []).filter((g): g is string => typeof g === "string" && g.length > 0);
    const out: Array<Record<string, any>> = [];
    try {
      for (let i = 0; i < clean.length; i += 100) {
        const chunk = clean.slice(i, i + 100);
        const { data, error } = await this.withRetry("select mirror voucher details", async () => {
          const res = await this.client!
            .from("tally_vouchers")
            .select("guid, voucher_type, voucher_number, date, party_ledger_name, ledger_entries, alter_id")
            .eq("company", company)
            .in("guid", chunk);
          if (res.error && this.isTransient(res.error)) throw res.error;
          return res;
        });
        if (error) { console.warn(`[Supabase] deletion check: mirror read failed (${error.message})`); return null; }
        for (const r of data ?? []) out.push(r as any);
      }
      return out;
    } catch (e: any) {
      console.warn(`[Supabase] deletion check: mirror read threw (${e?.message || e})`);
      return null;
    }
  }

  /**
   * P2.2: remove exactly these vouchers from the mirror because Tally no longer has them (deletionCheck.ts decided that; this only carries it out).
   *
   * It goes through the EXISTING per-day prune (`deleteVoucherOrphansForDays`: migration 019 with the mass-deletion guard of 026 and 047, so the
   * guard's refusals stand here too; `p_force` is passed false EXPLICITLY, so MKCP_ALLOW_BIG_PRUNE=1 is never inherited by an automatic run), one day at
   * a time. For each day the valid list is the mirror's own GUIDs on that day, read just now, MINUS the GUIDs being removed, so the database function
   * can only delete what was named. Afterwards the named GUIDs are read again: only those really gone are reported removed, signalled
   * (`op: "delete"`, after the commit) and listed in the change list (`erp_tally_change_events`, op deleted). It writes no `tally_sync_history` row on
   * purpose: every open browser reloads on that row. Never throws; a day the guard refuses, or that cannot be read, is returned in `held` with its
   * GUIDs and nothing on it is touched. A row whose key is not a real Tally GUID (the `Company|type|date|number|party` fallback) is never touched.
   *
   * KNOWN WEAKNESS, and how it is bounded: the existing function deletes every row of the day that is not in the valid list, so a row another writer
   * puts on that day between the read of the day and the delete would go too. The caller holds the agent's busy flag for the whole run so the agent's
   * own writers wait (the DeletionChecker's `hold`), and this method checks afterwards: any row that was in the day when read and is now gone without
   * being named, or a deleted count above the named ones, is returned in `collateral` (the caller logs it loudly and re-reads that day from Tally
   * at once, which puts the row back). The clean fix is an RPC that deletes by explicit GUID list (proposed in evidence/P2.2.md; needs the owner's yes).
   */
  async pruneDeletedVouchers(
    company: string,
    rows: ReadonlyArray<Record<string, any>>,
  ): Promise<{ removed: string[]; held: Array<{ day: string; guids: string[]; why: string }>; collateral: Array<{ day: string; guids: string[]; extra: number }>; note: string }> {
    const held: Array<{ day: string; guids: string[]; why: string }> = [];
    const collateral: Array<{ day: string; guids: string[]; extra: number }> = [];
    if (!this.client) return { removed: [], held, collateral, note: "no database client" };
    const named = rows.filter((r) => isRealGuidShape(r?.guid) && typeof r?.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(r.date));
    const byDay = new Map<string, Set<string>>();
    for (const r of named) {
      const day = String(r.date).slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, new Set());
      byDay.get(day)!.add(r.guid);
    }
    for (const r of rows) if (!named.includes(r)) held.push({ day: String(r?.date ?? "?"), guids: [String(r?.guid ?? "")], why: "the mirror row's key is not a real Tally GUID, or it has no usable date; it is never removed on a list compare" });
    for (const [day, gone] of byDay) {
      const fresh = await this.mirrorDayRows(company, day, day);
      if (!fresh) { held.push({ day, guids: [...gone], why: "the mirror's rows for the day could not be read" }); continue; }
      const present = new Set(fresh.map((f) => String(f.guid)));
      const targets = [...gone].filter((g) => present.has(g));
      if (targets.length === 0) continue;                                    // already gone
      const valid = [...present].filter((g) => !gone.has(g));
      const r = await this.deleteVoucherOrphansForDays(company, [day.replace(/-/g, "")], valid, true);
      if (r.guardTripped) { held.push({ day, guids: targets, why: "the mass-deletion guard refused it (a day losing too large a share of its rows); nothing was removed" }); continue; }
      // Anything that left the day besides what was named is a row another writer put there after the read above (or one that vanished some other way).
      const after = await this.mirrorDayRows(company, day, day);
      const now = new Set((after ?? []).map((f) => String(f.guid)));
      const vanished = after ? [...present].filter((g) => !gone.has(g) && !now.has(g)) : [];
      const extra = Math.max(0, r.deleted - targets.length);
      if (!after || vanished.length > 0 || extra > 0) {
        collateral.push({ day, guids: vanished, extra });
        console.error(`[Supabase] deletion check: COLLATERAL on ${day}: ${r.deleted} row(s) deleted for ${targets.length} named; ${vanished.length} other row(s) gone (${vanished.slice(0, 5).join(", ")}) ${after ? "" : "(the day could not be read again) "}- the day will be re-read from Tally at once`);
      }
    }
    // What is really gone now.
    const all = named.map((r) => r.guid as string);
    const still = await this.mirrorVoucherDetails(company, all);
    if (!still) return { removed: [], held, collateral, note: "removed rows could not be confirmed; not announced" };
    const left = new Set(still.map((s) => String(s.guid)));
    const removedRows = named.filter((r) => !left.has(r.guid));
    const removed = removedRows.map((r) => r.guid as string);
    for (const r of named) if (left.has(r.guid) && !held.some((h) => h.guids.includes(r.guid))) held.push({ day: String(r.date).slice(0, 10), guids: [r.guid], why: "still in the mirror after the prune" });
    if (removed.length > 0) {
      await this.cleanupOrphanEntries(company);
      await this.writeChangeEvents(deletedEvents(company, removedRows));
      const signal = await emitMirrorChanges(this.client, company, removedRows.map((r) => ({
        table: "tally_vouchers", pk: String(r.guid), op: "delete" as const, version: typeof r.alter_id === "number" ? r.alter_id : null,
      })));
      console.log(`[Supabase] deletion check: ${removed.length} voucher(s) removed; ${signal.note}`);
    }
    return { removed, held, collateral, note: removed.length ? `${removed.length} removed` : "nothing removed" };
  }

  /**
   * Delete signals for the per-day prune of `syncVouchers` (owner, 4-Dec-2026). Before this only the deletion check (P2.2, `pruneDeletedVouchers`)
   * announced a delete; a voucher removed by a scan's per-day prune wrote its change-list line and a `tally_sync_history` row with `deleted` above 0,
   * but no `mirror_change_signal`, so every open web tab fell back to a full reload of about 3.5 MB (live, 4-Dec-2026 15:46:04 IST: a Payment was
   * pruned, row_counts.deleted=1, no delete signal). Same shape as the deletion check: one `op: "delete"` row per GUID on `tally_vouchers`.
   *
   * Only GUIDs CONFIRMED removed are announced: the orphans read before the prune, read again now, and only those no longer in the mirror. When the
   * orphans could not be read (null, or above EVENT_CEILING) or the re-read fails, nothing is announced and the web reloads as before (a signal is a
   * hint, never the truth; see mirrorSignal.ts). Never throws.
   */
  private async signalPrunedVouchers(company: string, orphans: any[] | null, deletedCount: number): Promise<void> {
    if (!this.client) return;
    if (!orphans || orphans.length === 0) {
      console.log(`[Supabase] mirror signals: ${deletedCount} voucher(s) pruned but the mirror could not say which; no delete signal (clients reload)`);
      return;
    }
    try {
      const named = orphans.filter((o) => typeof o?.guid === "string" && o.guid.length > 0);
      const still = await this.mirrorVoucherDetails(company, named.map((o) => String(o.guid)));
      if (!still) {
        console.log(`[Supabase] mirror signals: ${deletedCount} voucher(s) pruned but the removal could not be confirmed; no delete signal (clients reload)`);
        return;
      }
      const left = new Set(still.map((x) => String(x.guid)));
      const gone = named.filter((o) => !left.has(String(o.guid)));
      if (gone.length === 0) return;
      const signal = await emitMirrorChanges(this.client, company, gone.map((o) => ({
        table: "tally_vouchers", pk: String(o.guid), op: "delete" as const, version: typeof o.alter_id === "number" ? o.alter_id : null,
      })));
      console.log(`[Supabase] mirror signals: ${gone.length} pruned voucher(s) announced as deleted; ${signal.note}`);
    } catch (e: any) {
      console.warn(`[Supabase] mirror signals: delete signal for pruned vouchers skipped (${e?.message || e})`);
    }
  }

  /** The mirror rows on these days (YYYYMMDD) that the pull did not bring back: what the per-day prune will remove. Every page is read
   *  (audit 22-Dec item 2). Null when there are more than EVENT_CEILING (nothing is listed rather than a part); "unread" when any page
   *  failed, and the caller then does not prune. */
  private async dayOrphans(company: string, days: string[], pulled: Set<string>): Promise<any[] | null | "unread"> {
    if (!this.client) return null;
    const iso = (days || []).filter((d) => /^\d{8}$/.test(d)).map((d) => toIsoDate(d));
    if (iso.length === 0) return [];
    try {
      const data = await readAllPages<any>((from, to) => this.withRetry("select rows a prune would remove", async () => {
        const res = await this.client!
          .from("tally_vouchers")
          .select("guid, voucher_type, voucher_number, date, party_ledger_name, ledger_entries, alter_id")
          .eq("company", company)
          .in("date", iso)
          .order("guid", { ascending: true })
          .range(from, to);
        if (res.error && this.isTransient(res.error)) throw res.error;
        return res;
      }));
      const gone = data.filter((r: any) => !pulled.has(String(r.guid)));
      return gone.length > EVENT_CEILING ? null : gone;
    } catch (e: any) {
      console.warn(`[Supabase] the rows a prune would remove could not all be read (${e?.message || e})`);
      return "unread";
    }
  }

  /** Best effort: the change list must never fail a sync. */
  private async writeChangeEvents(rows: ChangeEventRow[]): Promise<void> {
    if (!this.client || rows.length === 0) return;
    try {
      const { error } = await this.client.from("erp_tally_change_events").insert(rows);
      if (error) console.warn(`[Supabase] change list not written (${error.message})`);
      else console.log(`[Supabase] change list: ${rows.length} line(s) (${rows.filter((r) => r.op === "new").length} new, ${rows.filter((r) => r.op === "edited").length} edited, ${rows.filter((r) => r.op === "deleted").length} deleted)`);
    } catch (e: any) {
      console.warn(`[Supabase] change list not written (${e?.message || e})`);
    }
  }

  private isTransient(e: any): boolean {
    const m = (e?.message || String(e ?? "")).toLowerCase();
    return m.includes("fetch failed") || m.includes("econnreset") || m.includes("etimedout")
      || m.includes("enotfound") || m.includes("eai_again") || m.includes("socket hang up")
      || m.includes("network") || m.includes("und_err") || m.includes("timeout");
  }

  /**
   * Run a Supabase network op with backoff retry on TRANSIENT failures only.
   * A momentary "TypeError: fetch failed" (brief loss of connectivity) was aborting
   * the whole masters/voucher sync; retrying lets it ride out the blip. Data errors
   * (constraint/RLS) don't match isTransient, so they fail fast without pointless retries.
   */
  private async withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const delays = [500, 1500, 3500]; // up to 3 retries (~5.5s total)
    let lastErr: any;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        return await fn();
      } catch (e: any) {
        lastErr = e;
        if (attempt < delays.length && this.isTransient(e)) {
          const d = delays[attempt];
          console.warn(`[Supabase] ${label}: transient failure (try ${attempt + 1}/${delays.length + 1}) — retrying in ${d}ms: ${e?.message || e}`);
          await new Promise((r) => setTimeout(r, d));
          continue;
        }
        throw e;
      }
    }
    throw lastErr;
  }

  /** Set once PostgREST reports the buyer_* columns missing (migration 043 not applied). */
  private buyerColumnsMissing = false;

  /**
   * Upsert a voucher batch, surviving a mirror that predates migration 043.
   *
   * The buyer_* columns (CASH-P1) are new. If this build reaches a machine
   * before the migration reaches the database, PostgREST rejects EVERY batch
   * naming them ("Could not find the 'buyer_name' column … in the schema
   * cache", PGRST204) — which would stop the whole voucher mirror, not just
   * lose the buyer. So on that one error the buyer keys are dropped for the
   * rest of this process, loudly, and the batch is retried without them. Any
   * other error propagates exactly as before.
   */
  /**
   * P2.7: the push's header write, atomic in the database rather than by a read first. A voucher the mirror does not hold is inserted or ignored
   * (`ON CONFLICT DO NOTHING`: a scan's row that appeared meanwhile stays); a row held with a null AlterID is updated only `where alter_id is null`
   * (a scan that stamped it meanwhile stays). Returns the GUIDs whose write took effect, read from what the database says it inserted or updated.
   */
  private async writeVouchersAfterPush(rows: any[], prior: PriorVersions): Promise<Set<string>> {
    const took = new Set<string>();
    if (!this.client) return took;
    const stripBuyer = (r: any) => { const o = { ...r }; for (const k of Object.keys(o)) if (k.startsWith("buyer_")) delete o[k]; return o; };
    for (const row of rows) {
      const guid = String(row.guid);
      const exists = prior.has(guid);
      const send = async (r: any) => {
        const q = this.client!.from("tally_vouchers");
        return exists
          ? await q.update(r).eq("company", row.company).eq("guid", guid).is("alter_id", null).select("guid")
          : await q.upsert(r, { onConflict: "guid", ignoreDuplicates: true }).select("guid");
      };
      const run = (r: any) => this.withRetry("write tally_vouchers after a push", async () => {
        const res = await send(r);
        if (res.error) throw new Error(`tally_vouchers: ${res.error.message}`);
        return res.data as unknown[] | null;
      });
      let data: unknown[] | null;
      try {
        data = await run(this.buyerColumnsMissing ? stripBuyer(row) : row);
      } catch (e: any) {
        if (!/buyer_[a-z_]+'? column|column[^.]*buyer_/i.test(String(e?.message ?? ""))) throw e;
        this.buyerColumnsMissing = true;
        data = await run(stripBuyer(row));
      }
      if (Array.isArray(data) && data.length > 0) took.add(guid);
    }
    return took;
  }

  private async upsertVoucherBatch(rows: any[]): Promise<void> {
    const strip = (rs: any[]) => rs.map((r) => {
      const o = { ...r };
      for (const k of Object.keys(o)) if (k.startsWith("buyer_")) delete o[k];
      return o;
    });
    if (this.buyerColumnsMissing) return this.upsertBatch("tally_vouchers", strip(rows));
    try {
      await this.upsertBatch("tally_vouchers", rows);
    } catch (e: any) {
      if (!/buyer_[a-z_]+'? column|column[^.]*buyer_/i.test(String(e?.message ?? ""))) throw e;
      this.buyerColumnsMissing = true;
      console.error(
        "[Supabase] tally_vouchers has no buyer_* columns — apply migration 043_voucher_cash_buyer.sql. " +
        "Mirroring vouchers WITHOUT the Cash buyer until then.",
      );
      await this.upsertBatch("tally_vouchers", strip(rows));
    }
  }

  private async upsertBatch(
    table: string,
    rows: any[],
    conflictCol: string = "guid"
  ): Promise<void> {
    if (!this.client || rows.length === 0) return;

    try {
      await this.withRetry(`upsert ${table}`, async () => {
        const { error } = await this.client!.from(table).upsert(rows, { onConflict: conflictCol });
        if (error) throw new Error(`${table}: ${error.message}`);
      });
    } catch (e: any) {
      console.error(`[Supabase] Batch upsert error in ${table}: ${e.message}`);
      throw e;
    }
  }

  private async batchAndUpsert(table: string, rows: any[]): Promise<void> {
    if (!this.client || rows.length === 0) return;

    const BATCH_SIZE = 200;
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const batch = rows.slice(i, i + BATCH_SIZE);
      await this.upsertBatch(table, batch);
    }
  }

  private async batchAndInsert(table: string, rows: any[]): Promise<void> {
    if (!this.client || rows.length === 0) return;

    const BATCH_SIZE = 200;
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const batch = rows.slice(i, i + BATCH_SIZE);
      try {
        await this.withRetry(`insert ${table}`, async () => {
          const { error } = await this.client!.from(table).insert(batch);
          if (error) throw new Error(`${table}: ${error.message}`);
        });
      } catch (e: any) {
        console.error(`[Supabase] Batch insert error in ${table}: ${e.message}`);
        throw e;
      }
    }
  }

  /**
   * ── The fallback has never fired. Measured 15-Sep-2026 ──────────────────
   *
   * `company|name` appears in ZERO rows of `tally_vouchers` (0 of 2,839, all
   * GUID-shaped), and zero rows of `tally_stock_items`, `tally_ledgers`,
   * `tally_stock_groups`, `tally_units` and `tally_godowns`. It has never
   * produced a stored id in this database.
   *
   * That is worth saying because the phantoms looked like its work and were
   * not: the browser forwards `normalizeId(name)` as the guid, which is
   * non-empty, so this returned it untouched. The invented-id branch was never
   * the leak — the guard in front of it was.
   *
   * For the six MASTER mappers this is now unreachable by construction:
   * `hasRealGuid` requires a GUID-shaped id before any of them reach here.
   * Only `mapVoucher` can still get here with nothing, and if it ever does,
   * that voucher would be keyed on a name and could never be reconciled with
   * the real one — so it is said out loud rather than absorbed.
   */
  private safeGuid(raw: string | undefined, company: string, fallbackKey: string): string {
    const g = (raw || "").trim();
    if (g) return g;
    console.warn(
      `[sync] no GUID for "${fallbackKey}" — keying it on the name. This has never ` +
      `happened in production and a row written this way cannot reconcile with ` +
      `the real one. Check what produced it before trusting the row.`,
    );
    return `${company}|${fallbackKey}`;
  }

  /**
   * A master row is only authoritative if Tally gave us its real GUID.
   *
   * Why this guard exists — it cost 464 phantom ledgers and ~470 phantom stock
   * items in production, found 2026-08-27:
   *
   * `POST /api/supabase/sync` (called by the desktop's scheduled `pushAll`)
   * forwards the CANONICAL masters held in the browser. Canonical ids are
   * `normalizeId(name)` — the NAME, not Tally's GUID. `safeGuid` happily
   * accepted that as a guid, so every quick sync inserted a second row per
   * master keyed on the name, alongside the real row keyed on
   * `353d02e0-63aa-11d7-...`. Because the upsert key IS the guid, the two can
   * never reconcile: `tally_ledgers` went to 947 rows for 483 names, all stubs
   * carrying `parent: "Unsorted"` and NULL gstin/credit_period/opening_balance.
   *
   * The damage is silent — the readers dedupe (`ledgerRichness` / `richness` in
   * the web app's dataset.ts) so the UI looked fine, while every raw SQL join
   * against those tables quietly DOUBLED. That is how a GSTR-1 reconciliation
   * came back at exactly 2x the filed figure.
   *
   * A master without a real GUID is a phantom, so we skip it rather than
   * invent an id for it. Genuine Tally master syncs always carry a GUID, so
   * this is inert on the real path.
   *
   * ── Extended to every master type, 13-Sep-2026 ───────────────────────────
   *
   * It guarded only stock items and ledgers, which is where the damage had
   * been SEEN — but the same `POST /api/supabase/sync` path forwards stock
   * groups, units, godowns and cost centres from the browser with exactly the
   * same name-derived canonical ids, so those four could still create
   * name-keyed phantoms. They had not yet, which is not the same as being
   * safe. Guardrail G5.
   *
   * Verified inert before extending it: every master type Tally serves carries
   * a real GUID — stock groups 22/22, units 9/9, godowns 1/1, ledgers 482/482,
   * stock items 489/489, cost centres 0 of 0 (this company has none). So the
   * guard drops nothing real and blocks only the browser-forwarded path.
   */
  /**
   * ── It was inert. Measured 15-Sep-2026 ──────────────────────────────────
   *
   * This returned `!!(m?.guid || "").trim()` — it tested only that the guid was
   * NON-EMPTY. But the phantom ids it exists to block are `normalizeId(name)`,
   * the uppercased item name, which is always non-empty. Every phantom passed
   * the guard the comment above describes it as stopping.
   *
   * `tally_stock_items` on 15-Sep-2026: **951 rows — 492 carrying a real Tally
   * GUID and 459 whose guid IS the item name**, every one of those 459 with
   * `gst_details` null and the rest of its columns empty. The 14-Sep backup held
   * 7. So it went 7 → 459 in a day, two days AFTER this guard was extended to
   * "every master type" and verified "inert on the real path" — it was inert on
   * every path.
   *
   * A Tally GUID looks like `353d02e0-63aa-11d7-8d44-d4bc1970ad56-0003ce47`:
   * hex groups joined by hyphens. An item name does not. Testing the SHAPE is
   * what the guard always meant; testing emptiness only ever tested that a
   * string had been set.
   *
   * Safe to tighten, and checked before tightening: every master type Tally
   * itself serves carries a real GUID — stock groups 22/22, units 9/9, godowns
   * 1/1, ledgers 482/482, stock items 489/489. So this drops nothing Tally
   * sends and blocks only the browser-forwarded canonical ids. Guardrail G5.
   *
   * It does NOT clean up the 459 already there. A prune keys on "this guid is
   * not GUID-shaped", never on "absent from today's pull" — sandbox and
   * production share one company name, so an absence-based prune would delete
   * real data (G6). That is a separate, operator-approved action.
   */
  private hasRealGuid(m: any): boolean {
    const g = (m?.guid || "").trim();
    if (!g) return false;
    // Hex-and-hyphen only, at least two groups, and long enough that a short
    // coded item name cannot pass by accident.
    if (!isRealGuidShape(g)) return false;
    // Belt and braces: never accept the canonical id, whatever its shape.
    const name = (m?.name || "").trim();
    return !(name && g.toUpperCase() === name.toUpperCase());
  }

  private mapCompany(m: any): any {
    return {
      name: m.name,
      synced_at: new Date().toISOString(),
    };
  }

  private mapStockGroup(m: any, company: string): any {
    if (!m.name) return null;
    if (!this.hasRealGuid(m)) return null; // see hasRealGuid — phantom-master guard
    return {
      guid: this.safeGuid(m.guid, company, m.name),
      company,
      name: m.name,
      parent: m.parent || "Primary",
      is_addable: m.isaddable === "Yes",
      synced_at: new Date().toISOString(),
    };
  }

  private mapUnit(m: any, company: string): any {
    if (!m.name) return null;
    if (!this.hasRealGuid(m)) return null; // see hasRealGuid — phantom-master guard
    return {
      guid: this.safeGuid(m.guid, company, m.name),
      company,
      name: m.name,
      original_name: m.originalname,
      base_units: m.baseunits,
      additional_units: m.additionalunits,
      conversion: m.conversion,
      is_simple: m.issimpleunit === "Yes",
      is_compound: m.isformallycompound === "Yes",
      synced_at: new Date().toISOString(),
    };
  }

  private mapGodown(m: any, company: string): any {
    if (!m.name) return null;
    if (!this.hasRealGuid(m)) return null; // see hasRealGuid — phantom-master guard
    return {
      guid: this.safeGuid(m.guid, company, m.name),
      company,
      name: m.name,
      parent: m.parent || "Main Location",
      has_no_space: m.hasnospace === true,
      synced_at: new Date().toISOString(),
    };
  }

  private mapCostCentre(m: any, company: string): any {
    if (!m.name) return null;
    if (!this.hasRealGuid(m)) return null; // see hasRealGuid — phantom-master guard
    return {
      guid: this.safeGuid(m.guid, company, m.name),
      company,
      name: m.name,
      parent: m.parent,
      category: m.category,
      synced_at: new Date().toISOString(),
    };
  }

  private mapStockItem(m: any, company: string): any {
    if (!m.name) return null;
    if (!this.hasRealGuid(m)) return null; // see hasRealGuid — phantom-master guard
    return {
      guid: this.safeGuid(m.guid, company, m.name),
      company,
      name: m.name,
      parent: m.parent || "Primary",
      category: m.category,
      base_units: m.baseunits,
      additional_units: m.additionalunits,
      denominator: m.denominator,
      opening_balance: m.openingbalance,
      opening_rate: m.openingrate,
      opening_value: m.openingvalue,
      closing_balance: m.closingbalance,
      closing_rate: m.closingrate,
      closing_value: m.closingvalue,
      gst_applicable: m.gstapplicable,
      gst_type_of_supply: m.gsttypeofsupply,
      costing_method: m.costingmethod,
      valuation_method: m.valuationmethod,
      is_batch_wise: m.isbatchwiseon === true,
      is_cost_centre: m.iscostcentreson === true,
      gst_details: m.gstdetails || null,
      hsn_details: m.hsndetails || null,
      synced_at: new Date().toISOString(),
    };
  }

  private mapLedger(m: any, company: string): any {
    if (!m.name) return null;
    if (!this.hasRealGuid(m)) return null; // see hasRealGuid — phantom-master guard
    return {
      guid: this.safeGuid(m.guid, company, m.name),
      company,
      name: m.name,
      parent: m.parent || "Unsorted",
      opening_balance: m.openingbalance,
      gstin: m.gstin,
      credit_period: m.creditperiod,
      /* STATE decides CGST+SGST against IGST on every outward voucher, and the
         push guard's tax-head rule rests on it — while the mirror it reads from
         did not carry it at all. Tally has always sent these; convertLedgers
         has always discarded them. */
      state: m.state || null,
      country: m.country || null,
      pincode: m.pincode || null,
      mailing_name: m.mailingname || null,
      address: m.address || null,
      phone: m.phone || null,
      email: m.email || null,
      synced_at: new Date().toISOString(),
    };
  }

  private mapVoucher(m: any, company: string): any {
    // Synthetic GUID from voucher components if no real GUID exists
    const fallbackKey = [m.vouchertypename, m.date, m.vouchernumber, m.partyledgername]
      .filter(Boolean)
      .join("|");

    // Normalize entry shapes. Tally's XML→JSON wraps rows inside an inner key
    // for newer voucher types (e.g. allinventoryentries.inventoryentries), but
    // older types return the array directly. Without normalization, the
    // downstream Array.isArray(...) check in syncVouchers fails and zero
    // entries get pushed to the denormalized table.
    const ledgerArr = normalizeTallyEntries(m.allledgerentries, "ledgerentries");
    const inventoryArr = normalizeTallyEntries(m.allinventoryentries, "inventoryentries");

    // `transport` is absent on anything not produced by the current converter
    // (an older cached payload, a hand-built row in a test). Default to an empty
    // object so every field below resolves to null instead of throwing.
    const t = (m.transport ?? {}) as Record<string, any>;
    const b = (m.buyer ?? {}) as Record<string, any>;

    return {
      guid: this.safeGuid(m.guid, company, fallbackKey),
      company,
      // Normalize to ISO YYYY-MM-DD so tally_vouchers.date is consistent no matter
      // which path wrote it (server daybook = YYYYMMDD, renderer push = ISO).
      // The prune compares on this column, so consistency is essential.
      date: toIsoDate(m.date),
      effective_date: toIsoDate(m.effectivedate),
      voucher_number: m.vouchernumber,
      voucher_type: m.vouchertypename,
      party_ledger_name: m.partyledgername,
      narration: m.narration,
      /* Tally's own identity (stable across an Alter) and its change counter.
         remote_id is NOT set here — Tally does not export it, so it is written
         when we push and backfilled from push_queue, never learned by reading. */
      master_id: m.masterid ?? null,
      alter_id: m.alterid ?? null,
      /* The IRP clock. `|| null` not `?? null`: Tally sends an EMPTY string for
         an unregistered invoice, and "" stored in a text column is non-null —
         which would read as "registered, with a blank number" to every query
         that asks `WHERE irn IS NULL`. That is the same empty-string-vs-null
         confusion that made costing_method look landed on 492 rows. */
      irn: m.irn || null,
      irn_ack_no: m.irnackno || null,
      irn_ack_date: m.irnackdate || null,
      // Migration 050: the signed QR. Same `|| null` rule — Tally sends an
      // empty tag on a voucher with no IRN. ⚠ Apply 050 BEFORE this build runs
      // anywhere: PostgREST rejects an upsert naming a missing column.
      irn_qr: m.irnqr || null,
      reference: m.reference ?? null,   // mirror Tally <REFERENCE> for push-agent reconciliation (see migration 012)
      is_cancelled: m.iscancelled === true,
      is_optional: m.isoptional === true,
      ledger_entries: ledgerArr.length > 0 ? ledgerArr : null,
      inventory_entries: inventoryArr.length > 0 ? inventoryArr : null,

      // E-way bill / delivery fields (migration 025). Extracted by
      // convert.ts extractVoucherTransport; nearly always null on vouchers that
      // never moved goods, which is normal and not a sync failure.
      //
      // Every key is emitted unconditionally, even when the whole block is
      // absent. PostgREST builds one INSERT column list per batch and rejects a
      // batch whose objects have differing key sets, so a conditional spread
      // here would fail the moment one voucher in a 200-row chunk had an e-way
      // bill and another did not — which is the normal case, not the edge case.
      ewb_number: t.ewb_number ?? null,
      ewb_valid_until: t.ewb_valid_until ?? null,
      // Migration 049 (applied 21-Oct-2026), phase 2 W2: the rest of the block.
      ewb_details: t.ewb_details ?? null,
      // Web migration 0380 (applied 26-Nov-2026): the e-invoice header beyond IRN, ack and QR.
      einv_details: t.einv_details ?? null,
      vehicle_number: t.vehicle_number ?? null,
      transport_mode: t.transport_mode ?? null,
      transport_distance_km: t.transport_distance_km ?? null,
      consignee_pincode: t.consignee_pincode ?? null,
      consignee_place: t.consignee_place ?? null,
      consignee_state: t.consignee_state ?? null,
      ship_to_place: t.ship_to_place ?? null,
      dispatch_from_place: t.dispatch_from_place ?? null,
      party_gstin: t.party_gstin ?? null,
      place_of_supply: t.place_of_supply ?? null,

      // The real buyer on a counter sale (migration 043, CASH-P1). Same rule
      // as above: every key emitted unconditionally. ⚠ Requires migration 043
      // to be applied BEFORE this build runs anywhere — PostgREST rejects an
      // upsert naming a column the table lacks, and that would fail every
      // voucher batch, not just the Cash ones.
      buyer_name: b.buyer_name ?? null,
      buyer_address: b.buyer_address ?? null,
      buyer_pincode: b.buyer_pincode ?? null,
      buyer_pincode_source: b.buyer_pincode_source ?? null,
      buyer_place: b.buyer_place ?? null,
      buyer_state: b.buyer_state ?? null,

      synced_at: new Date().toISOString(),
    };
  }

  // ── Sync configuration data (local-only stores) ────────────────────────────
  // Note: discount_rules and order_groups are WEB-OWNED (web always holds
  // priority, jsonb `data` blob schema per web migration 0021) — the desktop
  // does not write them. See /api/supabase/sync-config for the full task list.

  // NOTE: syncUnitOverrides, syncGstOverrides, syncRateOverrides, and
  // syncVendorGroupAssignments (below) were removed (2026-08-25) — same
  // reasoning as syncItemCategoryOverrides/syncCategoryColors/
  // syncTallyPriceListImports above. None of the four have an active editing
  // UI anywhere in this desktop app (verified: their store setters —
  // setUnitOverride/setRateOverride/setGstOverride in overrideStore.ts,
  // assignItem/batchAssignItems in vendorGroupStore.ts — have zero callers
  // outside the stores themselves and a one-time boot restore from a bundled
  // defaults JSON / IndexedDB cache). The web dashboard's Edit Units, Price
  // List, and Vendors pages are the only places a person actually changes
  // this data. Every scheduled quick-sync (SyncAgent, always running,
  // multiple devices) was re-pushing that stale/default snapshot and calling
  // deleteOrphans, silently reverting whatever the web app had just written.

  // NOTE: syncItemCategoryOverrides and syncCategoryColors were removed
  // (2026-08-25). Both are part of the SAME web-owned "discount rules"
  // feature as discount_rules/order_groups (the Item Assignments + Color
  // tabs on the web dashboard's Discount Rules page) but were missed when
  // that exclusion was first added below — this file's own writer used the
  // desktop's stale local copy of these overrides and called deleteOrphans,
  // which silently deleted/reverted whatever the web app had just written
  // every time a scheduled quick-sync ran. Root-caused from the web side as
  // "discounts keep getting reset" — see web-dashboard's config_edit_log
  // (migration 0050/0051) for the write-attribution trail that made the
  // periodic revert visible. Fixed the same way discount_rules/order_groups
  // were: the desktop simply stops writing these two tables. See the
  // "web-owned" comment on the syncTasks list in index.ts.

  async syncItemNotes(notes: Record<string, { itemId: string; note: string; updatedAt: string }>, company: string): Promise<void> {
    if (!this.client) return;
    if (!notes || Object.keys(notes).length === 0) return;

    const t0 = Date.now();
    try {
      const mapped = Object.values(notes)
        .filter((n) => n.note && n.note.trim())
        .map((n) => ({
          item_id: n.itemId,
          company,
          note: n.note,
          updated_at: n.updatedAt || new Date().toISOString(),
          synced_at: new Date().toISOString(),
        }));

      if (mapped.length === 0) return;

      const BATCH = 200;
      for (let i = 0; i < mapped.length; i += BATCH) {
        const batch = mapped.slice(i, i + BATCH);
        const { error } = await this.client.from("item_notes").upsert(batch, {
          onConflict: "company,item_id",
        });
        if (error) throw new Error(error.message);
      }
      await this.deleteOrphans("item_notes", company, "item_id", mapped.map(r => r.item_id));
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`[Supabase] ✓ Synced ${mapped.length} item notes (${elapsed}s)`);
    } catch (e: any) {
      console.error(`[Supabase] Item notes sync failed: ${e.message}`);
      throw e;
    }
  }

  async syncCallingList(entries: any[], company: string): Promise<void> {
    if (!this.client) return;
    if (!entries || entries.length === 0) return;

    const t0 = Date.now();
    try {
      const mapped = entries.map((e) => ({
        party_ledger_id: e.partyLedgerId,
        company,
        party_name: e.partyName,
        phone: e.phone || null,
        email: e.email || null,
        items: e.items || [],
        note: e.note || null,
        called: e.called === true,
        called_at: e.calledAt || null,
        added_at: e.addedAt || new Date().toISOString(),
        synced_at: new Date().toISOString(),
      }));

      const BATCH = 200;
      for (let i = 0; i < mapped.length; i += BATCH) {
        const batch = mapped.slice(i, i + BATCH);
        const { error } = await this.client.from("calling_list_entries").upsert(batch, {
          onConflict: "company,party_ledger_id",
        });
        if (error) throw new Error(error.message);
      }
      await this.deleteOrphans("calling_list_entries", company, "party_ledger_id", mapped.map(r => r.party_ledger_id));
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`[Supabase] ✓ Synced ${mapped.length} calling list entries (${elapsed}s)`);
    } catch (e: any) {
      console.error(`[Supabase] Calling list sync failed: ${e.message}`);
      throw e;
    }
  }

  // NOTE: syncTallyPriceListImports was removed (2026-08-25) — same reasoning
  // as syncItemCategoryOverrides/syncCategoryColors above. The web dashboard's
  // Price List page (PriceList.tsx → apiUploadPriceList) is the only current,
  // user-facing way to import a price list; useTallyPriceListStore on the
  // desktop side has no UI writer left (nothing calls setPriceList), so it
  // only ever held a stale/empty local snapshot. Every scheduled quick-sync
  // pushed that stale snapshot and called deleteOrphans, silently deleting
  // rows the web app had just uploaded — reported as "I upload a JSON but it
  // doesn't sync across devices."

  async syncAppSettings(settings: Record<string, any>, company: string): Promise<void> {
    if (!this.client) return;
    if (!settings || Object.keys(settings).length === 0) return;

    const t0 = Date.now();
    try {
      const mapped = Object.entries(settings).map(([key, value]) => ({
        company,
        key,
        value: value === undefined ? null : value,
        updated_at: new Date().toISOString(),
        synced_at: new Date().toISOString(),
      }));

      const { error } = await this.client.from("app_settings").upsert(mapped, {
        onConflict: "company,key",
      });
      if (error) throw new Error(error.message);
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`[Supabase] ✓ Synced ${mapped.length} app settings (${elapsed}s)`);
    } catch (e: any) {
      console.error(`[Supabase] App settings sync failed: ${e.message}`);
      throw e;
    }
  }

  /**
   * F11 agent half (D-8-4.15, D-8-4.28): hold a price pull for a decision instead of writing it to the list. Writes ONE row to
   * erp_price_pull_staging (insert only) with the person who asked, when the command names one. Returns the staged id, or
   * null when there is no client (offline / sandbox) or the pull has no dealer rows. Used only in hold mode (MKCP_PRICE_PULL_HOLD=on).
   */
  async stagePriceList(entries: PriceListEntry[], company: string, routeOrigin: string, requestedBy?: unknown): Promise<number | null> {
    if (!this.client) return null;
    const row = stagingRow({ company, entries, routeOrigin, requestedBy });
    if (!row) return null;
    return writePull(this.client as never, row);
  }

  private lastAcceptedPullApplied = 0;
  /** F11 agent half: copy the newest accepted pull into the list in force, once. Returns the id copied or null. */
  async applyAcceptedPulls(company: string): Promise<number | null> {
    if (!this.client) return null;
    const id = await applyAccepted({
      client: this.client as never, company, lastAppliedId: this.lastAcceptedPullApplied,
      apply: (entries, c, origin) => this.syncPriceList(entries, c, origin),
    });
    if (id !== null) this.lastAcceptedPullApplied = id;
    return id;
  }

  /**
   * Mirror Tally's dated price list.
   *
   * ⚠ Depends on migration 027, which has NOT been applied. Until it is, this
   * throws "relation does not exist" — verify with
   * `scripts/verify-supabase-tables.ts` before trusting it, because an
   * unverified Supabase seam is exactly how this codebase's dead features
   * happened.
   *
   * The whole catalogue is 4,254 rows and costs 0.18s to read from Tally, so
   * it is upserted wholesale rather than diffed. Keyed on
   * (company, item_name, price_level, effective_from) — a rate that has not
   * changed upserts onto itself, so re-running is free rather than duplicating.
   *
   * NEVER deletes. A price list is a history: a row missing from today's pull
   * means Tally no longer reports that revision, not that the price never
   * existed. Pruning it would silently rewrite what a backdated voucher is
   * priced at.
   */
  async syncPriceList(
    entries: Array<{
      itemName: string; priceLevel: string; priceLevelRaw: string;
      date: string; rate: number; unit: string; discountPct: number;
    }>,
    company: string,
    origin: string = "manual",
  ): Promise<void> {
    if (!this.client || !entries.length) return;
    const t0 = Date.now();

    /* ONE read of what is stored, used twice: by the pull log below, and to write only the rows that differ (speed pass S3, 28-Nov-2026).
       Measured 28-Nov-2026: every "Sync now" re-sent all 4,276 dated rows in 22 sequential requests, and the log showed 0 changed on 12 pulls
       in a row. null (could not read, or the read was capped): every row is written, as before. */
    const prior = await this.priorPriceRows(company);

    /* BEFORE the upsert, and that ordering is the whole thing.
       The log records what THIS pull changed, which it can only know by
       comparing against what is stored right now. One line further down and
       the "before" side has already been overwritten with the "after" side,
       and the diff is silently empty on every pull for ever — a failure that
       looks exactly like "nothing ever changes". */
    await recordPricePull(this.client, company, entries, origin, prior);
    const mapped = entries.map((e) => ({
      company,
      item_name: e.itemName,
      price_level: e.priceLevel,
      price_level_raw: e.priceLevelRaw,
      effective_from: e.date,
      rate: e.rate,
      unit: e.unit,
      discount_pct: e.discountPct,
      synced_at: new Date().toISOString(),
    }));
    const keyOf = (r: Record<string, unknown>) => `${r.item_name}|${r.price_level}|${r.effective_from}`;
    const heldByKey = prior ? new Map(prior.map((r) => [keyOf(r), r] as const)) : null;
    const diff = diffMasterRows(mapped, heldByKey, keyOf);
    const toWrite = withFreshnessStamp(mapped, diff.toWrite);
    await this.batchAndUpsertOn("tally_price_list", toWrite, "company,item_name,price_level,effective_from");
    const items = new Set(entries.map((e) => e.itemName)).size;
    console.log(
      `[Supabase] ✓ Synced ${mapped.length} price-list entries` +
      `${diff.changed !== undefined ? `, ${diff.changed} changed, ${toWrite.length} written` : ""} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    );
    /* Nothing differs: nobody needs telling. The signal makes every open tab re-read the whole list, so a pull that found nothing new used to
       cost every tab that read for no reason. Unknown (no pre-image) still announces. */
    if (diff.changed === undefined || diff.changed > 0) await this.bumpPriceListSignal(company, items);
  }

  /**
   * The stored price rows for a company (the columns a pull writes, company included so the comparison sees the whole row), or null when
   * they cannot be trusted: a failed read, or a read the server cut short (fewer rows than it counted). null makes the caller write every row.
   */
  private async priorPriceRows(company: string): Promise<Array<Record<string, unknown>> | null> {
    if (!this.client) return null;
    try {
      let count: number | null = null;
      const rows = await readAllPages<Record<string, unknown>>((from, to) => this.withRetry("select prior tally_price_list", async () => {
        const res = await this.client!
          .from("tally_price_list")
          .select("company,item_name,price_level,price_level_raw,effective_from,rate,unit,discount_pct", { count: "exact" })
          .eq("company", company)
          .order("item_name").order("price_level").order("effective_from")
          .range(from, to);
        if (res.error && this.isTransient(res.error)) throw res.error;
        count = res.count;
        return res;
      }));
      if (typeof count !== "number" || rows.length < count) {
        console.warn(`[Supabase] price-list pre-image was cut short (${rows.length} of ${count ?? "?"}) — writing every row`);
        return null;
      }
      return rows;
    } catch (e: any) {
      console.warn(`[Supabase] price-list pre-image threw (${e?.message || e}) — writing every row`);
      return null;
    }
  }

  /**
   * Tell the other devices the price list moved.
   *
   * ── Why this exists ───────────────────────────────────────────────────
   * The web app subscribes to `price_list_change_signal` and NOT to
   * `tally_price_list_imports` (MKCP MOB2 web-dashboard/src/App.tsx:478-497:
   * that table is outside the supabase_realtime publication and has no SELECT
   * policy, and granting one would expose the whole cost book). The signal is
   * a deliberately contentless row.
   *
   * Only ONE of the two writers was bumping it. `api/price-list.ts`'s POST —
   * the file-import path the owner has stopped using — upserts the row; this
   * agent's Tally pull writes `tally_price_list` directly and bumped nothing.
   * Measured 15-Sep-2026: the pull had just written 498 current rows / 488
   * items stamped 08:08 UTC with a matching `scope='price_list'` refresh
   * command marked done, while the signal still read 14-Sep 11:34. So the
   * live push worked only for the half of the system nobody uses, and a
   * second device open during a pull was never told to refetch. A display
   * that silently does nothing is this project's house failure mode.
   *
   * ── The shape is the import path's shape, on purpose (G1) ─────────────
   * Same table, same three columns, same `onConflict: "company"` upsert onto
   * the single per-company row. If the two writers diverged the web side
   * could not tell which produced a given row. `item_count` is the number of
   * DISTINCT ITEMS, matching what the import path's row count means there
   * (one current price per item) and what `/api/tally/sync-price-list`
   * already reports as `items` — not `mapped.length`, which for a pull is the
   * whole dated history (~4,254 revisions) and would make "488 prices
   * updated" read as 4,254.
   *
   * ── Non-fatal, and after the upserts ──────────────────────────────────
   * Exactly as the import path reasons: the prices are already committed by
   * the time this runs, so failing the sync over a missed notification would
   * report a failure that did not happen. The client's wake-on-return refetch
   * is the actual guarantee; this is the latency optimisation on top of it.
   *
   * NOT OBSERVED LIVE. This machine is MKCP_TALLY_ROLE=sandbox and may not
   * write to Supabase, so the bump itself has never been watched landing.
   * What is verified is the write shape, pinned in
   * server/scripts/test-price-list-signal.ts, and the live facts above
   * (read-only SQL): the table is a BASE TABLE keyed on `company`, holds
   * exactly one row, and IS in the supabase_realtime publication.
   */
  private async bumpPriceListSignal(company: string, itemCount: number): Promise<void> {
    if (!this.client) return;
    try {
      const { error } = await this.client
        .from("price_list_change_signal")
        .upsert(priceListSignalRow(company, itemCount), { onConflict: "company" });
      if (error) console.warn(`[Supabase] price-list change signal not sent: ${error.message}`);
      else console.log(`[Supabase] ✓ price-list change signal bumped (${itemCount} items)`);
    } catch (e: any) {
      console.warn(`[Supabase] price-list change signal not sent: ${e?.message ?? e}`);
    }
  }

  /**
   * Mirror Tally's dated GST rates, for items AND stock groups.
   *
   * Both scopes, because a rate resolves item-first then up the stock-group
   * tree: only 36 of 489 items declare their own, 453 inherit. Storing just
   * the item level loses the rate for 93% of the catalogue.
   *
   * ⚠ Also depends on migration 027. Same caveat as above.
   */
  async syncGstRates(
    rows: Array<{
      scope: "item" | "stock_group"; name: string; effectiveFrom: string;
      gstRate: number; cgst: number; sgst: number; igst: number;
      taxability: string; parent?: string;
    }>,
    company: string,
  ): Promise<number | undefined> {
    if (!this.client) return undefined;
    if (!rows.length) return 0;
    const t0 = Date.now();
    const mapped = rows.map((r) => ({ ...gstRateRow(r, company), synced_at: new Date().toISOString() }));
    /* Every row is still written — the web shows the newest synced_at as how
       fresh Tally's rate answer is (engine/gstMaster.ts) — but the pass now
       reports how many rows actually differ, so the masters history row can
       carry an honest `changed` (the dataset reads this table). Undefined =
       the pre-image could not be read. */
    const keyOf = (r: Record<string, unknown>) => `${r.scope}|${r.name}|${r.effective_from}`;
    const prior = await this.priorRowsByKey(
      "tally_gst_rates",
      company,
      /* `company` is in the list because the comparison walks every column of the row about to be written: without it the stored side had no
         company, every row compared as different, and every masters pass reported ~114 changed GST rows that had not moved (found 28-Nov-2026
         from the live history: changed was 114 on pass after pass with nothing edited). */
      "company,scope,name,effective_from,gst_rate,cgst_rate,sgst_rate,igst_rate,taxability,parent",
      keyOf,
      ["scope", "name", "effective_from"],
    );
    const diff = diffMasterRows(mapped, prior, keyOf);
    /* Write what differs, plus one row stamped now, so the newest synced_at (how fresh Tally's answer is) still moves on every pass. */
    const toWrite = withFreshnessStamp(mapped, diff.toWrite);
    await this.batchAndUpsertOn("tally_gst_rates", toWrite, "company,scope,name,effective_from");
    console.log(`[Supabase] ✓ Synced ${mapped.length} GST rate rows${diff.changed !== undefined ? `, ${diff.changed} changed` : ""} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    return diff.changed;
  }

  /** batchAndUpsert, but with an explicit conflict target rather than `guid`. */
  private async batchAndUpsertOn(table: string, rows: any[], conflictCol: string): Promise<void> {
    if (!this.client || rows.length === 0) return;
    const BATCH_SIZE = 200;
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      await this.upsertBatch(table, rows.slice(i, i + BATCH_SIZE), conflictCol);
    }
  }

  /**
   * Clear the cloud draft. Separated from {@link syncOrderDraftLines} because
   * an empty array used to mean "wipe everything", and that is far too
   * destructive a thing to express by omission — the desktop's draft store has
   * no writers, so every call was the empty one and the wipe was the ONLY
   * reachable branch. Clearing is now something a caller has to ask for.
   */
  async clearOrderDraftLines(company: string): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.from("order_draft_lines").delete().eq("company", company);
    } catch { /* swallow — clean-slate is best-effort */ }
  }

  async syncOrderDraftLines(lines: any[], company: string): Promise<void> {
    if (!this.client) return;
    if (!lines || lines.length === 0) {
      // Deliberately a no-op, NOT a wipe — see clearOrderDraftLines above.
      return;
    }

    const t0 = Date.now();
    try {
      const mapped = lines.map((l) => ({
        company,
        item_id: l.itemId,
        item_name: l.itemName,
        base_unit: l.baseUnit,
        pkg_unit: l.pkgUnit,
        units_per_pkg: l.unitsPerPkg,
        qty_base: l.qtyBase,
        rate_per_base: l.ratePerBase,
        updated_at: new Date().toISOString(),
        synced_at: new Date().toISOString(),
      }));

      // Upsert is safe under concurrent calls (idempotent per unique key).
      // Then delete rows whose item_id is no longer in the current draft.
      // This avoids the DELETE-then-INSERT race that caused duplicate-key errors
      // when two concurrent config syncs ran simultaneously.
      await this.upsertBatch("order_draft_lines", mapped, "company,item_id");
      const currentIds = mapped.map(r => r.item_id).filter(Boolean);
      if (currentIds.length > 0) {
        const { error } = await this.client
          .from("order_draft_lines")
          .delete()
          .eq("company", company)
          .not("item_id", "in", postgrestInList(currentIds));   // S-7: each id quoted and escaped
        if (error) console.warn(`[Supabase] order_draft_lines orphan delete: ${error.message}`);
      }
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`[Supabase] ✓ Synced ${mapped.length} order draft lines (${elapsed}s)`);
    } catch (e: any) {
      console.error(`[Supabase] Order draft lines sync failed: ${e.message}`);
      throw e;
    }
  }

  async syncVoucherOverrides(overrides: Record<string, any>, company: string): Promise<void> {
    if (!this.client) return;
    if (!overrides || Object.keys(overrides).length === 0) return;

    const t0 = Date.now();
    try {
      const mapped = Object.entries(overrides).map(([voucherId, override]: [string, any]) => ({
        voucher_id: voucherId,
        company,
        status: override.status || null,
        scheduled_date: override.scheduledDate || null,
        notes: override.notes || null,
        follow_ups: override.followUps || [],
        updated_at: new Date().toISOString(),
        synced_at: new Date().toISOString(),
      }));

      const BATCH = 200;
      for (let i = 0; i < mapped.length; i += BATCH) {
        const batch = mapped.slice(i, i + BATCH);
        const { error } = await this.client.from("voucher_overrides").upsert(batch, {
          onConflict: "company,voucher_id",
        });
        if (error) throw new Error(error.message);
      }
      await this.deleteOrphans("voucher_overrides", company, "voucher_id", mapped.map(r => r.voucher_id));
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`[Supabase] ✓ Synced ${mapped.length} voucher overrides (${elapsed}s)`);
    } catch (e: any) {
      console.error(`[Supabase] Voucher overrides sync failed: ${e.message}`);
      throw e;
    }
  }
}
