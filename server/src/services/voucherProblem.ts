/**
 * JOB: say whether a converted voucher (convertVouchers output) can be trusted as read, or why not. One definition for the ERP mirror's staging and for the
 * one-voucher write after a push (P2.7), so the two can never disagree; moved here unchanged from the ERP mirror sync module, which still exports both names.
 */

export const isoOf = (yyyymmdd: unknown): string | null => {
  const d = String(yyyymmdd ?? "").replace(/\D/g, "");
  return d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : null;
};

/** Voucher types that always carry ledger lines (inventory-only types such as orders and notes do not). */
const ACCOUNTING_TYPE = /^(sales|purchase|receipt|payment|contra|journal|credit note|debit note)\b/i;
const NOT_ACCOUNTING = /order|delivery|receipt note|rejection|memo|stock|physical/i;
export const isAccountingType = (t: string | null) => !!t && ACCOUNTING_TYPE.test(t) && !NOT_ACCOUNTING.test(t);

/**
 * Pure: why this converted voucher cannot be trusted as read, or null. An
 * empty placeholder line (no ledger name) is what Tally sends for a big pull
 * it truncated; an accounting voucher with no lines at all is the same failure.
 */
export function voucherProblem(v: any): string | null {
  if (!String(v?.guid ?? "").trim()) return "no GUID";
  if (!isoOf(v?.date)) return "a date that did not parse";
  const lines = Array.isArray(v.allledgerentries) ? v.allledgerentries : [];
  /* D-M.292 (go-live night, 15-Nov-2026): Tally keeps a CANCELLED voucher as one ledger line with no name and amount 0 (5 such vouchers in the live
     books; the first full run stopped on one of 28-Apr). That line is the voucher as stored, not a truncated pull, so it is kept as read. Every other
     empty line, and an empty line with an amount on a cancelled voucher, still fails the run. */
  const type = String(v.vouchertypename ?? "").trim() || null;
  const namelessZero = (e: any) => !String(e?.ledgername ?? "").trim() && Math.abs(Number(String(e?.amount ?? "0").replace(/,/g, "")) || 0) === 0;
  const cancelledShape = (e: any) => v.iscancelled === true && namelessZero(e);
  /* D-M.297 (go-live night, 15-Nov-2026): a stock-only voucher (Stock Journal, Delivery Note, Physical Stock: types that may carry no ledger lines at all) is
     kept by Tally as ONE nameless line of 0: no accounts, not a truncated pull (one Stock Journal of 30-Oct stopped the full run). Only that exact shape on a
     type that is not an accounting type: an accounting voucher with it, a second line, or an amount still fails the run. */
  const stockOnlyShape = !isAccountingType(type) && lines.length === 1 && namelessZero(lines[0]);
  if (!stockOnlyShape && lines.some((e: any) => !String(e?.ledgername ?? "").trim() && !cancelledShape(e))) return "an empty ledger line (a placeholder)";
  if (v.iscancelled !== true && lines.length === 0 && isAccountingType(type)) return `no ledger lines on a ${type}`;
  return null;
}

