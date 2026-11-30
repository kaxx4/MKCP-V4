/**
 * JOB: read Tally's two change counters in one request (P2.1). Nothing else: no database, no sync, so the change watcher
 * (changeWatcher.ts), the status check (statusRoutine.ts) and the request allowlist test can all use it.
 *
 * The request is the shape the status check has always sent and Tally has always answered (a Company collection, named fields, no filter,
 * no entry blocks, no wildcard): a Company type is in KNOWN_TYPES, and an unrecognised type or method is what freezes TallyPrime, so this
 * file never builds anything else. Covered by scripts/test-tally-request-allowlist.ts and scripts/test-change-watcher.ts.
 */
import { tallyPost } from "../tally.js";
import { escapeXml as escXml, decodeXmlEntities } from "./xml.js";

const num = (s: string | undefined) => { const n = parseInt(String(s ?? "").replace(/[^\d-]/g, ""), 10); return Number.isFinite(n) ? n : null; };

/**
 * The change counters Tally keeps on the company: AltVchId moves on any voucher create or edit, AltMstId on any master create or edit.
 * A deletion moves neither (P2.2 finds deletions). `null` means "this reply did not carry it" (never asked, or Tally answered nothing),
 * which is a different fact from zero (G7).
 */
export interface TallyCounters { vouchers: number | null; masters: number | null }

/** The one request that reads the counters: a Company collection, named fields only, no filter, no entry blocks (the shape this check has always used). */
export function countersRequest(company: string): string {
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>MkAlterId</ID></HEADER>
<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
<SVCURRENTCOMPANY>${escXml(company)}</SVCURRENTCOMPANY></STATICVARIABLES>
<TDL><TDLMESSAGE><COLLECTION NAME="MkAlterId" ISMODIFY="No"><TYPE>Company</TYPE>
<NATIVEMETHOD>Name</NATIVEMETHOD><NATIVEMETHOD>AltVchId</NATIVEMETHOD><NATIVEMETHOD>AltMstId</NATIVEMETHOD>
</COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
}

/** Ceiling for one counter read. A healthy read takes 7 to 11 ms (29-Nov-2026 probe); ten seconds means Tally is stuck. */
export const COUNTER_READ_TIMEOUT_MS = 10_000;

/**
 * Both counters in one request. Throws when Tally does not answer, so a caller can tell "no answer" from "no change".
 * A reply that arrives without a counter comes back with that counter null.
 */
export async function readCounters(tallyUrl: string, company: string, timeoutMs = COUNTER_READ_TIMEOUT_MS): Promise<TallyCounters> {
  const resp: string = await tallyPost(tallyUrl, countersRequest(company), timeoutMs, true);
  return countersFromXml(resp, company);
}

/** The named company's block of a reply (the whole reply for one block or none), or null when there are several blocks and none is the named one. */
function companyScope(resp: string, company: string): string | null {
  const blocks = [...resp.matchAll(/<COMPANY\b([^>]*)>[\s\S]*?<\/COMPANY>/g)].map((m) => ({
    name: decodeXmlEntities(/\bNAME="([^"]*)"/.exec(m[1])?.[1] ?? "").trim().toLowerCase(),
    xml: m[0],
  }));
  if (blocks.length <= 1) return resp;
  const want = company.trim().toLowerCase();
  return blocks.find((b) => b.name === want)?.xml ?? null;
}

/** Both counters in a reply, from the named company's block. Several blocks and none the named one gives both null, never another company's number. */
export function countersFromXml(resp: string, company: string): TallyCounters {
  const scope = companyScope(resp, company);
  if (scope === null) return { vouchers: null, masters: null };
  return {
    vouchers: num(/<ALTVCHID[^>]*>([^<]*)<\/ALTVCHID>/.exec(scope)?.[1]),
    masters: num(/<ALTMSTID[^>]*>([^<]*)<\/ALTMSTID>/.exec(scope)?.[1]),
  };
}
