import { tallyReach, isNoAnswerCode } from "./services/agentBeat.js";
import * as http from "node:http";
import { URL } from "node:url";
import { XMLParser } from "fast-xml-parser";
import { recordTallyCall, classify, truncateForLog } from "./services/tallyLog.js";
import { mockTransport } from "./services/tallyMock.js";
import { decodeTallyBody, decodeXmlEntities } from "./services/xml.js";
import { companyRefusal, companyNamed, practiceGuidProblem, guidCheckRequired } from "./services/tallyRole.js";
import { primaryModeOn, primaryPinFailure, isImportRequest, PinRefused } from "./services/primaryMode.js";
import { tallyLane } from "./services/tallyLane.js";
import { gateBackgroundRequest } from "./services/tallyBusy.js";

// ─────────────────────────────────────────────────────────────────────
// XML Parser ───────────────────────────────────────────────────────────
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,  // Keep everything as strings — parsers handle conversion
  trimValues: true,
  isArray: (tag) => {
    const t = tag.toUpperCase().replace(/\.LIST$/, "");
    return ARRAY_TAGS.has(t);
  },
});

/**
 * P2.7: the same parse every read goes through, for a body that is already in hand (safePush's read-back). Sends nothing.
 */
export function parseTallyBody(body: string): any {
  return xmlParser.parse(body);
}

const ARRAY_TAGS = new Set([
  "TALLYMESSAGE", "VOUCHER", "LEDGER", "STOCKITEM", "STOCKGROUP", "UNIT", "COMPANY", "GODOWN", "COSTCENTRE",
  "ALLLEDGERENTRIES", "LEDGERENTRIES", "ALLINVENTORYENTRIES", "INVENTORYENTRIES",
  "BILLALLOCATIONS", "BATCHALLOCATIONS", "ACCOUNTINGALLOCATIONS",
  "BANKALLOCATIONS", "COSTCENTREALLOCATIONS", "COSTALLOCATIONS",
  "GSTDETAILS", "HSNDETAILS", "STATEWISEDETAILS", "RATEDETAILS",
  "CATEGORYALLOCATIONS", "INVENTORYALLOCATIONS",
]);

/**
 * Everything that happens to a response body once it has arrived.
 *
 * Factored out so the mock transport goes through the SAME interpretation the
 * live socket does — the LINEERROR rejection, the exception log, the rawMode
 * branch and the parse. A mock that skips this would be testing a code path
 * production never runs, which is worse than no mock.
 *
 * Throws on a Tally-reported error or a parse failure; the caller settles.
 */
/**
 * Requests sent every few seconds by design (P2.1: the change watcher's counter read, about 28,800 a day). A SUCCESS of one of these writes no
 * console line and no exception-log row; a failure (an error reply, an empty or odd reply) is logged like any other, so the evidence of a
 * failure is never rotated out by routine successes (P8).
 */
const ROUTINE_READ_IDS: ReadonlySet<string> = new Set(["MkAlterId"]);

function interpretResponse(
  xml: string, body: string, label: string, ms: number, totalBytes: number,
  timeoutMs: number, rawMode: boolean, via: "tally" | "mock",
): any {
  const routine = ROUTINE_READ_IDS.has(label);
  if (!routine) console.log(`[${via}] ✓ ${label}: ${totalBytes} bytes in ${ms}ms`);

  /* Two ways Tally says no, and only one of them was ever read.
     <LINEERROR> is the familiar one. The other is the response HEADER's
     <STATUS>: 1 is success, 0 is failure, and Tally's own integration
     documentation gives it as the standard failure envelope with a
     STATUS.LIST/CODE/DESC in the body.
     Reproduced 17-Sep-2026: an Export with a nonsense TALLYREQUEST answers in
     134 bytes with STATUS=0 and NO LINEERROR at all — so everything here read
     it as a success carrying no data, which is indistinguishable from a real
     empty result. Both are now surfaced through the same channel. */
  /* Anchored INSIDE <HEADER>. A voucher carries its own <STATUS> element and a
     collection of them carries hundreds, so an unanchored match would read a
     voucher's field as the response's verdict and fail every good read. The
     header's is the only one that means "did this request succeed". */
  const header = /<HEADER>([\s\S]*?)<\/HEADER>/i.exec(body)?.[1] ?? "";
  const statusEl = /<STATUS>\s*(-?\d+)\s*<\/STATUS>/.exec(header)?.[1];
  const statusFailed = statusEl !== undefined && statusEl !== "1";
  const statusDesc = statusFailed
    ? (/<DESC>([^<]*)<\/DESC>/.exec(body)?.[1]?.trim() || "no reason given")
    : null;

  const lineError = body.includes("<LINEERROR>")
    ? decodeXmlEntities(body.match(/<LINEERROR>([^<]*)/)?.[1] ?? "").trim() || "unknown"
    : statusFailed
      ? `Tally returned STATUS=${statusEl}: ${statusDesc}`
      : null;
  if (lineError) console.error(`[${via}] ✗  TALLY ERROR: ${lineError}`);

  /* ── The exception log (guardrail P8) ──────────────────────────────
     Recorded HERE because this is the single chokepoint every request
     shape passes through — reads and writes alike. Today a read failure
     leaves only a console line naming the chunk, and a write failure
     loses its request XML entirely, so there is no record anywhere of
     WHICH shapes fail. Full bodies are kept on a failure only; a
     success keeps a digest, because 3,000 successful vouchers a day
     would bury the interesting rows. Never throws. */
  {
    const verdict = classify(body);
    const num = (tag: string) => {
      // `\\d`, not `\d`. In a template literal `\d` collapses to a bare "d",
      // so this read `<CREATED>(d+)</CREATED>` and matched nothing — every
      // created/altered/deleted/errors/exceptions field in the log was
      // silently undefined. Found while wiring the mock, 13-Sep-2026.
      const m = body.match(new RegExp(`<${tag}>\\s*(\\d+)\\s*</${tag}>`, "i"));
      return m ? Number(m[1]) : undefined;
    };
    const isImport = /<TALLYREQUEST>\s*Import/i.test(xml);
    const bad = verdict.outcome !== "ok";
    if (!routine || bad || lineError) recordTallyCall({
      at: new Date().toISOString(),
      label,
      kind: isImport ? "Import" : (xml.match(/<TYPE>([^<]+)<\/TYPE>/i)?.[1] ?? "Collection"),
      objectType: xml.match(/<COLLECTION[^>]*>\s*<TYPE>([^<]+)<\/TYPE>/i)?.[1],
      fields: [...xml.matchAll(/<NATIVEMETHOD>([^<]+)<\/NATIVEMETHOD>/gi)].map((m) => m[1]),
      filter: xml.match(/<SYSTEM[^>]*NAME="[^"]*"[^>]*>([\s\S]*?)<\/SYSTEM>/i)?.[1],
      timeoutMs,
      elapsedMs: ms,
      bytesIn: totalBytes,
      outcome: verdict.outcome,
      note: verdict.note,
      created: num("CREATED"),
      altered: num("ALTERED"),
      deleted: num("DELETED"),
      errors: num("ERRORS"),
      exceptions: num("EXCEPTIONS"),
      lineErrors: lineError ? [lineError] : undefined,
      ...(bad ? { requestXml: truncateForLog(xml), responseXml: truncateForLog(body) } : {}),
    });
  }

  if (rawMode) return body;

  // A LINEERROR response used to be resolved same as a real success —
  // every convertX() in converters/convert.ts falls through its
  // "no DATA node" branch for this exact shape (no ENVELOPE.BODY.DATA
  // on an error response), returning `{ tallymessage: [] }` — visually
  // identical to a legitimately empty collection. That silently
  // reported failed pulls (wrong company name, Tally not ready, an
  // invalid TDL request) as "0 rows synced" instead of a sync
  // failure. Reject here instead, once, at the source — every
  // consumer's existing catch/retry handling picks it up from there.
  if (lineError) throw new Error(`Tally reported an error: ${lineError}`);

  /* ── G7, at the only place that can enforce it for every reader ──────────
     A response with no <DATA> node is an error-shaped envelope, not a result.
     Every convertX() in converters/convert.ts falls through its "no DATA"
     branch for this shape and returns `{ tallymessage: [] }` — which is
     byte-identical to a legitimately empty collection. That is the blind spot
     the edge-case catalogue found: damage reported as a clean zero.

     Safe to reject here because this branch is reads only. Measured
     13-Sep-2026: all 8 captured response shapes carry a DATA node, and every
     push path (safePush, billSettlement, reconcile,
     statusRoutine, localSession, changeDetector) passes rawMode=true and so
     never reaches this line. */
  if (!/<DATA>/i.test(body)) {
    throw new Error(
      `Tally returned no <DATA> node (${totalBytes} bytes) for "${label}". This is an ` +
      `error-shaped envelope, not an empty result — reporting it as "0 rows synced" is ` +
      `how a failed pull looks exactly like a quiet day.`,
    );
  }

  try {
    return xmlParser.parse(body);
  } catch (parseErr: any) {
    console.error(`[${via}] ✗ XML parse failed: ${parseErr.message}`);
    console.error(`[${via}]   First 500 chars: ${body.slice(0, 500)}`);
    throw new Error(`XML parse failed: ${parseErr.message}`);
  }
}

/**
 * POST XML to Tally using node:http with SOCKET-LEVEL timeout.
 * Unlike fetch(), this properly handles Tally's slow response generation.
 *
 * @param tallyUrl  e.g. "http://localhost:9000"
 * @param xml       XML request body
 * @param timeoutMs Socket timeout (default 5 minutes)
 * @param rawMode   If true, return raw string instead of parsed object
 * @param signal    Optional AbortSignal to cancel the request externally
 */
export function tallyPost(tallyUrl: string, xml: string, timeoutMs = 300_000, rawMode = false, signal?: AbortSignal): Promise<any> {
  /* A background reader (watcher, old mirror, scans, pull syncs: tallyBusy.ts `runAsBackground`) waits here while a push holds Tally, and a push
     starts only when none is on the wire. Everything else passes straight through. The wait is outside the request's own timeout. */
  return gateBackgroundRequest(() => tallyPostGated(tallyUrl, xml, timeoutMs, rawMode, signal), (xml.match(/<ID[^>]*>([^<]+)/)?.[1] ?? (isImportRequest(xml) ? "Import" : "request")).trim());
}

function tallyPostGated(tallyUrl: string, xml: string, timeoutMs: number, rawMode: boolean, signal?: AbortSignal): Promise<any> {
  /* #128 — this laptop talks only to the practice company, identified by GUID.
     The name check and the GUID check both run before the mock and before the
     socket, so a refused request sends no XML. The company listing names no
     company, so the GUID check cannot recurse into itself. */
  const refusal = companyRefusal(xml);
  if (refusal) return Promise.reject(new Error(refusal));
  const named = companyNamed(xml);
  /* D-M.248: the single-primary mode (primaryMode.ts, OFF unless MKCP_PRIMARY_MODE=on). Every WRITE names a company whose GUID is the pinned
     one, read from a fresh company listing (never the 45 s cache: a write is the one request that must not trust a stale answer). Reads are
     not held to the pin (last year's company may be read). With the mode on and the GUID unset, every write is refused. */
  if (primaryModeOn()) {
    /* D-M.256 item 5: in the primary mode every request goes through the one lane (tallyLane.ts): one at a time, a write ahead of any waiting
       read. The pin check and the write are ONE hold of the lane, so no other request can come between the listing and the Import. */
    const label = (xml.match(/<ID[^>]*>([^<]+)/)?.[1] || "request").trim();
    if (isImportRequest(xml)) {
      return tallyLane.run("write", label, async () => {
        const refused = (m: string, definite: boolean): never => { throw new PinRefused(m, definite); };
        if (((xml.match(/<SVCURRENTCOMPANY[ >]/gi) ?? []).length) > 1) refused("refused: this write names more than one company, so the pinned company cannot be checked. Nothing was sent to Tally.", true);
        if (named === null) refused("refused: this write names no company, so the pinned company cannot be checked. Nothing was sent to Tally.", true);
        let listing: string;
        try { listing = await freshListing(tallyUrl); }
        catch (e) { return refused(`refused: Tally's company list could not be read (${(e as Error).message.slice(0, 120)}), so the pinned company cannot be checked. Nothing was sent to Tally.`, false); }
        const why = primaryPinFailure(named as string, listing);
        if (why) refused(why.reason, why.definite);
        return tallyPostNow(tallyUrl, xml, timeoutMs, rawMode, signal);
      }, signal);
    }
    return tallyLane.run("read", label, () => (named === null || !guidCheckRequired()
      ? tallyPostNow(tallyUrl, xml, timeoutMs, rawMode, signal)
      : verifyPracticeGuid(tallyUrl, named).then((guidRefusal) =>
        guidRefusal ? Promise.reject(new Error(guidRefusal)) : tallyPostNow(tallyUrl, xml, timeoutMs, rawMode, signal))), signal);
  }
  if (named === null || !guidCheckRequired()) return tallyPostNow(tallyUrl, xml, timeoutMs, rawMode, signal);
  return verifyPracticeGuid(tallyUrl, named).then((guidRefusal) =>
    guidRefusal ? Promise.reject(new Error(guidRefusal)) : tallyPostNow(tallyUrl, xml, timeoutMs, rawMode, signal));
}

/** Reads the company listing and checks the named company's GUID. Null = may go. */
/* The listing is cached for 45 s, so a company check costs one listing per window
   rather than one per request. A duplicate loaded inside the window is seen only
   once the window closes. Only a successful listing is cached. */
const LISTING_TTL_MS = 45_000;
let listingCache: { url: string; at: number; xml: string } | null = null;

export function resetListingCache(): void { listingCache = null; }

/** A company listing read now, never from the cache (and it refreshes the cache). */
async function freshListing(tallyUrl: string): Promise<string> {
  const xml: string = await tallyPostNow(tallyUrl, HEALTH_XML, 10_000, true);
  listingCache = { url: tallyUrl, at: Date.now(), xml };
  return xml;
}

async function companyListing(tallyUrl: string): Promise<string> {
  const now = Date.now();
  if (listingCache && listingCache.url === tallyUrl && now - listingCache.at < LISTING_TTL_MS) return listingCache.xml;
  const xml: string = await tallyPostNow(tallyUrl, HEALTH_XML, 10_000, true);
  listingCache = { url: tallyUrl, at: Date.now(), xml };
  return xml;
}

async function verifyPracticeGuid(tallyUrl: string, named: string): Promise<string | null> {
  return practiceGuidProblem(named, await companyListing(tallyUrl));
}

function tallyPostNow(tallyUrl: string, xml: string, timeoutMs: number, rawMode: boolean, signal?: AbortSignal): Promise<any> {

  /* ── The mock (Phase 1.2) ────────────────────────────────────────────────
     Intercepted here, at the one place every request shape passes through,
     so a test exercises the real builders, the real converters and the real
     error handling — only the socket is replaced. Null in production; an
     installed transport is always a deliberate act by a test. */
  const mock = mockTransport();
  if (mock) {
    const label = xml.match(/<ID[^>]*>([^<]+)/)?.[1] || "request";
    const t0 = Date.now();
    return mock(tallyUrl, xml, timeoutMs).then((body) =>
      interpretResponse(xml, body, label, Date.now() - t0, Buffer.byteLength(body), timeoutMs, rawMode, "mock"),
    );
  }

  return new Promise((resolve, reject) => {
    const url = new URL(tallyUrl);
    const label = xml.match(/<ID[^>]*>([^<]+)/)?.[1] || "request";
    const t0 = Date.now();
    let settled = false;
    // Stored so settle() can remove it — { once: true } only auto-removes when the event fires;
    // for successful requests the signal is never aborted so the listener would leak, causing
    // "MaxListenersExceededWarning: 11 abort listeners added to [AbortSignal]" after ~10 requests.
    let abortHandler: (() => void) | undefined;

    const reqBody = Buffer.from(xml, "utf-8");

    // Hard wall-clock deadline — prevents infinite hangs even if socket timeout doesn't fire
    const hardDeadline = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.error(`[tally] ✗ ${label}: HARD DEADLINE after ${((Date.now() - t0) / 1000).toFixed(0)}s — destroying request`);
      tallyReach.noAnswer(Date.now());   // P2.8
      req.destroy();
      reject(new Error(`Tally hard timeout: ${label} took longer than ${Math.round(timeoutMs / 1000)}s (wall-clock)`));
    }, timeoutMs + 5_000); // 5s grace beyond the socket timeout

    function settle(fn: () => void) {
      if (settled) return;
      settled = true;
      clearTimeout(hardDeadline);
      // Remove the abort listener so it doesn't accumulate on the shared AbortSignal
      if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
      fn();
    }

    // Handle external abort (client disconnect)
    if (signal) {
      if (signal.aborted) {
        clearTimeout(hardDeadline);
        return reject(new Error(`Aborted: ${label}`));
      }
      abortHandler = () => {
        if (!settled) {
          settled = true;
          clearTimeout(hardDeadline);
          if (abortHandler) signal.removeEventListener("abort", abortHandler);
          req.destroy();
          reject(new Error(`Aborted: ${label}`));
        }
      };
      signal.addEventListener("abort", abortHandler);
    }

    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port || 9000,
        path: "/",
        method: "POST",
        headers: {
          "Content-Type": "text/xml; charset=utf-8",
          "Content-Length": reqBody.length,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        // Reset timeout on each data chunk — Tally sends data in bursts
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          totalBytes += chunk.length;
          // Reset socket timeout since we're receiving data
          res.socket?.setTimeout(timeoutMs);
        });

        res.on("end", () => {
          const ms = Date.now() - t0;
          // BOM-aware (xml.ts): a UTF-16 reply decoded as UTF-8 has a NUL between
          // every character, fails the <DATA> check, and reads as a broken envelope.
          const body = decodeTallyBody(Buffer.concat(chunks));
          tallyReach.answered(Date.now());   // P2.8: a reply came back, whatever it says (agentBeat.ts)
          try {
            const out = interpretResponse(xml, body, label, ms, totalBytes, timeoutMs, rawMode, "tally");
            settle(() => resolve(out));
          } catch (e: any) {
            settle(() => reject(e));
          }
        });

        res.on("error", (err) => {
          settle(() => reject(new Error(`Response error: ${err.message}`)));
        });
      }
    );

    // Socket-level timeout — fires if NO DATA received for timeoutMs
    req.on("timeout", () => {
      console.error(`[tally] ✗ ${label}: TIMEOUT after ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      if (!settled) tallyReach.noAnswer(Date.now());   // P2.8
      req.destroy(new Error(`Tally timeout: ${label} took longer than ${Math.round(timeoutMs / 1000)}s`));
    });

    req.on("error", (err: any) => {
      if (!settled && isNoAnswerCode(err.code)) tallyReach.noAnswer(Date.now());   // P2.8 (a reset or an abort is not counted)
      if (err.code === "ECONNREFUSED") {
        settle(() => reject(new Error("Cannot connect to Tally at " + tallyUrl + " — is TallyPrime running with ODBC enabled on port 9000?")));
      } else if (err.code === "ECONNRESET") {
        settle(() => reject(new Error("Tally reset the connection — the company may not be loaded or the request was invalid")));
      } else {
        settle(() => reject(new Error(`Tally request failed (${label}): ${err.message}`)));
      }
    });

    if (!ROUTINE_READ_IDS.has(label)) console.log(`[tally] → ${label} (${reqBody.length} bytes, timeout ${Math.round(timeoutMs / 1000)}s)`);
    req.write(reqBody);
    req.end();
  });
}

export async function tallyPostWithRetry(
  tallyUrl: string, xml: string, timeoutMs = 300_000, rawMode = false, maxRetries = 2, signal?: AbortSignal
): Promise<any> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (signal?.aborted) throw new Error("Aborted");
      if (attempt > 0) {
        console.log(`[tally] Retry ${attempt}/${maxRetries}...`);
        await new Promise(r => setTimeout(r, 2000 * attempt));
      }
      return await tallyPost(tallyUrl, xml, timeoutMs, rawMode, signal);
    } catch (e: any) {
      lastError = e;
      // Abort errors are never retriable
      if (e.message?.includes('Aborted')) throw e;
      const retriable = e.message?.includes('timeout') ||
                        e.message?.includes('ECONNREFUSED') ||
                        e.message?.includes('ECONNRESET') ||
                        e.message?.includes('XML parse failed');
      if (!retriable || attempt === maxRetries) throw e;
      console.error(`[tally] ✗ Attempt ${attempt + 1} failed: ${e.message}`);
    }
  }
  throw lastError;
}

// ─────────────────────────────────────────────────────────────────────
// XML REQUEST BUILDERS
// Using EXACT formats from official Tally documentation:
// https://help.tallysolutions.com/integration-with-tallyprime/
// ─────────────────────────────────────────────────────────────────────

/**
 * Simple health check — use Collection type for company list
 * Reference: TallyPrime XML API Guide - Collection-based exports
 */
export const HEALTH_XML = `<ENVELOPE>
<HEADER>
<VERSION>1</VERSION>
<TALLYREQUEST>Export</TALLYREQUEST>
<TYPE>Collection</TYPE>
<ID>List of Companies</ID>
</HEADER>
<BODY>
<DESC>
<STATICVARIABLES>
<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
</STATICVARIABLES>
<TDL>
<TDLMESSAGE>
<COLLECTION NAME="List of Companies" ISMODIFY="Yes">
<NATIVEMETHOD>Guid</NATIVEMETHOD>
<NATIVEMETHOD>Name</NATIVEMETHOD>
</COLLECTION>
</TDLMESSAGE>
</TDL>
</DESC>
</BODY>
</ENVELOPE>`;

// ─────────────────────────────────────────────────────────────────────
// Monthly Chunking — splits a FY date range into monthly requests
// ─────────────────────────────────────────────────────────────────────

export interface DateChunk {
  from: string;  // YYYYMMDD
  to: string;    // YYYYMMDD
  label: string; // e.g. "Apr 2025"
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function getMonthlyChunks(fromDate: string, toDate: string): DateChunk[] {
  const chunks: DateChunk[] = [];

  let year = parseInt(fromDate.slice(0, 4), 10);
  let month = parseInt(fromDate.slice(4, 6), 10); // 1-based
  const endYear = parseInt(toDate.slice(0, 4), 10);
  const endMonth = parseInt(toDate.slice(4, 6), 10);
  const endDay = parseInt(toDate.slice(6, 8), 10);
  const startDay = parseInt(fromDate.slice(6, 8), 10);

  let isFirst = true;
  while (year < endYear || (year === endYear && month <= endMonth)) {
    const chunkFromDay = isFirst ? startDay : 1;
    const isLast = year === endYear && month === endMonth;
    const lastDayOfMonth = new Date(year, month, 0).getDate();
    const chunkToDay = isLast ? endDay : lastDayOfMonth;

    const mm = String(month).padStart(2, "0");
    const from = `${year}${mm}${String(chunkFromDay).padStart(2, "0")}`;
    const to = `${year}${mm}${String(chunkToDay).padStart(2, "0")}`;
    const label = `${MONTH_NAMES[month - 1]} ${year}`;

    chunks.push({ from, to, label });

    isFirst = false;
    month++;
    if (month > 12) {
      month = 1;
      year++;
    }
  }

  return chunks;
}

/**
 * Daily Chunking — splits a date range into individual day requests.
 * Slower but more reliable for large datasets or problematic date ranges.
 */
export function getDailyChunks(fromDate: string, toDate: string): DateChunk[] {
  const chunks: DateChunk[] = [];

  const startYear = parseInt(fromDate.slice(0, 4), 10);
  const startMonth = parseInt(fromDate.slice(4, 6), 10) - 1;
  const startDay = parseInt(fromDate.slice(6, 8), 10);
  const endYear = parseInt(toDate.slice(0, 4), 10);
  const endMonth = parseInt(toDate.slice(4, 6), 10) - 1;
  const endDay = parseInt(toDate.slice(6, 8), 10);

  const current = new Date(startYear, startMonth, startDay);
  const end = new Date(endYear, endMonth, endDay);

  while (current <= end) {
    const y = current.getFullYear();
    const m = String(current.getMonth() + 1).padStart(2, "0");
    const d = String(current.getDate()).padStart(2, "0");
    const dateStr = `${y}${m}${d}`;
    const label = `${d} ${MONTH_NAMES[current.getMonth()]} ${y}`;

    chunks.push({ from: dateStr, to: dateStr, label });

    current.setDate(current.getDate() + 1);
  }

  return chunks;
}

/**
 * Weekly Chunking — splits a date range into 7-day blocks.
 * Good balance between monthly (too large) and daily (too many requests).
 */
export function getWeeklyChunks(fromDate: string, toDate: string): DateChunk[] {
  const chunks: DateChunk[] = [];

  const startYear = parseInt(fromDate.slice(0, 4), 10);
  const startMonth = parseInt(fromDate.slice(4, 6), 10) - 1;
  const startDay = parseInt(fromDate.slice(6, 8), 10);
  const endYear = parseInt(toDate.slice(0, 4), 10);
  const endMonth = parseInt(toDate.slice(4, 6), 10) - 1;
  const endDay = parseInt(toDate.slice(6, 8), 10);

  const current = new Date(startYear, startMonth, startDay);
  const end = new Date(endYear, endMonth, endDay);

  while (current <= end) {
    const weekEnd = new Date(current);
    weekEnd.setDate(weekEnd.getDate() + 6);
    if (weekEnd > end) weekEnd.setTime(end.getTime());

    const fromStr = `${current.getFullYear()}${String(current.getMonth() + 1).padStart(2, "0")}${String(current.getDate()).padStart(2, "0")}`;
    const toStr = `${weekEnd.getFullYear()}${String(weekEnd.getMonth() + 1).padStart(2, "0")}${String(weekEnd.getDate()).padStart(2, "0")}`;
    const label = `${current.getDate()} ${MONTH_NAMES[current.getMonth()]} — ${weekEnd.getDate()} ${MONTH_NAMES[weekEnd.getMonth()]} ${weekEnd.getFullYear()}`;

    chunks.push({ from: fromStr, to: toStr, label });

    current.setDate(current.getDate() + 7);
  }

  return chunks;
}

