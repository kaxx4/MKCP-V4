/**
 * Gate G5 (task P0.6): the Tally request allowlist.
 *
 * Builds EVERY request this agent can send through the REAL builders and fails on
 *   (a) a wildcard (`*`, `.*`) in a fetch list,
 *   (b) a dated voucher or ledger read that carries a fetch-all (a full voucher
 *       pull is 229 MB / 201 s against 4 MB trimmed, and wedges Tally),
 *   (c) a collection id or object TYPE outside the allowlist (an unknown TYPE or
 *       an unknown named collection raises a modal and kills the XML port until a
 *       person restarts TallyPrime).
 *
 * PURE. It never connects to Tally or Supabase. Every call goes through
 * `tallyPost()` into the mock transport (tallyMock.ts), which captures the XML and
 * answers with an empty collection; a socket guard makes any real connection a
 * crash, and MKCP_OFFLINE keeps every Supabase client null.
 *
 * One home per rule: the object-type list is KNOWN_TYPES in tallyRequest.ts and the
 * report-name list is REPORTS in tallyReports.ts. This test reads those, it keeps
 * no copy. The only list it owns is the named built-in collections, below.
 *
 *   npx tsx server/scripts/test-tally-request-allowlist.ts
 *
 * Completeness: a second part scans server/src for any file that builds a Tally
 * request and fails if the file is not in SITES_BY_FILE, so a new request site
 * cannot be added without being listed (and exercised) here.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as http from "node:http";
import * as net from "node:net";
import { guardScriptWrites } from "../src/services/scriptWriteGuard.js";
import { installMock, uninstallMock } from "../src/services/tallyMock.js";

// ── Purity: no Supabase, no Tally role switches, no sockets ───────────────────────
process.env.MKCP_OFFLINE = "true";                 // supabaseClient() returns null
for (const k of Object.keys(process.env)) {
  if (/^(VITE_)?SUPABASE_/.test(k) || /^MKCP_(TALLY_ROLE|PRACTICE_|PRIMARY_MODE|ERP_)/.test(k)) delete process.env[k];
}
/* 3-Dec-2026: this file looks for Import patterns but sends nothing; the write gate (test-script-write-guard) is told so by a mock being installed while it is called. The role stays untouched (a sandbox role would add the practice-company refusal to every request). */
installMock(async () => "");
guardScriptWrites("test-tally-request-allowlist");
uninstallMock();
const REAL_SOCKET_ERROR = "REAL SOCKET ATTEMPTED: this test must never connect to Tally or Supabase";
const refuseSocket = (): never => { throw new Error(REAL_SOCKET_ERROR); };
(http as any).request = refuseSocket;
(http as any).get = refuseSocket;
(net.Socket.prototype as any).connect = refuseSocket;
(globalThis as any).fetch = refuseSocket;

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, "..", "src");

let pass = 0;
let fail = 0;
const failures: string[] = [];

function ok(what: string, cond: boolean, detail = ""): void {
  if (cond) { pass++; console.log(`  ok    ${what}`); }
  else { fail++; const line = `${what}${detail ? "  -  " + detail : ""}`; failures.push(line); console.log(`  FAIL  ${line}`); }
}

// ── The only list this test owns: built-in collections Tally names itself ──────────
/**
 * A collection id that is NOT defined inline. Tally already has a collection of this
 * name; the request only adds fields to it (ISMODIFY="Yes", no TYPE). Every other
 * Collection export must define its own collection inline, with ISMODIFY="No", a
 * TYPE from KNOWN_TYPES, and the same string for the id and the name. Evidence for
 * the one entry: HEALTH_XML in tally.ts, the company listing every sync starts with.
 */
const NAMED_BUILTIN_COLLECTION_IDS: readonly string[] = ["List of Companies"];
/** Report names that are not in REPORTS (tallyReports.ts) but are sent on purpose. Day Book: xmlBuilder.buildDayBookXml, the sync's fallback. */
const EXTRA_REPORT_IDS: readonly string[] = ["Day Book"];

// ── The request checker ─────────────────────────────────────────────────────────────

interface RequestFacts {
  kind: "Export" | "Import" | "Other";
  headerType: string;
  id: string;
  xml: string;
}

const attr = (s: string, name: string) => new RegExp(`${name}="([^"]*)"`).exec(s)?.[1];

function isFetchAll(field: string): boolean {
  const f = field.trim();
  return f === "*" || f.endsWith(".*") || f.includes("*");
}

/** Plain-English problems with one request. Empty list = allowed. */
function problemsWith(xml: string, knownTypes: readonly string[], reportIds: readonly string[]): string[] {
  const out: string[] = [];
  const reqKind = /<TALLYREQUEST>\s*([^<]*?)\s*<\/TALLYREQUEST>/.exec(xml)?.[1] ?? "";
  if (/^Import/i.test(reqKind)) return out;                    // writes: not a read request, checked by pushGuard and safePush
  if (!/^Export$/i.test(reqKind)) { out.push(`the request is neither an Export nor an Import (TALLYREQUEST is "${reqKind}")`); return out; }

  const header = /<HEADER>([\s\S]*?)<\/HEADER>/.exec(xml)?.[1] ?? "";
  const headerType = /<TYPE>([^<]*)<\/TYPE>/.exec(header)?.[1] ?? "";
  const id = /<ID>([^<]*)<\/ID>/.exec(header)?.[1] ?? "";
  if (!id) out.push("a header with no <ID> (raises a modal on Tally)");

  const sysFormulas = [...xml.matchAll(/<SYSTEM\b[^>]*>([\s\S]*?)<\/SYSTEM>/g)].map((m) => m[1]);
  const dated = /<SVFROMDATE|<SVTODATE/.test(xml) || sysFormulas.some((f) => /\$Date\b|\$\$(Year|Month|Day)OfDate|\$\$Date/i.test(f));

  if (headerType === "Data") {
    if (!reportIds.includes(id)) out.push(`report "${id}" is not in the report allowlist (REPORTS in tallyReports.ts, plus Day Book)`);
    return out;
  }
  if (headerType !== "Collection") { out.push(`the header TYPE "${headerType}" is neither Collection nor Data`); return out; }

  const collections = [...xml.matchAll(/<COLLECTION\b([^>]*)>([\s\S]*?)<\/COLLECTION>/g)].map((m) => ({ attrs: m[1], body: m[2] }));
  if (collections.length === 0) {
    out.push(`collection id "${id}" has no inline definition. Asking Tally for a named collection that is not in the allowlist can kill its port`);
    return out;
  }
  for (const c of collections) {
    const name = attr(c.attrs, "NAME") ?? "";
    const modify = attr(c.attrs, "ISMODIFY") ?? "";
    const type = /<TYPE>([^<]*)<\/TYPE>/.exec(c.body)?.[1];
    const builtin = NAMED_BUILTIN_COLLECTION_IDS.includes(name);
    if (builtin) {
      if (name !== id) out.push(`built-in collection "${name}" is sent under a different request id "${id}"`);
    } else {
      if (name !== id) out.push(`the collection name "${name}" differs from the request id "${id}" (Tally silently returns nothing)`);
      if (modify !== "No") out.push(`collection "${name}" is not ISMODIFY="No" and is not a named built-in`);
      if (!type) out.push(`collection "${name}" names no object TYPE`);
      else if (!knownTypes.includes(type)) out.push(`collection "${name}" asks for object TYPE "${type}", which is not in KNOWN_TYPES (an unknown TYPE raises a modal and the XML port stays dead until a person restarts Tally)`);
    }
    const fields = [...c.body.matchAll(/<(?:NATIVEMETHOD|FETCH)>([^<]*)<\/(?:NATIVEMETHOD|FETCH)>/g)].map((m) => m[1]);
    const wild = fields.filter(isFetchAll);
    if (wild.length) {
      out.push(`collection "${name}" has a wildcard in its fetch list (${wild.map((w) => `"${w}"`).join(", ")}). A .* in a fetch list crashes TallyPrime`);
      if (dated && (type === "Voucher" || type === "Ledger")) {
        out.push(`collection "${name}" is a DATED ${type} read that fetches everything. The full voucher pull is 229 MB in 201 s against 4 MB trimmed, and wedges Tally`);
      }
    }
    if (dated && type === "Ledger") {
      out.push(`collection "${name}" is a DATED ledger read. A dated ledger read hung the dummy Tally on 6-Nov-2026; read ledgers with no period`);
    }
  }
  return out;
}

// ── Capture through the real tallyPost + mock transport ────────────────────────────

const EMPTY_REPLY =
  `<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY><DESC></DESC><DATA><COLLECTION></COLLECTION></DATA></BODY></ENVELOPE>`;
const FAKE_URL = "http://127.0.0.1:1";                           // never dialled: the mock answers first, and the socket guard would throw
const CO = "ZZ TEST COMPANY";
const DAY_ISO = "2026-09-05";
const DAY_YMD = "20260905";

interface Site { name: string; file: string; run: (ctx: Ctx) => Promise<unknown> | unknown; minRequests?: number }
interface Ctx { xmls: string[]; }

async function main(): Promise<void> {
  const [
    tallyRequest, tallyReports, tallyMock, tallyLog, tallyMod, xmlBuilder, collections, erpMirror, changeDet, safePush,
    erpJobAgent, localSession, billSettlement, tallyMasters, priceList, gstRates, numbering, masterJobs, masterPusher,
    cashBuyer, reconcileMod, countersMod, deletionMod,
  ] = await Promise.all([
    import("../src/services/tallyRequest.js"), import("../src/services/tallyReports.js"), import("../src/services/tallyMock.js"),
    import("../src/services/tallyLog.js"), import("../src/tally.js"), import("../src/services/xmlBuilder.js"),
    import("../src/config/collections.js"), import("../src/services/erpMirrorSync.js"), import("../src/services/changeDetector.js"),
    import("../src/services/safePush.js"), import("../src/services/erpJobAgent.js"), import("../src/services/localSession.js"),
    import("../src/services/billSettlement.js"), import("../src/services/tallyMasters.js"), import("../src/services/tallyPriceList.js"),
    import("../src/services/tallyGstRates.js"), import("../src/services/voucherNumbering.js"), import("../src/services/masterJobs.js"),
    import("../src/services/masterPusher.js"), import("../src/services/cashBuyerBackfill.js"), import("../src/services/reconcile.js"),
    import("../src/services/tallyCounters.js"), import("../src/services/deletionCheck.js"),
  ]);
  tallyLog.configureTallyLog(join(tmpdir(), "mkcp-test-tally-request-allowlist-log.jsonl"));

  const KNOWN: readonly string[] = tallyRequest.KNOWN_TYPES;
  const REPORT_IDS: readonly string[] = [...tallyReports.REPORTS.map((r) => r.tallyName), ...EXTRA_REPORT_IDS];
  const check = (xml: string) => problemsWith(xml, KNOWN, REPORT_IDS);

  // The checker itself, on hand-written requests (proves each rule fires; no builder involved).
  console.log("\n  THE CHECKER, ON HAND-WRITTEN REQUESTS\n  " + "-".repeat(62));
  const mk = (type: string, fields: string, formula = "", id = "MkProbe", modify = "No") =>
    `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>${id}</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>${CO}</SVCURRENTCOMPANY></STATICVARIABLES><TDL><TDLMESSAGE>` +
    `<COLLECTION NAME="${id}" ISMODIFY="${modify}"><TYPE>${type}</TYPE>${fields}${formula ? `<FILTER>${id}F</FILTER>` : ""}</COLLECTION>${formula ? `<SYSTEM TYPE="Formulae" NAME="${id}F">${formula}</SYSTEM>` : ""}</TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
  const DATED = "($$YearOfDate:$Date * 10000 + $$MonthOfDate:$Date * 100 + $$DayOfDate:$Date) = 20260905";
  ok("a clean dated voucher read passes", check(mk("Voucher", "<NATIVEMETHOD>Date</NATIVEMETHOD>", DATED)).length === 0);
  ok("FETCH * on a dated voucher read fails (a and b)", check(mk("Voucher", "<NATIVEMETHOD>*</NATIVEMETHOD>", DATED)).length >= 2);
  ok("a .* on a nested field fails (a)", check(mk("Voucher", "<NATIVEMETHOD>ALLLEDGERENTRIES.*</NATIVEMETHOD>")).some((p) => /wildcard/.test(p)));
  ok("a <FETCH> tag with a wildcard fails (a)", check(mk("Voucher", "<FETCH>*</FETCH>")).some((p) => /wildcard/.test(p)));
  ok("a dated ledger read fails", check(mk("Ledger", "<NATIVEMETHOD>Name</NATIVEMETHOD>", DATED)).some((p) => /DATED ledger/.test(p)));
  ok("an object TYPE outside KNOWN_TYPES fails (c)", check(mk("Widget", "<NATIVEMETHOD>Name</NATIVEMETHOD>")).some((p) => /KNOWN_TYPES/.test(p)));
  ok("a named collection with no inline definition fails (c)",
    check(`<ENVELOPE><HEADER><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>Some Collection</ID></HEADER><BODY></BODY></ENVELOPE>`).some((p) => /no inline definition/.test(p)));
  ok("a report outside the allowlist fails (c)",
    check(`<ENVELOPE><HEADER><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>Not A Report</ID></HEADER></ENVELOPE>`).some((p) => /report allowlist/.test(p)));
  ok("a name that differs from the id fails", check(mk("Voucher", "<NATIVEMETHOD>Date</NATIVEMETHOD>").replace(`COLLECTION NAME="MkProbe"`, `COLLECTION NAME="Other"`)).some((p) => /differs from the request id/.test(p)));
  ok("the socket guard is armed", (() => { try { http.request("http://127.0.0.1:1"); return false; } catch (e) { return String(e).includes(REAL_SOCKET_ERROR); } })());

  // ── Part A: every request site, through the real code ────────────────────────────
  console.log("\n  PART A: EVERY REQUEST SITE, THROUGH THE REAL BUILDERS\n  " + "-".repeat(62));

  const ctx: Ctx = { xmls: [] };
  tallyMock.installMock(async (_url, xml) => { ctx.xmls.push(xml); return EMPTY_REPLY; });

  const fakeLedger = { name: "ZZ TEST PARTY", parent: "Sundry Debtors", state: "West Bengal", gstin: "" } as any;

  const SITES: Site[] = [
    // xmlBuilder.ts: the sync's own builders, for every CollectionDef in the code
    ...[...collections.MASTER_COLLECTIONS, ...collections.TRANSACTION_COLLECTIONS, erpMirror.ERP_MIRROR_VOUCHER_DEF, erpMirror.ERP_MIRROR_MARK_DEF,
      erpMirror.ERP_MIRROR_LEDGER_DEF, erpMirror.ERP_MIRROR_VOUCHERTYPE_DEF, erpMirror.ERP_MIRROR_UNIT_DEF, erpMirror.ERP_MIRROR_ITEM_DEF,
      erpMirror.ERP_MIRROR_COMPANY_DEF].map((def): Site => ({
      name: `buildCollectionXml(${def.name}) with a one-year range`, file: "services/xmlBuilder.ts",
      run: (c) => { c.xmls.push(xmlBuilder.buildCollectionXml(def, CO, "2026-04-01", "2027-03-31")); },
    })),
    ...[...collections.TRANSACTION_COLLECTIONS, erpMirror.ERP_MIRROR_VOUCHER_DEF, erpMirror.ERP_MIRROR_MARK_DEF].map((def): Site => ({
      name: `buildChangedVoucherXml(${def.name})`, file: "services/xmlBuilder.ts",
      run: (c) => { c.xmls.push(xmlBuilder.buildChangedVoucherXml(def, CO, 100, 200)); },
    })),
    { name: "buildDayBookXml", file: "services/xmlBuilder.ts", run: (c) => { c.xmls.push(xmlBuilder.buildDayBookXml(CO, "2026-09-01", "2026-09-05")); } },
    // tallyRequest.ts: the builders themselves
    { name: "buildCollection (one day, dated)", file: "services/tallyRequest.ts",
      run: (c) => { c.xmls.push(tallyRequest.buildCollection({ id: "ZzProbe", type: "Voucher", company: CO, fetch: ["Date", "VoucherNumber"], filter: tallyRequest.onDate(DAY_YMD) })); } },
    { name: "buildCollection (date range)", file: "services/tallyRequest.ts",
      run: (c) => { c.xmls.push(tallyRequest.buildCollection({ id: "ZzProbe2", type: "Voucher", company: CO, fetch: ["Date"], filter: tallyRequest.dateBetween("20260401", "20270331") })); } },
    { name: "buildCollection (AlterID)", file: "services/tallyRequest.ts",
      run: (c) => { c.xmls.push(tallyRequest.buildCollection({ id: "ZzProbe3", type: "Voucher", company: CO, fetch: ["AlterID"], filter: tallyRequest.alterIdAbove(10) })); } },
    { name: "buildReport (with a period)", file: "services/tallyRequest.ts",
      run: (c) => { c.xmls.push(tallyRequest.buildReport("Trial Balance", CO, "20260401", "20270331")); } },
    // Sites that build their own XML and post it: called through their public entry point, captured at tallyPost
    { name: "cashBuyerDayRequest", file: "services/cashBuyerBackfill.ts", run: (c) => { c.xmls.push(cashBuyer.cashBuyerDayRequest(CO, DAY_YMD)); } },
    { name: "tallyGstRates.fetchGstRates (buildCollection x2)", file: "services/tallyGstRates.ts", minRequests: 2, run: () => gstRates.fetchGstRates(FAKE_URL, CO) },
    { name: "erpJobAgent.stampXml", file: "services/erpJobAgent.ts", run: (c) => { c.xmls.push(erpJobAgent.stampXml(CO, DAY_ISO, "Sales", "ZZTEST1/1")); } },
    { name: "safePush.vouchersOnDateXml (plain)", file: "services/safePush.ts", run: (c) => { c.xmls.push(safePush.vouchersOnDateXml(CO, DAY_ISO)); } },
    { name: "safePush.vouchersOnDateXml (type and number)", file: "services/safePush.ts",
      run: (c) => { c.xmls.push(safePush.vouchersOnDateXml(CO, DAY_ISO, { voucherType: "Sales", voucherNumber: "ZZTEST1/1" })); } },
    { name: "localSession.vouchersOnDay", file: "services/localSession.ts", run: () => localSession.vouchersOnDay(FAKE_URL, CO, DAY_ISO) },
    { name: "billSettlement.loadOpenBills", file: "services/billSettlement.ts", run: () => billSettlement.loadOpenBills(FAKE_URL, CO) },
    { name: "tallyMasters.loadMasters", file: "services/tallyMasters.ts", minRequests: 2, run: () => { tallyMasters.invalidateMasters(); return tallyMasters.loadMasters(FAKE_URL, CO, { force: true }); } },
    { name: "tallyPriceList.fetchPriceList", file: "services/tallyPriceList.ts", run: () => priceList.fetchPriceList(FAKE_URL, CO) },
    ...tallyReports.REPORTS.map((def): Site => ({
      name: `tallyReports.fetchReport(${def.key})`, file: "services/tallyReports.ts",
      run: () => tallyReports.fetchReport(FAKE_URL, CO, def, { from: "2026-04-01", to: "2027-03-31" }),
    })),
    { name: "voucherNumbering.takenNumbersOrThrow", file: "services/voucherNumbering.ts",
      run: (c) => numbering.takenNumbersOrThrow(FAKE_URL, CO, "Sales", async (_u, xml) => { c.xmls.push(xml); return EMPTY_REPLY; }) },
    { name: "voucherNumbering.takenVouchersOrThrow", file: "services/voucherNumbering.ts",
      run: (c) => numbering.takenVouchersOrThrow(FAKE_URL, CO, "Purchase", async (_u, xml) => { c.xmls.push(xml); return EMPTY_REPLY; }) },
    { name: "masterJobs.readMasterId (StockItem)", file: "services/masterJobs.ts", run: () => masterJobs.readMasterId(FAKE_URL, CO, "StockItem", "ZZ TEST ITEM") },
    { name: "masterJobs.readMasterId (Ledger)", file: "services/masterJobs.ts", run: () => masterJobs.readMasterId(FAKE_URL, CO, "Ledger", "ZZ TEST PARTY") },
    { name: "masterPusher.createLedger (read-back)", file: "services/masterPusher.ts", run: () => masterPusher.createLedger(FAKE_URL, CO, fakeLedger) },
    { name: "masterPusher.createStockItem (read-back)", file: "services/masterPusher.ts",
      run: () => masterPusher.createStockItem(FAKE_URL, CO, { name: "ZZ TEST ITEM", parent: "Primary", baseUnit: "Nos", gstRate: 5, hsn: "8712" } as any) },
    { name: "masterPusher.createUnit (read-back)", file: "services/masterPusher.ts", run: () => masterPusher.createUnit(FAKE_URL, CO, { name: "ZZUNIT" } as any) },
    { name: "masterPusher.createGodown (read-back)", file: "services/masterPusher.ts", run: () => masterPusher.createGodown(FAKE_URL, CO, { name: "ZZ TEST GODOWN" } as any) },
    { name: "masterPusher.createCostCentre (read-back)", file: "services/masterPusher.ts", run: () => masterPusher.createCostCentre(FAKE_URL, CO, { name: "ZZ TEST CC", category: "Primary Cost Category" } as any) },
    { name: "ChangeDetector.fetchCurrentAlterIds", file: "services/changeDetector.ts", minRequests: 3, run: () => new changeDet.ChangeDetector().fetchCurrentAlterIds(FAKE_URL, CO) },
    { name: "ChangeDetector.whatChanged", file: "services/changeDetector.ts", minRequests: 3,
      run: () => new changeDet.ChangeDetector().whatChanged(FAKE_URL, CO, { masterId: 5, transactionId: 7, fetchedAt: "2026-09-05T00:00:00Z" } as any) },
    { name: "reconcile (the Tally half)", file: "services/reconcile.ts", run: () => reconcileMod.reconcile(FAKE_URL, CO, "2026-09-01", "2026-09-05") },
    // P2.1: the change watcher's counter read (every 3 s), through the real function; it is also what the status check's readAlterId sends
    { name: "tallyCounters.readCounters (the change watcher's read, every 3 s)", file: "services/tallyCounters.ts", run: () => countersMod.readCounters(FAKE_URL, CO) },
    // P2.1: the master-counter probe is written down for the dummy run and called by nothing; it is held to the same rules so it cannot be a trap when it is first used
    { name: "tallyCounters.masterCounterProbeRequest (unused until proved on the dummy)", file: "services/tallyCounters.ts", run: (c) => { c.xmls.push(countersMod.masterCounterProbeRequest(CO)); } },
    // P2.2: the deletion check's trimmed voucher list, through its real entry point. It must be the ERP mirror's mark read, unchanged (checked below).
    { name: "deletionCheck list read (the ERP mirror's own trimmed mark read)", file: "services/deletionCheck.ts", run: () => deletionMod.realDeletionDeps(FAKE_URL, null as never, () => CO).list(CO) },
    { name: "deletionCheck counter read (the proven company check, before and after the list)", file: "services/deletionCheck.ts", run: () => deletionMod.realDeletionDeps(FAKE_URL, null as never, () => CO).counters(CO) },
    { name: "HEALTH_XML (company listing)", file: "tally.ts", run: (c) => { c.xmls.push(tallyMod.HEALTH_XML); } },
  ];

  let checkedRequests = 0;
  let importRequests = 0;
  for (const site of SITES) {
    const before = ctx.xmls.length;
    let error: unknown = null;
    try { await site.run(ctx); } catch (e) { error = e; }
    const mine = ctx.xmls.slice(before);
    // A site that threw AFTER sending is fine (the empty reply is not what it expects); a socket attempt never is.
    if (error && String(error).includes(REAL_SOCKET_ERROR)) { ok(`${site.name}: no real socket`, false, String(error)); continue; }
    if (mine.length < (site.minRequests ?? 1)) { ok(`${site.name}: produced its request(s)`, false, `captured ${mine.length}, expected at least ${site.minRequests ?? 1}${error ? "; threw: " + String(error).slice(0, 140) : ""}`); continue; }
    let bad: string[] = [];
    for (const xml of mine) {
      if (/<TALLYREQUEST>\s*Import/i.test(xml)) { importRequests++; continue; }
      checkedRequests++;
      bad = bad.concat(check(xml));
    }
    ok(`${site.name} (${mine.length} request${mine.length === 1 ? "" : "s"})`, bad.length === 0, `[${site.file}] ${bad.join(" | ")}`);
  }
  tallyMock.uninstallMock();

  console.log(`\n  Part A: ${SITES.length} request sites run, ${checkedRequests} read requests checked, ${importRequests} import requests seen (writes are pushGuard's job, not this gate's)`);

  // ── Part B: source scan, so a new or unexercised site cannot hide ──────────────────
  console.log("\n  PART B: SOURCE SCAN OF server/src\n  " + "-".repeat(62));

  /** Files that build or carry Tally request XML, and how each is covered. Add a file here only after its requests are in Part A. */
  const SITES_BY_FILE: Record<string, string> = {
    "services/xmlBuilder.ts": "Part A (every CollectionDef, changed-voucher, day book)",
    "services/tallyRequest.ts": "Part A (buildCollection, buildReport)",
    "services/cashBuyerBackfill.ts": "Part A (cashBuyerDayRequest)",
    "services/tallyGstRates.ts": "Part A (fetchGstRates)",
    "services/erpJobAgent.ts": "Part A (stampXml)",
    "services/safePush.ts": "Part A (vouchersOnDateXml)",
    "services/localSession.ts": "Part A (vouchersOnDay)",
    "services/billSettlement.ts": "Part A (loadOpenBills)",
    "services/tallyMasters.ts": "Part A (loadMasters)",
    "services/tallyPriceList.ts": "Part A (fetchPriceList)",
    "services/tallyReports.ts": "Part A (every report in REPORTS)",
    "services/voucherNumbering.ts": "Part A (takenNumbersOrThrow, takenVouchersOrThrow)",
    "services/masterJobs.ts": "Part A (readMasterId)",
    "services/masterPusher.ts": "Part A (read-backs); Import builders are writes",
    "services/changeDetector.ts": "Part A (ChangeDetector)",
    "services/reconcile.ts": "Part A (reconcile, Tally half)",
    "tally.ts": "Part A (HEALTH_XML)",
    "services/tallyCounters.ts": "Part A (readCounters, the change watcher's counter read; the unused AltMstId probe); also checked below for its exact field list",
    "services/tally/mirrorListRead.ts": "Part A (the mark read, through the deletionCheck list read above and the ERP mirror's highest(); one read request built by buildChangedVoucherXml, writes nothing)",
    "services/deletionCheck.ts": "Part A (its list read and counter read through the real entry points); builds no request of its own, checked below",
    "services/statusRoutine.ts": "builds no request of its own since P2.1: readAlterId calls tallyCounters.readCounters (imports dotenv/config, so it is not run here)",
    "services/erpMirrorSync.ts": "Part A (its CollectionDefs through xmlBuilder)",
    "services/erpMasters.ts": "Part A (its defs through xmlBuilder)",
    "services/syncOrchestrator.ts": "Part A (its defs through xmlBuilder)",
    "config/collections.ts": "Part A (the defs themselves)",
    "services/stockJournal.ts": "writes only (Import Data)",
    "services/voucherPusher.ts": "writes only (Import Data)",
    "converters/convert.ts": "reads replies, builds no request (mentions only in comments)",
    "services/debugGuard.ts": "refuses requests (the /api/tally/debug allowlist), builds none",
    "services/primaryMode.ts": "recognises Import requests, builds none",
    "services/tallyMock.ts": "the test transport",
    "services/tallyLog.ts": "logs requests, builds none",
    "services/xml.ts": "reads replies, builds no request",
  };

  const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.ts$/.test(n) ? [p] : [];
  });
  const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (m, p1) => p1 + " ".repeat(m.length - p1.length));
  const MARKERS = /<TALLYREQUEST>\s*(Export|Import)|\bbuild(Collection|Report|CollectionXml|ChangedVoucherXml|DayBookXml)\s*\(|<NATIVEMETHOD>/;

  const unlisted: string[] = [];
  const wildcardHits: string[] = [];
  let scanned = 0;
  for (const f of walk(SRC)) {
    const rel = relative(SRC, f).split("\\").join("/");
    const raw = readFileSync(f, "utf8");
    const code = stripComments(raw);
    if (!MARKERS.test(code)) continue;
    scanned++;
    if (!(rel in SITES_BY_FILE)) unlisted.push(rel);
    // A wildcard written into a request string, anywhere in the source (comments excluded).
    code.split("\n").forEach((line, i) => {
      if (/<(NATIVEMETHOD|FETCH)>\s*[^<$]*\*[^<]*<\/(NATIVEMETHOD|FETCH)>/.test(line)) wildcardHits.push(`${rel}:${i + 1}`);
    });
  }
  ok(`every file that builds a Tally request is listed (${scanned} files scanned)`, unlisted.length === 0,
    `not in SITES_BY_FILE: ${unlisted.join(", ")}. Add its requests to Part A first, then list the file`);
  ok("no wildcard written into any request template in server/src", wildcardHits.length === 0, `at ${wildcardHits.join(", ")}`);
  const counters = readFileSync(join(SRC, "services", "tallyCounters.ts"), "utf8");
  const counterXml = /`(<ENVELOPE>[^`]*MkAlterId[^`]*)`/.exec(counters)?.[1]?.replace(/\$\{[^}]*}/g, "ZZ TEST COMPANY");
  ok("the counter request (MkAlterId) is found in tallyCounters.ts and passes", !!counterXml && check(counterXml).length === 0, counterXml ? check(counterXml).join(" | ") : "could not find it");
  const counterFields = counterXml ? [...counterXml.matchAll(/<NATIVEMETHOD>([^<]*)<\/NATIVEMETHOD>/g)].map((m) => m[1]).join() : "";
  ok("the voucher counter request asks for exactly Name and AltVchId on a Company (the shape statusRoutine proved: AltMstId is NOT asked for), no filter and no dates", counterFields === "Name,AltVchId" && !/AltMstId/i.test(counterXml ?? "") && /<TYPE>Company<\/TYPE>/.test(counterXml ?? "") && !/<FILTER>|SVFROMDATE|SVTODATE/.test(counterXml ?? ""));
  const status = readFileSync(join(SRC, "services", "statusRoutine.ts"), "utf8");
  ok("statusRoutine.ts no longer carries a request template of its own", !/<ENVELOPE>/.test(status));
  const watcherSrc = readFileSync(join(SRC, "services", "changeWatcher.ts"), "utf8");
  ok("changeWatcher.ts builds no Tally request (it only calls readCounters, through its caller)", !/<ENVELOPE>|<NATIVEMETHOD>|tallyPost\(/.test(watcherSrc.replace(/\/\*[\s\S]*?\*\//g, "")));
  const delSrc = readFileSync(join(SRC, "services", "deletionCheck.ts"), "utf8");
  ok("deletionCheck.ts builds no Tally request of its own (it reuses the mirror's mark read and the counter read)", !/<ENVELOPE>|<NATIVEMETHOD>|tallyPost\(/.test(delSrc.replace(/\/\*[\s\S]*?\*\//g, "")));
  {
    const sent: string[] = [];
    tallyMock.installMock(async (_u, xml) => { sent.push(xml); return EMPTY_REPLY; });
    try { await deletionMod.realDeletionDeps(FAKE_URL, null as never, () => CO).list(CO); } catch { /* an empty list is not what is being checked */ }
    tallyMock.uninstallMock();
    ok("the deletion check's list request is byte-identical to the ERP mirror's mark read (AlterID above 0, Guid, Date, AlterID, VoucherTypeName)", sent.length === 1 && sent[0] === xmlBuilder.buildChangedVoucherXml(erpMirror.ERP_MIRROR_MARK_DEF, CO, 0));
    ok("and it names no entry block and no wildcard", sent.length === 1 && [...sent[0].matchAll(/<NATIVEMETHOD>([^<]*)<\/NATIVEMETHOD>/g)].map((m) => m[1]).sort().join() === "AlterID,Date,Guid,VoucherTypeName" && check(sent[0]).length === 0);
  }
  ok("no listed file is stale (each exists)", Object.keys(SITES_BY_FILE).every((k) => { try { statSync(join(SRC, k)); return true; } catch { return false; } }));

  console.log("\n  " + "-".repeat(62));
  console.log(`  Request sites checked: ${SITES.length} sites, ${checkedRequests} read requests, ${scanned} source files scanned`);
  if (failures.length) { console.log("\n  FAILURES, in plain English:"); for (const f of failures) console.log(`   - ${f}`); }
  console.log(`  ${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
