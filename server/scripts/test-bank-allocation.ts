/**
 * F5 (bank mail test of 30-Nov-2026): a written cheque is not cleared the day it is written. The bank allocation of a cheque carries no
 * Bankers Date until the bank pays it; an electronic transfer (NEFT, RTGS, IMPS, UPI) is cleared on its own date, as before.
 *   npx tsx scripts/test-bank-allocation.ts
 */
const { buildVoucherImportXml } = require("../src/services/voucherPusher");

const C = "ZZ TEST CO";
const pay = (transferMode: string, bankersDate?: string | null) => ({
  voucherType: "Payment", date: "2026-11-30", voucherNumber: "ZZTEST1", remoteId: "ZZTEST|Payment|1", partyLedgerName: "ZZ TEST SUPPLIER", isInvoice: false, narration: "ZZTEST",
  ledgerEntries: [
    { ledgerName: "ZZ TEST SUPPLIER", amount: 1000, isDeemedPositive: true, isPartyLedger: true },
    { ledgerName: "ZZ TEST BANK", amount: 1000, isDeemedPositive: false, isPartyLedger: false,
      bankAllocation: { transactionType: "Cheque/DD", transferMode, instrumentNumber: "009901", favouring: "ZZ TEST SUPPLIER", instrumentDate: "2026-11-30", ...(bankersDate !== undefined ? { bankersDate } : {}) } },
  ],
});

let failed = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? "PASS" : "FAIL"} ${name}`); if (!ok) failed++; };

check("a cheque paid out carries no Bankers Date", !/<BANKERSDATE>/.test(buildVoucherImportXml(C, pay("Cheque"))));
check("a cheque keeps its instrument number as written", /<INSTRUMENTNUMBER>009901<\/INSTRUMENTNUMBER>/.test(buildVoucherImportXml(C, pay("Cheque"))));
check("a NEFT transfer is cleared on its own date", /<BANKERSDATE>20261130<\/BANKERSDATE>/.test(buildVoucherImportXml(C, pay("NEFT"))));
check("a cheque the bank has paid carries that day", /<BANKERSDATE>20261212<\/BANKERSDATE>/.test(buildVoucherImportXml(C, pay("Cheque", "2026-12-12"))));
check("a transfer told 'not cleared' carries none", !/<BANKERSDATE>/.test(buildVoucherImportXml(C, pay("NEFT", null))));

const rec = { ...pay("Cheque"), voucherType: "Receipt", ledgerEntries: [
  { ...pay("Cheque").ledgerEntries[1], isDeemedPositive: true },
  { ...pay("Cheque").ledgerEntries[0], isDeemedPositive: false } ] };
check("a cheque received is cleared the same day", /<BANKERSDATE>20261130<\/BANKERSDATE>/.test(buildVoucherImportXml(C, rec)));

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("all passed");
