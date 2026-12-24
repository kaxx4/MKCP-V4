/**
 * The only sanctioned way to write a voucher into Tally.
 *
 *   resolve masters → guard → build → push → READ BACK → diff → report
 *
 * The read-back is not optional. Tally accepts several kinds of wrong voucher
 * silently (a mistyped ledger, a unit that isn't the item's own), returning
 * CREATED=1 while the voucher lands incomplete. `CREATED=1` therefore proves
 * acceptance, never correctness — only a field-by-field diff of what Tally
 * actually stored does that.
 */
import { tallyPost } from "../tally.js";
import { buildVoucherImportXml, parseImportResponse, partyIdentity, type PartyIdentity } from "./voucherPusher.js";
import { loadMasters, gstRateFor, hsnFor, type TallyMasters } from "./tallyMasters.js";
import { guardVoucher, isInwardSupply, partyIsOverwritten, type GuardContext } from "./pushGuard.js";
import { loadOpenBills } from "./billSettlement.js";
import { nextFreeNumber, takenNumbers } from "./voucherNumbering.js";
import { withTally, withTallyHold } from "./tallyGate.js";
import { supabaseClient } from "./supabaseClient.js";
import { financialYearOf } from "./remoteId.js";
import type { VoucherPayload, PushResult } from "../types.js";
import { refuseCompanyWrite } from "./tallyRole.js";
import { afterReadBack } from "./pushMirror.js";

/**
 * Every voucher number the mirror already holds for one type, in the same
 * financial year as `date` — for the override duplicate check in `pushGuard`.
 *
 * Read ONLY when a payload carries `numberOverride` (see `types.ts`), never on
 * an ordinary auto-numbered push — a mirror read on every single push was not
 * worth it, and an auto-assigned number was just learned from this same mirror
 * a moment ago so a collision there is already unlikely. A typed-in override
 * has no such guarantee, which is the whole reason this exists.
 *
 * Returns null (not an empty set) on any failure — offline, no service key, a
 * query error — so the guard can tell "checked, none found" from "could not
 * check" and warn rather than silently pass (G7).
 */
/** An ilike pattern that matches exactly this text (its % _ and \ escaped). */
export function ilikeExact(text: string): string {
  return text.replace(/[\\%_]/g, (c) => "\\" + c);
}

async function existingNumbersForOverride(
  company: string, voucherType: string, date: string, voucherNumber: string,
): Promise<Set<string> | null> {
  const client = supabaseClient();
  if (!client) return null;
  const fy = financialYearOf(date);
  const startYear = parseInt(fy.slice(0, 4), 10);
  if (!startYear) return null;
  const fyStart = `${startYear}-04-01`;
  const fyEnd = `${startYear + 1}-04-01`;
  try {
    const { data, error } = await client
      .from("tally_vouchers")
      .select("voucher_number")
      .eq("company", company)
      .ilike("voucher_type", voucherType)
      .gte("date", fyStart)
      .lt("date", fyEnd)
      // Ask only about the one number being typed. A plain read of every number
      // stopped at 1,000 rows (the server's page size) while Sales and Payment
      // were already past that, so a duplicate could pass (deep audit 2 S4,
      // owner yes 6-Dec-2026). ilike = same number in any case; wildcards escaped.
      .ilike("voucher_number", ilikeExact(voucherNumber.trim()))
      .limit(1);
    if (error) throw error;
    return new Set(
      (data ?? [])
        .map((r: { voucher_number?: string | null }) => String(r.voucher_number ?? "").trim().toUpperCase())
        .filter(Boolean),
    );
  } catch (e) {
    console.warn(`[safePush] could not load existing ${voucherType} numbers from the mirror for the override check: ${(e as Error).message}`);
    return null;
  }
}

export interface SafePushResult {
  ok: boolean;
  stage: "guard" | "push" | "verify" | "done";
  voucherId: string | null;
  errors: string[];
  warnings: string[];
  /** Fields Tally stored differently from what we sent. Empty means exact. */
  differences: string[];
  /** The AlterID of the voucher just booked, from the same read-back (25-Dec-2026). Null when Tally did not return one for THIS voucher; absent when nothing was read back. */
  alterId?: number | null;
  /** Kept for the audit trail — the exact bytes sent and Tally's verbatim reply. */
  requestXml?: string;
  responseXml?: string;
  pushResult?: PushResult;
}

import { escapeXml as escXml, readTag, parseTallyAmount, tallyDateInt, decodeXmlEntities, tdlString } from "./xml.js";

/* One reader for every field (xml.ts): exact tag, entity-decoded, CDATA-aware. */
const unesc = decodeXmlEntities;
const fld = readTag;
const lead = (s: string) => parseTallyAmount(s) ?? NaN;
/**
 * Sub-lists of a voucher, EMPTY ONES DROPPED.
 *
 * A Collection read-back emits placeholder `<ALLINVENTORYENTRIES.LIST></...>`
 * elements even on vouchers that carry no stock at all, so counting raw matches
 * reports a Receipt as having one stock line and fails an otherwise perfect
 * voucher. Only blocks with at least one populated tag are real.
 */
const listOf = (b: string, t: string) =>
  [...b.matchAll(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`, "g"))]
    .map(m => m[1])
    .filter(x => /<[A-Z0-9_.]+>[^<\s]/.test(x));
const r2 = (x: number) => Math.round(x * 100) / 100;
const signed = (a: number, dr: boolean) => r2(dr ? -Math.abs(a) : Math.abs(a));

/**
 * Read back the vouchers for one date.
 *
 * Deliberately a Collection with a TDL date filter rather than the Day Book
 * report. Day Book on this install **ignores `SVFROMDATE`/`SVTODATE` entirely**
 * and always returns Tally's own current date — which silently broke read-back
 * the moment the calendar rolled past the date Tally was sitting on. A
 * verification step that can be defeated by a date change is not a verification
 * step.
 *
 * `only` narrows the read inside Tally (task 1-3, 5-Nov-2026): a whole day on
 * the dummy company grew to 960 KB and took up to 190 s per read, past the
 * 180 s timeout. Filtering on the voucher type only removes wrong candidates:
 * a voucher of another type is never this one, yet the number and narration
 * matches below did not check the type before, so this also stops a Receipt
 * being taken for a Payment with the same number (so the number match now
 * also requires the type). Tally's string `=` ignores case (proved on the dummy,
 * 5-Nov-2026: "Sales" finds the SALES master's vouchers). The number is filtered only by a
 * caller that matches by number alone (the ERP agent's read-back), never by
 * the verify step here, whose narration and money fallbacks need the
 * vouchers without the number.
 */
export function vouchersOnDateXml(company: string, isoDate: string, only?: { voucherType?: string; voucherNumber?: string }): string {
  const stamp = tallyDateInt(isoDate);
  const extra = [
    only?.voucherType ? ` AND ($VoucherTypeName = ${tdlString(only.voucherType)})` : "",
    only?.voucherNumber ? ` AND ($VoucherNumber = ${tdlString(only.voucherNumber)})` : "",
  ].join("");
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>MkVerify</ID></HEADER>
<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
<SVCURRENTCOMPANY>${escXml(company)}</SVCURRENTCOMPANY></STATICVARIABLES>
<TDL><TDLMESSAGE>
<COLLECTION NAME="MkVerify" ISMODIFY="No">
<TYPE>Voucher</TYPE>
<NATIVEMETHOD>Date</NATIVEMETHOD><NATIVEMETHOD>VoucherNumber</NATIVEMETHOD>
<NATIVEMETHOD>VoucherTypeName</NATIVEMETHOD><NATIVEMETHOD>Narration</NATIVEMETHOD>
<NATIVEMETHOD>PartyLedgerName</NATIVEMETHOD><NATIVEMETHOD>IsCancelled</NATIVEMETHOD>
<NATIVEMETHOD>AllLedgerEntries</NATIVEMETHOD><NATIVEMETHOD>LedgerEntries</NATIVEMETHOD>
<NATIVEMETHOD>AllInventoryEntries</NATIVEMETHOD>
<NATIVEMETHOD>Address</NATIVEMETHOD><NATIVEMETHOD>BasicBuyerAddress</NATIVEMETHOD>
<NATIVEMETHOD>PartyMailingName</NATIVEMETHOD><NATIVEMETHOD>ConsigneeMailingName</NATIVEMETHOD>
<NATIVEMETHOD>BasicBuyerName</NATIVEMETHOD><NATIVEMETHOD>PartyGSTIN</NATIVEMETHOD>
<NATIVEMETHOD>ConsigneeGSTIN</NATIVEMETHOD><NATIVEMETHOD>StateName</NATIVEMETHOD>
<NATIVEMETHOD>ConsigneeStateName</NATIVEMETHOD><NATIVEMETHOD>PlaceOfSupply</NATIVEMETHOD>
<NATIVEMETHOD>PartyPincode</NATIVEMETHOD><NATIVEMETHOD>ConsigneePinCode</NATIVEMETHOD>
<NATIVEMETHOD>CountryOfResidence</NATIVEMETHOD><NATIVEMETHOD>ConsigneeCountryName</NATIVEMETHOD>
<NATIVEMETHOD>GSTRegistrationType</NATIVEMETHOD><NATIVEMETHOD>AlterID</NATIVEMETHOD>
<FILTER>MkVerifyDate</FILTER>
</COLLECTION>
<SYSTEM TYPE="Formulae" NAME="MkVerifyDate">(($$YearOfDate:$Date * 10000 + $$MonthOfDate:$Date * 100 + $$DayOfDate:$Date) = ${stamp})${extra}</SYSTEM>
</TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
}

/**
 * The AlterID of one voucher block, only when the block is the voucher Tally's own reply named (`masterId`). Anything else is null, never 0 and never
 * another voucher's. The read-back names AlterID since 25-Dec-2026: every filtered read makes Tally look through the whole year's vouchers (7.5 to 8 s
 * on 4,592 of them), so asking for it here saves the ERP agent a third such look per push (`stampXml`, now only the fallback).
 */
export function alterIdOf(block: string, masterId: string | null | undefined): number | null {
  if (!masterId || readTag(block, "MASTERID").trim() !== String(masterId).trim()) return null;
  const a = readTag(block, "ALTERID").trim();
  return /^\d{1,18}$/.test(a) && Number(a) > 0 ? Number(a) : null;
}

/** Diff what Tally stored against what we intended to send. */
export function diffStored(p: VoucherPayload, v: string): string[] {
  const out: string[] = [];
  const eq = (a: number, b: number) => Math.abs(a - b) < 0.02;

  const stored = [...listOf(v, "LEDGERENTRIES\\.LIST"), ...listOf(v, "ALLLEDGERENTRIES\\.LIST")];
  for (const e of p.ledgerEntries ?? []) {
    // A line with an explicit signedAmount is emitted verbatim, so that is what
    // must come back — deriving the sign again would compare against a value
    // that was never sent.
    const want = e.signedAmount !== undefined ? e.signedAmount : signed(e.amount, e.isDeemedPositive);
    const hit = stored.find(x => fld(x, "LEDGERNAME") === e.ledgerName && eq(lead(fld(x, "AMOUNT")), want));
    if (!hit) {
      const named = stored.find(x => fld(x, "LEDGERNAME") === e.ledgerName);
      out.push(named
        ? `ledger "${e.ledgerName}": sent ${want}, stored ${lead(fld(named, "AMOUNT"))}`
        : `ledger "${e.ledgerName}": NOT STORED — Tally discarded it`);
      continue;
    }
    /* PAY-P1, 1-Oct-2026: an `On Account` sent on a ledger that keeps no
       bills (SALARY & BONUS, Indirect Expenses) is dropped by Tally while the
       voucher and its money land intact. Reporting that as a difference failed
       vouchers that were in the books (push_queue 25-Sep, 1922-1926/26-27:
       "bill ref "On Account" … NOT STORED") and the operator archived them.
       Skipped only when Tally stored NO allocation on the line at all and we
       sent nothing but On Account — an Agst Ref is always checked. */
    const storedBills = listOf(hit, "BILLALLOCATIONS\\.LIST").filter(x => fld(x, "NAME") || fld(x, "BILLTYPE"));
    const droppedOnAccountOnly = storedBills.length === 0 &&
      (e.billAllocations ?? []).every(b => b.billType === "On Account");
    for (const b of droppedOnAccountOnly ? [] : e.billAllocations ?? []) {
      /* XML-P1: an On Account allocation has NO name in Tally — it is stored
         `<NAME/>` + `<BILLTYPE>On Account</BILLTYPE>` whatever name was sent
         (server/data/push-fidelity-S1/S2/S7). Matched by name it read "NOT
         STORED" on bill-wise parties too (TOGO, PARTY 909, PARTY 910 — archived
         push_queue failures the mirror later showed were booked). By type. */
      const bh = /^on account$/i.test(b.billType)
        ? listOf(hit, "BILLALLOCATIONS\\.LIST").find(x => /^on account$/i.test(fld(x, "BILLTYPE")) && eq(lead(fld(x, "AMOUNT")), signed(b.amount, e.isDeemedPositive)))
          ?? listOf(hit, "BILLALLOCATIONS\\.LIST").find(x => /^on account$/i.test(fld(x, "BILLTYPE")))
        : listOf(hit, "BILLALLOCATIONS\\.LIST").find(x => fld(x, "NAME") === b.name);
      if (!bh) { out.push(`bill ref "${b.name}" on "${e.ledgerName}": NOT STORED`); continue; }
      if (fld(bh, "BILLTYPE") !== b.billType) out.push(`bill "${b.name}": type sent ${b.billType}, stored ${fld(bh, "BILLTYPE")}`);
      if (!eq(lead(fld(bh, "AMOUNT")), signed(b.amount, e.isDeemedPositive))) out.push(`bill "${b.name}": amount mismatch`);
    }
    if (e.bankAllocation) {
      const ba = listOf(hit, "BANKALLOCATIONS\\.LIST").find(x => x.trim().length > 5);
      if (!ba) out.push(`bank instrument on "${e.ledgerName}": NOT STORED — Tally will prompt on this voucher`);
      else if (fld(ba, "INSTRUMENTNUMBER") !== e.bankAllocation.instrumentNumber)
        out.push(`bank UTR: sent "${e.bankAllocation.instrumentNumber}", stored "${fld(ba, "INSTRUMENTNUMBER")}"`);
    }
  }

  const inv = storedInventoryLines(v);
  const sent = p.inventoryEntries ?? [];
  if (inv.length !== sent.length) out.push(`stock lines: sent ${sent.length}, stored ${inv.length}`);
  // Consume each stored line at most once. The same item legitimately appears
  // twice on one bill (two rates, two batches); matching by name alone compared
  // both sent lines against the first stored one and reported a false mismatch.
  const unclaimed = [...inv];
  for (const l of sent) {
    const want = signed(l.amount, l.isDeemedPositive);
    let idx = unclaimed.findIndex(x => fld(x, "STOCKITEMNAME") === l.stockItemName && eq(lead(fld(x, "AMOUNT")), want));
    if (idx < 0) idx = unclaimed.findIndex(x => fld(x, "STOCKITEMNAME") === l.stockItemName);
    const hit = idx >= 0 ? unclaimed.splice(idx, 1)[0] : undefined;
    if (!hit) { out.push(`item "${l.stockItemName}": NOT STORED`); continue; }
    if (!eq(lead(fld(hit, "AMOUNT")), signed(l.amount, l.isDeemedPositive)))
      out.push(`item "${l.stockItemName}": amount sent ${signed(l.amount, l.isDeemedPositive)}, stored ${lead(fld(hit, "AMOUNT"))}`);
    // A voided quantity is the signature of a wrong unit token.
    if (!eq(lead(fld(hit, "ACTUALQTY")), l.quantity))
      out.push(`item "${l.stockItemName}": qty sent ${l.quantity}, stored "${fld(hit, "ACTUALQTY")}"`);
    if (!eq(lead(fld(hit, "RATE")), l.rate))
      out.push(`item "${l.stockItemName}": rate sent ${l.rate}, stored "${fld(hit, "RATE")}"`);
    if (l.godownName && fld(hit, "GODOWNNAME") !== l.godownName)
      out.push(`item "${l.stockItemName}": godown not stored`);
    if (l.salesLedgerName && !listOf(hit, "ACCOUNTINGALLOCATIONS\\.LIST").some(a => fld(a, "LEDGERNAME") === l.salesLedgerName))
      out.push(`item "${l.stockItemName}": accounting ledger "${l.salesLedgerName}" NOT STORED — the posting is missing`);
  }
  return out;
}

/**
 * Did Tally store the bill-to / ship-to / GST identity we sent — and did every
 * stock line keep its GST rate?
 *
 * `diffStored` compares money and stock. It is blind to identity, which is how
 * three silent failures got through: no GST identity block (Sep-11), no party
 * address (Sep-19), and on 23-Sep an empty ship-to that broke the e-way bill
 * while every check passed. The owner's words: these "cannot be broken at any
 * point". So a voucher whose stored identity differs from what we sent now
 * fails verification here, on every push, not in a harness someone has to
 * remember to run.
 *
 * Compares against `partyIdentity` — the same value the builder rendered — so
 * the check can never drift from the build. Lines: each stock line we sent a
 * rate for must come back with that IGST rate on its RATEDETAILS.
 */
export function diffIdentity(p: VoucherPayload, masters: TallyMasters, v: string, sent?: PartyIdentity | null): string[] {
  const id = sent === undefined ? partyIdentity(p, masters) : sent;
  if (!id) return [];
  const out: string[] = [];
  const header = v
    .replace(/<ALLINVENTORYENTRIES\.LIST>[\s\S]*?<\/ALLINVENTORYENTRIES\.LIST>/g, "")
    .replace(/<INVENTORYENTRIES\.LIST>[\s\S]*?<\/INVENTORYENTRIES\.LIST>/g, "")
    .replace(/<ALLLEDGERENTRIES\.LIST>[\s\S]*?<\/ALLLEDGERENTRIES\.LIST>/g, "")
    .replace(/<LEDGERENTRIES\.LIST>[\s\S]*?<\/LEDGERENTRIES\.LIST>/g, "")
    .replace(/<EWAYBILLDETAILS\.LIST>[\s\S]*?<\/EWAYBILLDETAILS\.LIST>/g, "");
  const lines = (t: string) => [...header.matchAll(new RegExp(`<${t}\\.LIST[^>]*>([\\s\\S]*?)</${t}\\.LIST>`, "g"))]
    .flatMap(b => [...b[1].matchAll(new RegExp(`<${t}>([^<]*)</${t}>`, "g"))].map(x => unesc(x[1].trim())))
    .filter(Boolean);
  const same = (label: string, want: string, got: string) => {
    if (want.trim() !== got.trim()) out.push(`${label}: sent "${want}", stored "${got}"`);
  };
  same("bill-to name (PARTYMAILINGNAME)", id.mailingName, fld(header, "PARTYMAILINGNAME"));
  same("bill-to address", id.address.join(" | "), lines("ADDRESS").join(" | "));
  same("bill-to GSTIN", id.gstin, fld(header, "PARTYGSTIN"));
  same("bill-to state", id.state, fld(header, "STATENAME"));
  same("bill-to pincode", id.pincode, fld(header, "PARTYPINCODE"));
  same("place of supply", id.placeOfSupply, fld(header, "PLACEOFSUPPLY"));
  same("registration type", id.registrationType, fld(header, "GSTREGISTRATIONTYPE"));
  same("ship-to ledger (BASICBUYERNAME)", id.consigneeLedger, fld(header, "BASICBUYERNAME"));
  same("ship-to name", id.consignee.mailingName, fld(header, "CONSIGNEEMAILINGNAME"));
  same("ship-to address", id.consignee.address.join(" | "), lines("BASICBUYERADDRESS").join(" | "));
  same("ship-to GSTIN", id.consignee.gstin, fld(header, "CONSIGNEEGSTIN"));
  same("ship-to state", id.consignee.state, fld(header, "CONSIGNEESTATENAME"));
  same("ship-to pincode", id.consignee.pincode, fld(header, "CONSIGNEEPINCODE"));
  same("ship-to country", id.consignee.country, fld(header, "CONSIGNEECOUNTRYNAME"));

  // Line rates. Only lines we sent a rate for (outward, rate resolved).
  const stored = [...v.matchAll(/<ALLINVENTORYENTRIES\.LIST>([\s\S]*?)<\/ALLINVENTORYENTRIES\.LIST>/g)].map(m => m[1]);
  // Inward lines are built without rate details (buildVoucherImportXml passes
  // no masters to them), so there is nothing of ours to compare.
  for (const l of isInwardSupply(p.voucherType) ? [] : p.inventoryEntries ?? []) {
    const want = gstRateFor(masters, l.stockItemName, p.date).rate;
    if (!(want > 0)) continue;
    const blk = stored.find(b => fld(b, "STOCKITEMNAME") === l.stockItemName);
    if (!blk) continue;   // diffStored already reports a missing line
    const own = blk.replace(/<ACCOUNTINGALLOCATIONS\.LIST>[\s\S]*?<\/ACCOUNTINGALLOCATIONS\.LIST>/g, "");
    const igst = [...own.matchAll(/<RATEDETAILS\.LIST>([\s\S]*?)<\/RATEDETAILS\.LIST>/g)]
      .map(m => m[1]).find(b => fld(b, "GSTRATEDUTYHEAD") === "IGST");
    const got = igst ? lead(fld(igst, "GSTRATE")) : NaN;
    if (!(Math.abs(got - want) < 0.001)) {
      out.push(`item "${l.stockItemName}": GST rate sent ${want}%, stored ${Number.isNaN(got) ? "none — Tally will file it as 'Tax rate not specified'" : `${got}%`}`);
    }
    if (hsnFor(masters, l.stockItemName, p.date).code && !fld(own, "GSTHSNNAME")) out.push(`item "${l.stockItemName}": no HSN stored on the line`);
  }
  return out;
}

/** Voucher types compared as Tally does: the queue says "Sales", the master is "SALES" (review H1, 5-Nov-2026). The one case-free type compare. */
export const sameVoucherType = (a: string | undefined, b: string | undefined): boolean =>
  (a ?? "").trim().toUpperCase() === (b ?? "").trim().toUpperCase();

/**
 * The real ledger lines of a stored voucher (empty placeholder blocks dropped). ALLLEDGERENTRIES.LIST when it holds
 * anything, else the plain LEDGERENTRIES.LIST: never both, because the two can list the same lines and summing them
 * double-counts (repo CLAUDE.md, "Read ALLLEDGERENTRIES.LIST alone"). diffStored reads both lists together; this is
 * the stricter reading used to match a party and count lines.
 */
/**
 * The real stock lines of a stored voucher. ALLINVENTORYENTRIES.LIST when it holds anything (every invoice); else the
 * Stock Journal's two lists, INVENTORYENTRIESIN.LIST and INVENTORYENTRIESOUT.LIST (the spellings the Import uses; a
 * Stock Journal read back may name them INVENTORYENTRIES.IN.LIST / INVENTORYENTRIES.OUT.LIST, so both are accepted).
 * Never both families together, so a line is never counted twice.
 */
export function storedInventoryLines(v: string): string[] {
  const all = listOf(v, "ALLINVENTORYENTRIES\\.LIST");
  if (all.length) return all;
  return [
    ...listOf(v, "INVENTORYENTRIESIN\\.LIST"), ...listOf(v, "INVENTORYENTRIESOUT\\.LIST"),
    ...listOf(v, "INVENTORYENTRIES\\.IN\\.LIST"), ...listOf(v, "INVENTORYENTRIES\\.OUT\\.LIST"),
  ];
}

export function storedLedgerLines(v: string): string[] {
  const all = listOf(v, "ALLLEDGERENTRIES\\.LIST");
  return all.length ? all : listOf(v, "LEDGERENTRIES\\.LIST");
}
/** The ledger names on a stored voucher's lines, as storedLedgerLines reads them. */
export const voucherLedgerNames = (v: string): string[] => storedLedgerLines(v).map((x) => fld(x, "LEDGERNAME"));

/**
 * Is the stored voucher `v` the payload's party? One definition for every matcher that settles a job or a push
 * from a read of Tally (findInTally in erpJobAgent.ts and pickByMoney below).
 *
 * Tally overwrites the header party (PARTYLEDGERNAME) with the bank or cash ledger on Payment, Receipt and Contra
 * (PARTY_OVERWRITTEN in pushGuard.ts; seen on the dummy company 8-Nov-2026: a Receipt with header "HDFC BANK" and
 * the party on the credit line). For those three types the party is therefore matched on the ledger lines: a line
 * whose ledger name equals the payload party, compared exactly (case and spaces count). The stored voucher must also
 * hold exactly as many real lines as the payload sent, because diffStored accepts a subset and a combined voucher
 * (the same lines plus others) must not be taken for this one. Every other type keeps the header compare.
 *
 * Fail-safe edges, by design:
 *  - An empty payload party never matches on these three types, so the money fallback (pickByMoney) finds nothing;
 *    the number path in findInTally, which skips the party test when the payload has none, still works.
 *  - A child voucher type such as "Bank Receipt" is not one of the three names, so it keeps the header compare and,
 *    when Tally has overwritten its header with the bank, is not found. A miss leaves a job uncertain for a person;
 *    it is never settled on a guess.
 */
export function partyMatchesStored(p: Pick<VoucherPayload, "voucherType" | "partyLedgerName" | "ledgerEntries">, v: string): boolean {
  if (!partyIsOverwritten(p.voucherType)) return fld(v, "PARTYLEDGERNAME") === p.partyLedgerName;
  const party = p.partyLedgerName;
  if (!party) return false;
  const names = voucherLedgerNames(v);
  return names.length === (p.ledgerEntries ?? []).length && names.includes(party);
}

/**
 * The read-back's last resort, pulled out so a test can run it without a Tally:
 * the one voucher on the day that has our type and party and whose money matches
 * what we sent, or undefined. ONE candidate or none: two payments to one party
 * on one day for the same amount cannot be told apart from outside, and guessing
 * between them would report the other voucher's figures as this one's.
 */
export function pickByMoney(vouchers: string[], payload: VoucherPayload): string | undefined {
  const byMoney = vouchers.filter(
    (x) =>
      sameVoucherType(fld(x, "VOUCHERTYPENAME"), payload.voucherType) &&
      partyMatchesStored(payload, x) &&
      diffStored(payload, x).length === 0,
  );
  return byMoney.length === 1 ? byMoney[0] : undefined;
}

/**
 * A push is ONE held stretch of Tally (dummy run, 1-Dec-2026): the masters read, the Agst Ref bills read, the import, the read-back and any
 * list of taken numbers all happen inside one `withTallyHold`, so no background reader (the change watcher, the old mirror's polls, a scan)
 * can put a request between them, and none is on the wire when the push starts. Called again from inside the stretch (the renumbered retry
 * below, a bank plan's pushes), it simply runs: the hold is already ours.
 */
export function safePush(
  tallyUrl: string,
  company: string,
  payload: VoucherPayload,
  opts: { verify?: boolean } = {},
  /** Set only by the one recovery below, so it can never recurse twice. */
  retriedWithoutNumber = false,
): Promise<SafePushResult> {
  const mark = { importStarted: false };
  return withTallyHold(tallyUrl, `push ${payload.voucherType} ${payload.voucherNumber ?? ""}`,
    () => safePushHeld(tallyUrl, company, payload, opts, retriedWithoutNumber, mark))
    /* Deep audit 6-Dec F2: anything that throws before the import request is built into a send (the gate refusing, a masters or bills read
       failing) left NOTHING in Tally. Said so in its own error, the queue settles it as "not sent" instead of "reply lost" and never reads back. */
    .catch((e: unknown) => { if (!mark.importStarted && !(e instanceof NothingSentError)) throw new NothingSentError((e as Error)?.message ?? String(e), e); throw e; });
}

/** A push that stopped before its import request left the process: nothing reached Tally, so the caller must not treat it as a lost reply. */
export class NothingSentError extends Error {
  readonly cause: unknown;
  constructor(message: string, cause: unknown) { super(message); this.name = "NothingSentError"; this.cause = cause; }
}

async function safePushHeld(
  tallyUrl: string,
  company: string,
  payload: VoucherPayload,
  opts: { verify?: boolean } = {},
  retriedWithoutNumber = false,
  mark: { importStarted: boolean } = { importStarted: false },
): Promise<SafePushResult> {
  const verify = opts.verify !== false;

  // ── 0. Company. On a sandbox machine only the practice company may be written
  //      to. Refused before Tally is contacted or any XML is built. ─────────────
  const companyRefusal = refuseCompanyWrite(company);
  if (companyRefusal) {
    console.error(`🛑 [safePush] ${companyRefusal}`);
    return { ok: false, stage: "guard", voucherId: null, errors: [companyRefusal], warnings: [], differences: [] };
  }

  // ── 1. Guard ──────────────────────────────────────────────────────────────
  let masters = await loadMasters(tallyUrl, company);
  /* An Agst Ref is checked against Tally's own open bills BEFORE the push:
     Tally rewrites one that is not open for this party as a New Ref and
     reports success (TG-P20). Same Bills read bulkEntry already uses live.
     Loaded only when the voucher carries one — it is a full-book read. */
  const ctx: GuardContext = {};
  const hasAgstRef = (payload.ledgerEntries ?? []).some(e => (e.billAllocations ?? []).some(b => b.billType === "Agst Ref"));
  if (hasAgstRef && (payload.action ?? "Create") === "Create") {
    try { ctx.openBills = await loadOpenBills(tallyUrl, company); }
    catch (e) { console.warn(`[safePush] open bills could not be read (${(e as Error).message}) — the Agst Ref check falls back to the read-back.`); }
  }
  // See existingNumbersForOverride's header: only for an explicit override.
  if ((payload.action ?? "Create") === "Create" && payload.numberOverride && payload.voucherNumber?.trim()) {
    const existing = await existingNumbersForOverride(company, payload.voucherType, payload.date, payload.voucherNumber);
    if (existing) ctx.existingVoucherNumbers = existing;
  }
  let guard = guardVoucher(payload, masters, ctx);

  // The master cache has a ten-minute TTL, so a ledger or item created in Tally
  // moments ago is not in it yet and the guard rejects the voucher as "does not
  // exist". That window sits squarely inside the busiest hour of the day, when
  // a party is most likely to be created mid-flow. A missing-master rejection is
  // therefore worth one forced reload before it is believed.
  if (!guard.ok && guard.errors.some(e => /does not exist/i.test(e))) {
    masters = await loadMasters(tallyUrl, company, { force: true });
    const retried = guardVoucher(payload, masters, ctx);
    if (retried.ok) console.warn("[safePush] a master was missing from the cache; reloaded and the voucher now passes.");
    guard = retried;
  }

  if (!guard.ok) {
    return { ok: false, stage: "guard", voucherId: null, errors: guard.errors, warnings: guard.warnings, differences: [] };
  }
  for (const w of guard.warnings) console.warn(`[safePush] ${w}`);

  // ── 2. Build, and prove it is well-formed before it leaves the process.
  //      A malformed body makes Tally throw a modal that blocks its XML port
  //      until the application is restarted. ───────────────────────────────────
  let xml: string;
  try {
    // Masters carry the party's GST identity. Without them the voucher imports
    // cleanly but lands in the GSTR-1 exception bucket rather than B2B supplies.
    xml = buildVoucherImportXml(company, payload, masters);
  } catch (e) {
    return { ok: false, stage: "guard", voucherId: null, errors: [(e as Error).message], warnings: guard.warnings, differences: [] };
  }
  const wellFormed = checkWellFormed(xml);
  if (wellFormed) {
    return { ok: false, stage: "guard", voucherId: null, errors: [`Generated XML is malformed: ${wellFormed}`], warnings: guard.warnings, differences: [] };
  }

  /* The read-back request is built BEFORE the push (review M1, 5-Nov-2026):
     building it can refuse (a double quote cannot go in a TDL string), and a
     refusal after Tally has created the voucher would leave it booked and
     unverified. */
  let verifyXml: string;
  try {
    verifyXml = vouchersOnDateXml(company, payload.date, { voucherType: payload.voucherType });
  } catch (e) {
    return { ok: false, stage: "guard", voucherId: null, errors: [`The read-back request could not be built, so nothing was sent: ${(e as Error).message}`], warnings: guard.warnings, differences: [] };
  }

  // ── 3. Push ───────────────────────────────────────────────────────────────
  // Every write goes through the gate: one at a time, and refused outright if
  // a previous request left Tally behind a dialog. Two concurrent requests on a
  // single-threaded port is how a hang starts.
  const responseXml: string = await withTally(tallyUrl, `push ${payload.voucherType} ${payload.voucherNumber ?? ""}`,
    () => { mark.importStarted = true; return tallyPost(tallyUrl, xml, 60_000, true) as Promise<string>; });
  const result = parseImportResponse(responseXml);
  const count = (tag: string) => parseInt(new RegExp(`<${tag}>\\s*(\\d+)\\s*</${tag}>`).exec(responseXml)?.[1] ?? "0", 10);
  const exceptions = count("EXCEPTIONS");

  // Alter and Delete report on their own counters, not CREATED. Watch for the
  // dangerous case too: an Alter that comes back as a CREATE means Tally could
  // not find the voucher and made a duplicate instead of changing it.
  const action = payload.action ?? "Create";
  if (action === "Alter" && count("CREATED") > 0 && count("ALTERED") === 0) {
    return { ok: false, stage: "push", voucherId: null,
      errors: [`Asked Tally to ALTER, but it CREATED a duplicate instead — it could not find a voucher with remoteId "${payload.remoteId}". The duplicate is now in the books and needs removing.`],
      warnings: guard.warnings, differences: [], requestXml: xml, responseXml, pushResult: result };
  }
  // The mirror image of the trap above, and a false NEGATIVE rather than a false
  // positive: a Create whose REMOTEID already exists comes back
  // CREATED=0 ALTERED=1. Tally updated the existing voucher instead of making a
  // second one — which is precisely the idempotency a stable remoteId is for.
  // Reading that as a rejection makes the queue retry a voucher that is already
  // correctly in the books, and every retry "fails" the same way until the job
  // is marked failed.
  const createBecameAlter = action === "Create" && count("CREATED") === 0 && count("ALTERED") > 0;
  if (createBecameAlter) {
    console.warn(`[safePush] "${payload.voucherNumber ?? payload.remoteId}" already existed under this remoteId — Tally updated it rather than creating a duplicate.`);
  }

  const succeeded =
    // Cancel comes back as an alteration, not as its own count.
    action === "Alter" || action === "Cancel" ? count("ALTERED") > 0 :
    action === "Delete" ? count("DELETED") > 0 :
    result.success || createBecameAlter;

  if (action === "Delete") {
    return { ok: succeeded && exceptions === 0 && count("ERRORS") === 0,
      stage: succeeded ? "done" : "push", voucherId: null,
      errors: succeeded ? [] : [result.lineErrors[0] ?? `Delete failed — deleted=${count("DELETED")} errors=${count("ERRORS")}.`],
      warnings: guard.warnings, differences: [], requestXml: xml, responseXml, pushResult: result };
  }

  /* ── One recovery, and only one: find a number that is FREE ─────────────
     A rejection that looks like a taken number gets ONE more push, carrying
     the next free number in the same series rather than the one that bounced.

     WHAT WAS TRIED FIRST AND IS WRONG. The obvious cure is to drop the number
     and let Tally assign one — Payment, Receipt, Contra and Sales are all
     configured "Automatic (Manual Override)" in this company, which says
     exactly that. Measured against a real company, 17-Sep-2026, four pushes:

       fresh number            created=1  exceptions=0
       the SAME number again   created=0  exceptions=1   the operator's bug
       the number OMITTED      created=0  exceptions=1   the "obvious" cure
       the NEXT free number    created=1  exceptions=0   the real one

     Tally does not auto-number a voucher arriving over XML. Auto-numbering is
     a behaviour of interactive entry, and a recovery built on it would have
     traded one silent failure for another.

     Three conditions make the retry safe rather than a gamble:

       created=0   Tally states it wrote nothing, so a second attempt cannot
                   duplicate. This is the ONLY exception to pushAgent's refusal
                   to retry, and it is why that rule can stay strict elsewhere.
       Create only an Alter/Cancel/Delete without its own number is a different
                   instruction, not the same one retried.
       once        a second refusal means the number was never the problem, and
                   the ORIGINAL error is what the operator needs to see.

     REMOTEID is untouched. It is derived from the number we ASKED for, not the
     one that lands, so identity survives and the voucher stays correctable —
     which matters more than usual here, because the REMOTEID is WRITE-ONLY.
     MASTERID, VOUCHERKEY and GUID were each tried as a delete handle and every
     one answered deleted=0 with no error; a voucher whose REMOTEID is not
     recorded can never be altered or removed again. */
  /* PAY-P1, 1-Oct-2026: Tally ALSO answers a taken number in words —
     `<LINEERROR>Voucher Number '1920/26-27' already exists!</LINEERROR>` with
     errors=1 exceptions=0 (push_queue 25-Sep, 1920 and 1921/26-27). That form
     never reached this renumber, so those payments were dismissed. */
  const numberMayBeTaken =
    !succeeded && (exceptions > 0 || numberTakenError(result.lineErrors)) && count("CREATED") === 0 &&
    action === "Create" && !!payload.voucherNumber && !retriedWithoutNumber &&
    // An explicit override is never silently renumbered — see types.ts. The
    // person chose this exact number; substituting one and reporting success
    // is precisely the failure this whole feature exists to prevent. Only a
    // number the APP assigned (no numberOverride: learned from the mirror by
    // nextNumberForType / nextSalesNumbers, or a Money-entry auto number) is
    // renumbered, in either of Tally's two "taken" forms (merge 1-Oct-2026).
    !payload.numberOverride;

  if (numberMayBeTaken) {
    const taken = await withTally(tallyUrl, `list ${payload.voucherType} numbers`,
      () => takenNumbers(tallyUrl, company, payload.voucherType));
    const free = nextFreeNumber(taken, payload.voucherNumber!);
    if (!free) {
      console.warn(`[safePush] "${payload.voucherNumber}" was refused and no free number could be worked out for ${payload.voucherType} — reporting the original rejection.`);
    } else {
      console.warn(`[safePush] "${payload.voucherNumber}" was refused with nothing created — retrying once as "${free}".`);
      /* The bill follows the number. An invoice's `New Ref` is named for its
         own number (salesOrderToPayload, purchaseToPayload); renumbering the
         voucher and leaving the bill on the taken number merged this
         receivable into the OTHER invoice's bill — --stress 18-Oct-2026:
         STRESS/1018/S39 booked its ₹58 into bill "STRESS/1018/S01" (₹885 →
         ₹943), and the read-back then failed the push as "nothing created". */
      const bounced = payload.voucherNumber!;
      const rebill = (e: VoucherPayload["ledgerEntries"][number]) => e.billAllocations?.length
        ? { ...e, billAllocations: e.billAllocations.map(b => b.billType === "New Ref" && b.name === bounced ? { ...b, name: free } : b) }
        : e;
      const again = await safePush(tallyUrl, company, {
        ...payload, voucherNumber: free, ledgerEntries: (payload.ledgerEntries ?? []).map(rebill),
        ...(payload.reference === bounced ? { reference: free } : {}),
      }, opts, true);
      const renumbered = `"${bounced}" was already taken in Tally, so this voucher was numbered "${free}" instead. Re-sync to see it.`;
      if (again.ok) {
        return { ...again, warnings: [...again.warnings, renumbered] };
      }
      /* The retry REACHED Tally (stage verify): a voucher numbered `free` may
         now be in the books. Reporting the original "created=0, nothing was
         written" here was false — say what actually happened. */
      if (again.stage === "verify") {
        return {
          ...again,
          errors: [`"${bounced}" was taken, so this was retried as "${free}" — Tally ACCEPTED the retry but its read-back did not match. A voucher numbered "${free}" may be in the books; check it before pushing again.`, ...again.errors],
          warnings: [...again.warnings, renumbered],
        };
      }
      // The number was not the problem. Report the ORIGINAL rejection.
    }
  }

  if (!succeeded || exceptions > 0) {
    return {
      ok: false, stage: "push", voucherId: null,
      // Never auto-retry: an exception is structural, and a retry risks a
      // duplicate. pushAgent honours this now — it used to retry five times.
      errors: rejectionErrors(payload, result, exceptions),
      warnings: guard.warnings, differences: [], requestXml: xml, responseXml, pushResult: result,
    };
  }

  if (!verify) {
    return { ok: true, stage: "done", voucherId: result.lastVoucherId, errors: [], warnings: guard.warnings,
      differences: [], requestXml: xml, responseXml, pushResult: result };
  }

  // ── 4. Read it back ───────────────────────────────────────────────────────
  const book: string = await withTally(tallyUrl, `verify ${payload.voucherNumber ?? ""}`,
    () => tallyPost(tallyUrl, verifyXml, 180_000, true) as Promise<string>);
  const readBackAt = Date.now();   // P2.7: when Tally's read-back reached us (the watcher compares it with its own scans)
  const vouchers = [...book.matchAll(/<VOUCHER\b[^>]*>[\s\S]*?<\/VOUCHER>/g)].map(m => m[0]);
  // Match on voucher number first. Journal is configured with numbering "None"
  // in this company, so Tally stores no number at all however good the one we
  // sent — a number-only match reports a perfectly good Journal as missing.
  let mine = payload.voucherNumber
    ? vouchers.find(x => fld(x, "VOUCHERNUMBER") === payload.voucherNumber)
    : undefined;

  // An explicit override is verified by NUMBER ONLY. The narration/money
  // fallbacks below exist for a Journal-shaped voucher that carries no number
  // of its own — they are not a licence to accept a voucher that landed under
  // a DIFFERENT number than the one the operator typed, which is exactly the
  // silent-renumber failure this whole feature exists to catch (rule 3).
  if (!mine && payload.numberOverride && payload.voucherNumber) {
    return {
      ok: false, stage: "verify", voucherId: result.lastVoucherId,
      errors: [`Created (id ${result.lastVoucherId}), but the read-back does not show a ${payload.voucherType} numbered "${payload.voucherNumber}" — the overridden number was not confirmed as stored.`],
      warnings: guard.warnings, differences: [], requestXml: xml, responseXml, pushResult: result,
    };
  }

  if (!mine && !payload.numberOverride && payload.narration) {
    // Falling back to narration is only safe when it identifies ONE voucher.
    // Narrations repeat constantly in real books ("AS PER BILL" is on hundreds),
    // and comparing against an arbitrary one of several silently reports another
    // voucher's figures as this voucher's — worse than admitting we cannot tell.
    const byNarration = vouchers.filter(x => fld(x, "NARRATION") === payload.narration);
    if (byNarration.length === 1) mine = byNarration[0];
    else if (byNarration.length > 1) {
      return { ok: false, stage: "verify", voucherId: result.lastVoucherId,
        errors: [`Created (id ${result.lastVoucherId}) but could not be verified: it carries no voucher number and ${byNarration.length} vouchers on ${payload.date} share the narration "${payload.narration}". Give it a unique number or narration to make it verifiable.`],
        warnings: guard.warnings, differences: [], requestXml: xml, responseXml, pushResult: result };
    }
  }

  if (!mine) {
    /* Last resort: the party and the exact money.
       Added ONLY as a fallback beneath the two above, so it can never change
       how a numbered voucher is matched — it can only turn "not found" into
       "found". It exists because a voucher whose number Tally chose has no
       number of ours to match on, and money narrations are not unique: this
       house writes "AS PER VOUCHER" on hundreds of them.
       Same rule as the narration branch — ONE candidate or none. Two payments
       to one party on one day for the same amount are genuinely
       indistinguishable from outside, and guessing between them would report
       the other voucher's figures as this one's. */
    mine = pickByMoney(vouchers, payload);
  }

  if (!mine) {
    return { ok: false, stage: "verify", voucherId: result.lastVoucherId,
      errors: [`Tally reported the voucher created (id ${result.lastVoucherId}) but it could not be found on read-back.`],
      warnings: guard.warnings, differences: [], requestXml: xml, responseXml, pushResult: result };
  }

  const alterId = alterIdOf(mine, result.lastVoucherId);

  /* A CANCEL IS VERIFIED BY THE STORED FLAG, NEVER BY THE RESPONSE.
     `ACTION="Alter"` carrying <ISCANCELLED>Yes</ISCANCELLED> returns altered=1
     and leaves the voucher ISCANCELLED=No — accepted and discarded (proved in
     scripts/test-cancel-voucher.ts). Only `ACTION="Cancel"` does anything,
     and the two are indistinguishable from the response alone. So this reads
     the flag back rather than trusting a count.

     Diffing the fields would be wrong here as well: a cancelled voucher keeps
     its number and its place in the sequence but is no longer a posting, so it
     is SUPPOSED to differ from the payload that addressed it. */
  if (action === "Cancel") {
    const isCancelled = /^yes$/i.test(fld(mine, "ISCANCELLED"));
    return {
      ok: isCancelled,
      stage: isCancelled ? "done" : "verify",
      voucherId: result.lastVoucherId,
      errors: isCancelled ? [] : [
        `Tally reported the cancel as applied, but the voucher reads back ISCANCELLED="${fld(mine, "ISCANCELLED") || "(absent)"}". It is still a live posting and still in GSTR-1.`,
      ],
      alterId, warnings: guard.warnings, differences: [], requestXml: xml, responseXml, pushResult: result,
    };
  }

  const differences = [...diffStored(payload, mine), ...diffIdentity(payload, masters, mine)];
  /* P2.7: a Create that Tally created and the read-back matched is written into the old mirror at once, from what Tally returned (never from
     what was sent). On unless PUSH_MIRROR_NOW=off (default on since 1.5.35), which leaves the writer uninstalled (pushMirror.ts). It sends nothing to Tally, never throws, and a failed
     write only logs: the push result below is the same either way. It is started here and NOT waited for (a slow database must not slow a batch of
     pushes); the watcher has already been nudged by the time this line returns. An edit, a cancel or a delete wait for the normal scan. */
  if (differences.length === 0 && action === "Create" && !createBecameAlter) {
    void afterReadBack({ company, voucherType: payload.voucherType, voucherNumber: payload.voucherNumber, readBackBlock: mine, at: readBackAt });
  }
  return {
    ok: differences.length === 0,
    stage: differences.length ? "verify" : "done",
    voucherId: result.lastVoucherId,
    errors: differences.length ? [`Stored voucher differs from what was sent in ${differences.length} place(s).`] : [],
    alterId, warnings: guard.warnings,
    differences, requestXml: xml, responseXml, pushResult: result,
  };
}

/** Minimal well-formedness check — returns a message, or null when fine. */
function checkWellFormed(xml: string): string | null {
  const stack: string[] = [];
  const re = /<(\/?)([A-Za-z0-9_.:]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const [, close, tag, , selfClose] = m;
    if (selfClose) continue;
    if (close) {
      const open = stack.pop();
      if (open !== tag) return `</${tag}> closes <${open ?? "nothing"}>`;
    } else stack.push(tag);
  }
  if (stack.length) return `unclosed <${stack[stack.length - 1]}>`;
  // A bare & that isn't an entity breaks Tally's parser for the WHOLE file.
  const bad = /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;)/.exec(xml);
  if (bad) return `unescaped "&" at offset ${bad.index}`;
  return null;
}


/** Tally's own words for a taken voucher number, as LINEERROR text arrives (entities intact). */
export function numberTakenError(lineErrors: readonly string[]): boolean {
  return lineErrors.some(e => /Voucher Number .* already exists/i.test(e));
}

/**
 * What an unexplained `exceptions=1` almost always means, said usefully.
 *
 * Tally gives no reason, so this is an inference — but not a shrug. Three live
 * cases this week were all the same thing, and all on the same series:
 * Payments "1852/26-27", "1853/26-27" and "1867/26-27" rejected while
 * "CHQ-544..547/26-27" went through untouched.
 *
 * The mechanism is a RACE, not staleness alone. The app picks the next number
 * by reading the mirror, and the operator also types vouchers straight into
 * Tally, which takes numbers from the same series. 1852 and 1853 turned out to
 * be cash payments dated 12-Sep — entered in Tally, backdated, so nothing
 * re-read that day and the mirror never saw them. By the time the app asked,
 * the numbers were gone.
 *
 * A fresher mirror narrows that window; it cannot close it, because the two
 * issuers share one series. The durable fixes are to let Tally number these
 * itself, or to give the app a series of its own — and choosing between them
 * needs to be checked against the numbering method set on the voucher type in
 * Tally, which is not knowable from here.
 */
function duplicateNumberHint(voucherNumber: string): string {
  return ` Tally almost certainly already holds a voucher numbered "${voucherNumber}"` +
    ` — created=0 means nothing was written, so nothing is duplicated in the books.` +
    ` The number was taken from the mirror, and a voucher entered directly in Tally` +
    ` (especially a backdated one) claims it first. Re-sync, then push again with the next free number.`;
}

/**
 * The same refusal for a number the OPERATOR typed (`numberOverride`). The
 * mirror-race story above is wrong here — nobody took the number from the
 * mirror; a person chose it — so it is not told. PUSH-P2, 1-Oct-2026.
 */
function typedNumberTakenHint(voucherNumber: string, voucherType: string): string {
  return ` The typed number "${voucherNumber}" is already used by another ${voucherType} in Tally.` +
    ` Nothing was written (created=0), and the number was NOT changed to a free one —` +
    ` choose a different number, or clear the override to let the app number it.`;
}

/**
 * What a refused push reports, worded by who chose the number. Pure, so the
 * wording is pinned offline (scripts/test-push-guard.ts).
 */
export function rejectionErrors(
  payload: Pick<VoucherPayload, "voucherNumber" | "voucherType" | "numberOverride">,
  result: Pick<PushResult, "lineErrors" | "created" | "errors">,
  exceptions: number,
): string[] {
  if (payload.numberOverride && payload.voucherNumber && numberTakenError(result.lineErrors)) {
    return [`Voucher number "${payload.voucherNumber}" was typed by hand and is already used by another ${payload.voucherType} in Tally.` +
      ` Nothing was written (created=0). It was NOT changed to the next free number — choose a different number or clear the override.`,
      ...result.lineErrors];
  }
  if (result.lineErrors.length) return [...result.lineErrors];
  if (payload.numberOverride) {
    return [`Typed voucher number "${payload.voucherNumber ?? ""}" was refused by Tally (created=0 exceptions=${exceptions}) and was NOT substituted — an explicit override is reported, never silently renumbered.` +
      (payload.voucherNumber ? typedNumberTakenHint(payload.voucherNumber, payload.voucherType) : "")];
  }
  return [`Tally rejected the voucher — created=${result.created} errors=${result.errors} exceptions=${exceptions}, with no reason given.` +
    (payload.voucherNumber ? duplicateNumberHint(payload.voucherNumber) : "")];
}
