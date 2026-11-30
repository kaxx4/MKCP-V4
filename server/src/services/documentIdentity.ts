/**
 * JOB: the rule "a number Tally already holds is never pushed again as a new voucher, whatever the type" (P1.3, v3 task 1.2, owner 30-Nov-2026).
 * Pure: no Tally, no Supabase. The 17-Nov-2026 incident (delivery note 526/QUOTE-26-27 sent again for another party, same REMOTEID, so Tally
 * ALTERED the first party's voucher) happened in a type the counter does not number and that is not party-keyed, so `numberTakenBy`
 * (voucherSeries.ts) never looked at it: that check covers the counter's types (Sales, Payment, Receipt, Contra, Journal, Stock Journal) and
 * Purchase and Debit Note. This covers every other type that carries a number (Delivery Note, Sales Order, Sales Order Note, Credit Note,
 * Purchase Order, Receipt Note and the rest): the same number, for the same type, in the same financial year, is taken, for ANY party.
 *
 * Drift from the plan: v3 says "refuse when a mirror voucher with the same number and a DIFFERENT REMOTEID exists". Tally does not export a
 * REMOTEID (it renders the voucher's GUID in that place, remoteId.ts), so the agent cannot read the other voucher's REMOTEID at all. It judges
 * by what it can read: a Create is by definition a new document, so a number Tally holds for the type and year blocks it. The one honest
 * re-send of the same document (a job whose reply was lost) is settled earlier in `processJob` by reading Tally for the voucher, before this
 * check is reached, and an Alter is never judged here (it addresses its own voucher by REMOTEID).
 *
 * A row with no date counts as the same year, and a number that differs only in letter case or padding spaces is the same number (Tally keeps what
 * was typed): what cannot be told apart is treated as taken, never as free.
 */
import { financialYearOf } from "./remoteId.js";
import { indiaDateOf, type TakenVoucher } from "./voucherSeries.js";

const clean = (s: string | null | undefined): string => String(s ?? "").trim().toUpperCase();
const isoDay = (s: string | null | undefined): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

/**
 * The number found in Tally that this Create would collide with, or null. `taken` is the list for the payload's own type (the reader asks Tally by
 * type name), so only the number and the year are compared here; the party is deliberately NOT compared.
 */
export function documentNumberHeld(
  p: { voucherType: string; voucherNumber?: string | null; date?: string | null },
  taken: ReadonlyArray<string | TakenVoucher>,
): string | null {
  const number = clean(p.voucherNumber);
  if (!number) return null;
  const fy = financialYearOf(isoDay(p.date) ? p.date : indiaDateOf());
  for (const row of taken) {
    const t: TakenVoucher = typeof row === "string" ? { number: row } : row;
    if (clean(t.number) !== number) continue;
    if (isoDay(t.date) && financialYearOf(t.date) !== fy) continue;
    return String(t.number);
  }
  return null;
}

/** The words a job fails with when its number is held. Plain English; says that nothing was sent. */
export function numberHeldWords(p: { voucherType: string; voucherNumber?: string | null }, heldAs: string): string {
  return `Not sent: ${p.voucherType} number ${String(p.voucherNumber ?? "").trim()} is already used in Tally (as ${heldAs}). Pushing it would overwrite that voucher or double it. Nothing is in the books from this job.`;
}
