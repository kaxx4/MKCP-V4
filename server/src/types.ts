// ─────────────────────────────────────────────────────────────────────────────
// Shared types for the reworked import engine
// ─────────────────────────────────────────────────────────────────────────────

export interface CollectionDef {
  name: string;              // "stockItems", "ledgers", "vouchers", etc.
  tallyCollection: string;   // "StockItem", "Ledger", "Voucher"
  metadataType: string;      // "Stock Item", "Ledger", "Voucher" (parser compat)
  category: "master" | "transaction";
  fetch?: string[];          // Fields to FETCH
  compute?: { name: string; expression: string }[];
  filters?: { name: string; expression?: string }[];
  timeout: number;           // per-request timeout in ms
  parallel: boolean;         // can this be fetched in parallel with others?
}

export interface SyncPlan {
  company: string;
  fromDate: string;          // YYYYMMDD
  toDate: string;            // YYYYMMDD
  mode: "full" | "incremental" | "masters-only" | "vouchers-only";
  chunkStrategy: "smart" | "monthly" | "weekly" | "daily";
  signal?: AbortSignal;
  /** A-3: read only the days that differ from the mirror (dayFingerprint.ts). The web's "last N days" only. */
  selective?: boolean;
}

export interface SyncProgress {
  phase: string;
  step: number;
  totalSteps: number;
  detail: string;
  timestamp: number;
}

export interface AlterIdSnapshot {
  masterId: number;
  transactionId: number;
  fetchedAt: string;
}

export interface SyncResult {
  success: boolean;
  /** Something read from Tally was not saved to the database. `success` is then false; Tally itself answered. */
  saveFailed?: boolean;
  errors?: string[];
  error?: string;
  masters: { tallymessage: any[] };
  transactions: { tallymessage: any[] };
  stats: {
    stockGroups: number;
    units: number;
    stockItems: number;
    ledgers: number;
    godowns: number;
    costCentres: number;
    vouchers: number;
    elapsedSeconds: number;
  };
}

export interface MastersSyncResult {
  success: boolean;
  /** Something read from Tally was not saved to the database. `success` is then false. */
  saveFailed?: boolean;
  error?: string;
  errors?: string[];
  data: { tallymessage: any[] };
  stats: {
    stockGroups: number;
    units: number;
    stockItems: number;
    ledgers: number;
    godowns: number;
    costCentres: number;
    elapsedSeconds: number;
  };
}

export interface VouchersSyncResult {
  success: boolean;
  /** Vouchers read from Tally were not all saved to the database. `success` is then false. */
  saveFailed?: boolean;
  error?: string;
  errors?: string[];
  data: { tallymessage: any[] };
  stats: {
    vouchers: number;
    fromDate: string;
    toDate: string;
    chunksTotal: number;
    chunksSucceeded: number;
    chunksFailed: number;
    chunkDetails?: { label: string; count: number; ms: number }[];
    /** Days (YYYYMMDD) whose single-day chunk succeeded — same list the server
     *  uses for its own per-day Supabase prune (meta.pruneDays). Only populated
     *  for the "daily" chunk strategy. The client uses this to clear its local
     *  copy of the same days instead of gating on the whole range being clean. */
    succeededDays?: string[];
    /** Whether the server's own Supabase vouchers upload+prune actually succeeded
     *  (false if it threw, or if the run was aborted before ever attempting it).
     *  This is now the ONLY voucher-push confirmation the client gets — the
     *  redundant unpruned /api/supabase/sync push no longer carries vouchers. */
    vouchersUploadOk: boolean;
    elapsedSeconds: number;
  };
}

// ── Voucher Push Types ────────────────────────────────────────────────────────

export interface BillAllocation {
  name: string;
  billType: "New Ref" | "Agst Ref" | "Advance" | "On Account";
  amount: number;
}

/**
 * Bank instrument detail. Without it Tally opens the "Bank Allocation" prompt on
 * every voucher touching a bank ledger — 1,275 of this company's real vouchers
 * carry one, so it is the norm. `instrumentNumber` is the UTR or cheque number,
 * i.e. exactly what a bank statement or screenshot provides.
 */
export interface BankAllocation {
  /** Tally only ever stores: "Cheque/DD" | "Cheque" | "Cash" | "Others". */
  transactionType: string;
  transferMode: string;        // e.g. NEFT, RTGS
  instrumentNumber: string;    // UTR / cheque number
  favouring: string;           // party the instrument is drawn in favour of
  instrumentDate?: string;     // YYYY-MM-DD; defaults to the voucher date
  /**
   * The day the bank paid it (Tally's Bankers Date), YYYY-MM-DD. Left out: a cheque is not yet cleared and an electronic transfer is
   * cleared on its own date. Null: not cleared, whatever the mode (F5, 30-Nov-2026).
   */
  bankersDate?: string | null;
}

export interface LedgerEntry {
  ledgerName: string;
  amount: number;
  isDeemedPositive: boolean;  // true = Debit side
  /**
   * Emit this exact value as `<AMOUNT>`, instead of deriving the sign from
   * `isDeemedPositive`.
   *
   * Normally sign and side move together — debit is a negative amount, credit a
   * positive one. Some real lines break that pairing. `TRADE DISCOUNTS / H.C.`,
   * on 66% of this company's sales, is written by Tally itself as
   * `ISDEEMEDPOSITIVE=No` with a NEGATIVE amount: a *negative credit*, which
   * reduces the credit side rather than adding to the debit side. The usual
   * expression cannot produce that pair, so a discounted invoice built here
   * could never match the shape of the books.
   *
   * Only set this when replaying a shape Tally itself produces. `amount` must
   * still carry the magnitude, because the Dr/Cr balance check and the
   * read-back diff both use it.
   */
  signedAmount?: number;
  /**
   * Mark this line as appropriating to GST, so Tally folds it into the
   * assessable value instead of treating it as a plain expense.
   *
   * Without it a `TRADE DISCOUNTS / H.C.` line does not reduce taxable value:
   * Tally computes expected tax on the GROSS stock amount, disagrees with the
   * tax actually on the voucher, and files it under GSTR-1's "Mismatch between
   * Expected Tax Amount and Modified Tax Amount". The voucher still balances and
   * still reads back correctly — only the return shows the problem.
   *
   * Real discounted invoices in this company carry it as `Goods`.
   */
  appropriateToGst?: "Goods" | "Services";
  /**
   * GST rate and assessable value Tally stores on the tax lines of a reverse-charge Journal
   * (`GSTTAXRATE`, `GSTASSESSABLEVALUE`). Read off 18 operator-typed RCM Journals on the dummy
   * (12-Nov-2026): the output/input CGST and SGST lines carry the half rate (2.50 on a 5 percent
   * freight bill) and the taxable value; the GST UNDER RCM holding line carries neither.
   * Send both or neither. Only valid on a voucher that carries `taxAdjustment`.
   */
  gstTaxRate?: number;
  gstAssessableValue?: number;
  isPartyLedger: boolean;
  billAllocations?: BillAllocation[];
  bankAllocation?: BankAllocation;
}

export interface InventoryEntry {
  stockItemName: string;
  quantity: number;
  unit: string;
  rate: number;
  amount: number;
  isDeemedPositive: boolean;  // false = outward (sales)
  salesLedgerName: string;
  /** Required when the company tracks godowns/batches — without a batch
   *  allocation Tally can't place the stock and rejects the whole voucher
   *  with EXCEPTIONS=1 and no error text. Defaults to "Primary Batch". */
  godownName?: string;
  batchName?: string;
}

export interface VoucherPayload {
  /**
   * Caller-assigned identity, written as the VOUCHER tag's `REMOTEID` attribute.
   *
   * This is what makes a voucher correctable. Tally addresses Alter and Delete by
   * REMOTEID, and **a voucher created without one can only ever be created** —
   * `ACTION="Alter"` on it silently performs a Create instead, returning
   * `created=1` (which reads as success) while duplicating real financial data.
   *
   * Always set it. A stable key such as `{type}|{number}|{company}|{date}` also
   * makes a re-pushed voucher idempotent rather than duplicated.
   */
  remoteId?: string;
  /**
   * Create (default), Alter, Cancel or Delete. Everything but Create REQUIRES
   * `remoteId`.
   *
   * ⚠ CANCEL IS AN ACTION, NOT A FLAG. Proved 2026-09-12
   * (scripts/test-cancel-voucher.ts): `ACTION="Alter"` carrying
   * `<ISCANCELLED>Yes</ISCANCELLED>` returns `altered=1` — success by every
   * signal a caller can see — and the voucher comes back `ISCANCELLED=No`. The
   * flag is accepted and discarded, so anyone reaching for the intuitive shape
   * would believe they had cancelled an invoice that is still live in the books
   * and still in GSTR-1.
   *
   * `ACTION="Cancel"` works: same MASTERID, same voucher NUMBER, ISCANCELLED=Yes,
   * no duplicate. Keeping the number is the point — it is what you want for
   * anything a customer has already seen, where Delete would leave a hole in the
   * sequence and an invoice number that no longer means anything.
   */
  action?: "Create" | "Alter" | "Cancel" | "Delete";
  /**
   * Marks a Journal as a GST tax-liability adjustment, the flag Tally's returns read. A reverse-charge
   * bill is booked as TWO Journals: "Increase in Tax Liability" (Dr GST UNDER RCM, Cr output tax) and
   * "Decrease in Tax Liability" (Dr input tax, Cr GST UNDER RCM). Sent as `TAXADJUSTMENT`, with
   * `STATPAYMENTTYPE` GST and `GSTADDITIONALDETAILS` Others, the three voucher tags the hand-typed
   * Journals carry. Journals only; the guard refuses it on any other type.
   */
  taxAdjustment?: "Increase in Tax Liability" | "Decrease in Tax Liability";
  /**
   * Permit an Alter or Delete against a voucher in a GST period that has already
   * been filed.
   *
   * Altering such a voucher silently changes a return that has been submitted.
   * The guard refuses by default; this is the deliberate override, and it should
   * only ever be set by a person who knows the return will be revised.
   */
  allowFiledPeriodEdit?: boolean;
  /**
   * "Sales Order Note" and "Contra" are both in daily use here and were being
   * cast in at call sites, which defeats the point of the union.
   */
  voucherType: "Sales" | "Purchase" | "Receipt" | "Payment" | "Contra" | "Credit Note"
    | "Debit Note" | "Journal" | "Sales Order Note" | "Delivery Note" | "Receipt Note"
    /** Moves stock without moving money (a count difference). Stock lines only; see services/stockJournal.ts. */
    | "Stock Journal";
  date: string;               // YYYY-MM-DD
  /**
   * The party's postal address, one line per element.
   *
   * ⚠ SUPERSEDED 23-Sep-2026 — only used when the voucher is built WITHOUT
   * masters (offline XML dumps). With masters, voucherPusher.partyIdentity
   * emits bill-to AND ship-to from the ledger's own mailing details and this
   * field is ignored: the web app fills it from a historical copy of party
   * addresses, and sent alongside the ledger's it became a SECOND ADDRESS.LIST
   * that Tally concatenated onto the real one (read back, sandbox, 23-Sep).
   * The claim below that Tally fills BASICBUYERNAME and the consignee from the
   * ledger on import is also wrong: read back the same day, BASICBUYERNAME,
   * BASICBUYERADDRESS.LIST and CONSIGNEECOUNTRYNAME were all EMPTY until sent.
   *
   * Original note (19-Sep-2026): the ONE field Tally does not fill in for us. Measured 19-Sep-2026 against
   * 1,030 hand-typed SALES invoices in the live book: every other identity
   * field we care about — PARTYGSTIN, STATENAME, PLACEOFSUPPLY,
   * GSTREGISTRATIONTYPE, CONSIGNEESTATENAME, CONSIGNEEGSTIN, BASICBUYERNAME,
   * PARTYMAILINGNAME — arrives on our pushed voucher without being sent,
   * because Tally resolves them from the party ledger master on import.
   * ADDRESS.LIST is populated on 842 of those 1,030 and on NONE of ours,
   * because it is the one Tally expects the caller to supply.
   *
   * That is why the operator saw a pushed voucher with no address while every
   * check passed: `safePush` compares what we sent to what Tally stored, and
   * neither had it. See `scripts/fidelity-vs-native.ts`, which is the check
   * that can see it.
   */
  partyAddress?: string[];
  voucherNumber?: string;
  /**
   * True when `voucherNumber` was TYPED BY A PERSON overriding the auto-assigned
   * one (Split Invoice's per-voucher override, 24-Sep-2026), rather than learned
   * from the mirror by `nextNumberForType`/`nextSalesNumbers`.
   *
   * Two things change when this is set:
   *
   *  1. `pushGuard` checks it against `GuardContext.existingVoucherNumbers`
   *     (loaded from the mirror only for an override — see `safePush`) and
   *     refuses a duplicate outright, rather than letting a hand-typed number
   *     collide.
   *  2. `safePush`'s one silent-renumber recovery (see the comment at
   *     `numberMayBeTaken`) is DISABLED. That recovery exists because
   *     auto-assigned numbers can race a number typed straight into Tally, and
   *     substituting the next free one is the right repair for a number nobody
   *     chose on purpose. An override is the opposite case — a person picked
   *     this exact number, often for a specific GST-series reason — so a
   *     collision is reported and refused rather than quietly renumbered out
   *     from under them, and the read-back requires the stored number to equal
   *     the one requested rather than falling back to a narration/money match.
   */
  numberOverride?: boolean;
  /** Tally's `<REFERENCE>` — the OTHER party's document number. On a Purchase
   *  that is the supplier's invoice number and it is accounting data. It also
   *  carries the push agent's idempotency key for vouchers that have no such
   *  document; see `reconcile()` and web `validateVoucher` rule 5, which now
   *  only fills an EMPTY reference. */
  reference?: string;
  /** Tally's `<REFERENCEDATE>` — the date on that document, never the entry
   *  date. Absent until 15-Sep-2026, so every queued purchase lost the
   *  supplier's own dating and a bill received three weeks late read same-day.
   *  The file-export path has emitted it all along. */
  referenceDate?: string;     // YYYY-MM-DD

  /**
   * The WALK-IN buyer's own name and address, for a counter sale.
   *
   * A cash sale is billed to the shared `Cash` ledger, which has no name and no
   * address of its own — so the person who actually bought the goods can only
   * be recorded ON THE VOUCHER. Without these the invoice says "Cash" where the
   * customer's name belongs, which is why the buyer's name was being smuggled
   * into the NARRATION instead: a workaround that put it in a field nobody
   * prints and left the printed invoice anonymous.
   *
   * Emitted the way Tally itself stores a typed buyer — read back off
   * `26-27/0657` on 17-Sep-2026, which carries the name in BASICBUYERNAME,
   * PARTYNAME and PARTYMAILINGNAME, and the address in BOTH
   * `BASICBUYERADDRESS.LIST` and `ADDRESS.LIST`.
   *
   * Leave unset for a sale to a real party ledger: that ledger already carries
   * its own name and address, and overriding them here would let a voucher
   * disagree with its own master.
   */
  buyerName?: string;
  /** One element per line, as Tally stores them. */
  buyerAddress?: string[];
  narration?: string;
  partyLedgerName: string;
  /**
   * Declare the place of supply when the party ledger cannot carry one.
   *
   * The single real case is a counter sale billed to the shared `Cash` ledger.
   * That ledger has no state — it cannot have one, since it is not a party — so
   * Tally cannot derive a place of supply and the voucher lands in GSTR-1 under
   * "GST Registration Details of the Party are invalid or not specified". About
   * a third of this company's sales are cash, so without this they cannot be
   * pushed at all.
   *
   * Accepted on OUTWARD vouchers only, where the place of supply and the
   * counterparty's state are the same thing. On an inward voucher the place of
   * supply is always ours and carries no information about the supplier, so the
   * guard REFUSES it there rather than ignoring it.
   *
   * A ledger that already has a state always wins; this never overrides Tally.
   */
  placeOfSupply?: string;
  isInvoice: boolean;
  ledgerEntries: LedgerEntry[];
  inventoryEntries?: InventoryEntry[];
}

export interface PushResult {
  /**
   * True when Tally did SOMETHING — created, altered or deleted.
   *
   * It used to mean "created > 0", which reported every successful Alter and
   * every successful Delete as a failure. `safePush` was unaffected because it
   * counts ALTERED and DELETED out of the raw response itself, but any other
   * caller reading this field would have been misled.
   */
  success: boolean;
  created: number;
  /** An Alter, and also a Cancel — Tally reports a cancel as an alteration. */
  altered: number;
  deleted: number;
  /**
   * Tally accepted the request and refused the CONTENT without saying why.
   * The silent-failure signature: EXCEPTIONS=1, ERRORS=0, no LINEERROR.
   * It was previously not read at all, so such a voucher reported success.
   */
  exceptions: number;
  errors: number;
  lastVoucherId: string | null;
  lineErrors: string[];
  rawResponse: string;
}
