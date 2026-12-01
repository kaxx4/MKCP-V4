/**
 * The ERP mirror's trimmed voucher-list read (Guid, Date, AlterID, VoucherTypeName for every voucher, no entry blocks), in a module of its own so that
 * both the ERP mirror sync (which re-exports all of this) and the deletion check (deletionCheck.ts) can use it without the deletion
 * check importing the ERP mirror sync (a guard in test-erp-mirror-sync keeps that file's importers to the single-primary runner).
 *
 * READ ONLY. This file holds the one Tally read request, built by the existing `buildChangedVoucherXml` and sent through `tallyPost`, and the parsing
 * of its reply. It writes nothing to Tally and nothing to any database; test-deletion-check pins that. The text and behaviour are moved unchanged from
 * the ERP mirror sync (`tallyMirrorReads().highest()`), so the request bytes are the same.
 */
import type { CollectionDef } from "../../types.js";
import { tallyPost } from "../../tally.js";
import { buildChangedVoucherXml } from "../xmlBuilder.js";
import { convertVouchers } from "../../converters/convert.js";

/** Only the AlterID and date of every voucher: the cheap read for the mark (about 4 s on the live books). */
export const ERP_MIRROR_MARK_DEF: CollectionDef = {
  name: "erpMirrorMark",
  tallyCollection: "Voucher",
  metadataType: "Voucher",
  category: "transaction",
  /* Guid too (0119): the nightly check compares the mirror key by key (A11). VoucherTypeName (D-M.279): so the check can see a whole type missing. */
  fetch: ["AlterID", "Date", "Guid", "VoucherTypeName"],
  timeout: 120_000,
  parallel: false,
};

export const isoOf = (yyyymmdd: unknown): string | null => {
  const d = String(yyyymmdd ?? "").replace(/\D/g, "");
  return d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : null;
};

/** One voucher as the nightly check sends it: key, ISO date, AlterID (raw; the database checks each). */
export interface DayCheckVoucher { k: string; d: string | null; a: number | null; /** voucher type, for the type-vanished guard only; never sent to the database */ t?: string | null }

/** Throws unless the parsed reply is a collection (an error envelope is never "empty"). */
export function assertParsedCollection(parsed: any, what: string): any {
  const data = parsed?.ENVELOPE?.BODY?.DATA;
  if (data === undefined || data === null || typeof data !== "object" || !("COLLECTION" in data)) {
    throw new Error(`Tally's answer to ${what} has no collection in it, so it is not a list of vouchers`);
  }
  return parsed;
}

export type ListPost = (url: string, xml: string, timeoutMs: number, raw: boolean) => Promise<any>;

/** Tally's highest voucher AlterID now, the latest voucher date, the voucher count, the count per day, and every voucher's key, date, AlterID and type. */
export async function readVoucherList(tallyUrl: string, company: string, post: ListPost = (u, x, t, r) => tallyPost(u, x, t, r)): Promise<{
  alterId: number; latestDate: string | null; count: number; byDay: Record<string, number>; vouchers: DayCheckVoucher[]; undated: number }> {
  const parsed = assertParsedCollection(await post(tallyUrl, buildChangedVoucherXml(ERP_MIRROR_MARK_DEF, company, 0), ERP_MIRROR_MARK_DEF.timeout, false), "the AlterID read");
  const list = convertVouchers(parsed).tallymessage;
  let alterId = 0, latest: string | null = null, undated = 0;
  const byDay: Record<string, number> = {};
  const vouchers: DayCheckVoucher[] = [];
  for (const v of list) {
    if (Number(v.alterid) > alterId) alterId = Number(v.alterid);
    const d = isoOf(v.date);
    if (!d) undated++;
    if (d) byDay[d] = (byDay[d] ?? 0) + 1;
    if (d && (!latest || d > latest)) latest = d;
    const a = String(v.alterid ?? "").trim();
    /* Tally never gives an AlterID of 0, and the converter turns a missing one into 0: so 0 is "missing". */
    vouchers.push({ k: String(v.guid ?? "").trim(), d, a: /^\d+$/.test(a) && Number(a) > 0 ? Number(a) : null, t: String(v.vouchertypename ?? "").trim() || null });
  }
  /* Review 1-5 item 5: vouchers with no AlterID on any of them is a read
     that did not work (G7), not a mark of 0 to read everything above. */
  if (list.length > 0 && !(alterId > 0)) throw new Error(`refused: the AlterID read returned ${list.length} vouchers and no AlterID on any of them, so there is no mark; nothing is read or swapped`);
  return { alterId, latestDate: latest, count: list.length, byDay, vouchers, undated };
}
