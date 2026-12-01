/**
 * JOB: read Tally's voucher change counter (P2.1). Nothing else: no database, no sync, so the change watcher (changeWatcher.ts), the
 * status check (statusRoutine.ts) and the request allowlist test can all use it.
 *
 * ── The request is the proven one, byte for byte ─────────────────────────
 * `countersRequest` is exactly what the status check's `readAlterId` has always sent and Tally has always answered: a Company collection
 * naming `Name` and `AltVchId`, no filter, no entry blocks, no wildcard (29-Nov-2026 probe: 7 to 11 ms, and the counter moved on every
 * create and edit). It must stay byte-identical; scripts/test-change-watcher.ts compares it with a literal copy.
 *
 * ── AltMstId is NOT asked for ─────────────────────────────────────────────
 * An earlier request that named both AltMstId and AltVchId on the Company came back as a count block with no COMPANY objects, so both
 * counters read as 0, every time (changeDetector.ts header, ARCHITECTURE.md). Whether AltMstId can be added to the proven request is not
 * known. So masters stay on RealtimeSync's own cheap per-tick poll, and `masterCounterProbeRequest` below is written down and NOT CALLED by
 * anything: it exists for the dummy-company run (gate G5) that settles the question. Until that run says yes, nothing in the agent sends it.
 */
import { tallyPost } from "../tally.js";
import { escapeXml as escXml, decodeXmlEntities } from "./xml.js";

const num = (s: string | undefined) => { const n = parseInt(String(s ?? "").replace(/[^\d-]/g, ""), 10); return Number.isFinite(n) ? n : null; };

/**
 * What one read of the company object gave. `vouchers` is AltVchId: it moves on any voucher create or edit, and on a DELETE too (dummy run,
 * 1-Dec-2026: a Create moves it by exactly 1 (4 of 4), an Alter by 1, a Delete by 2). The step is not a count of vouchers; it says "something
 * moved", and P2.2's list compare is what names a deleted voucher. `name` is the company the reply is about. `null` means the reply did not
 * carry it (never asked, or Tally answered nothing), a different fact from zero (G7).
 */
export interface TallyCounters { vouchers: number | null; name: string | null }

/** The one request that reads the counter: the status check's own, unchanged. */
export function countersRequest(company: string): string {
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>MkAlterId</ID></HEADER>
<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
<SVCURRENTCOMPANY>${escXml(company)}</SVCURRENTCOMPANY></STATICVARIABLES>
<TDL><TDLMESSAGE><COLLECTION NAME="MkAlterId" ISMODIFY="No"><TYPE>Company</TYPE>
<NATIVEMETHOD>Name</NATIVEMETHOD><NATIVEMETHOD>AltVchId</NATIVEMETHOD>
</COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
}

/**
 * NOT CALLED by anything. The request that would ask for the master counter beside the voucher one, for the dummy-company run (G5) that
 * has to prove Tally answers it with a COMPANY object carrying ALTMSTID, before any agent code is allowed to send it. Its own request id,
 * so a log row can never be mistaken for the routine read.
 */
export function masterCounterProbeRequest(company: string): string {
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>MkAltMstProbe</ID></HEADER>
<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
<SVCURRENTCOMPANY>${escXml(company)}</SVCURRENTCOMPANY></STATICVARIABLES>
<TDL><TDLMESSAGE><COLLECTION NAME="MkAltMstProbe" ISMODIFY="No"><TYPE>Company</TYPE>
<NATIVEMETHOD>Name</NATIVEMETHOD><NATIVEMETHOD>AltVchId</NATIVEMETHOD><NATIVEMETHOD>AltMstId</NATIVEMETHOD>
</COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
}

/** NOT CALLED by anything (see above). Returns the master counter, or null when the reply carries no COMPANY object or no ALTMSTID. */
export async function probeMasterCounter(tallyUrl: string, company: string, timeoutMs = COUNTER_READ_TIMEOUT_MS): Promise<number | null> {
  const resp: string = await tallyPost(tallyUrl, masterCounterProbeRequest(company), timeoutMs, true);
  const scope = companyScope(resp, company);
  return scope === null ? null : num(/<ALTMSTID[^>]*>([^<]*)<\/ALTMSTID>/.exec(scope)?.[1]);
}

/**
 * Ceiling for one counter read. An idle Tally answers in 7 to 19 ms (29-Nov and 1-Dec-2026 probes; the first read of a run, 400 ms, includes the
 * transport's company-list check). But Tally has one thread: when a person is working in it, or it is busy with a request this agent does not
 * track, a read waits its turn, and voucher reads on the dummy take 7 to 24 s (1-Dec-2026). Ten seconds fired falsely (a read queued behind a
 * 23 s read-back timed out), so the ceiling is 30 s, the status check's own. A read that waits and then answers is a good read, never a failure.
 */
export const COUNTER_READ_TIMEOUT_MS = 30_000;

/**
 * One read of the counter. Throws when Tally does not answer, so a caller can tell "no answer" from "no change".
 * A reply that arrives without the counter comes back with `vouchers: null`.
 */
export async function readCounters(tallyUrl: string, company: string, timeoutMs = COUNTER_READ_TIMEOUT_MS): Promise<TallyCounters> {
  const resp: string = await tallyPost(tallyUrl, countersRequest(company), timeoutMs, true);
  return countersFromXml(resp, company);
}

/** One company name against another the way Tally compares them: entity-decoded, trimmed, without regard to case. */
export function sameCompany(a: string, b: string): boolean {
  const n = (s: string) => decodeXmlEntities(s).trim().toLowerCase();
  return n(a) === n(b);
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

/** The counter and the company name in a reply, from the named company's block. Several blocks and none the named one gives both null, never another company's number. */
export function countersFromXml(resp: string, company: string): TallyCounters {
  const scope = companyScope(resp, company);
  if (scope === null) return { vouchers: null, name: null };
  const nameAttr = /<COMPANY\b[^>]*\bNAME="([^"]*)"/.exec(scope)?.[1];
  const nameTag = /<NAME\b[^>]*>([^<]*)<\/NAME>/.exec(scope)?.[1];
  const name = (nameAttr ?? nameTag ?? "").trim();
  return { vouchers: num(/<ALTVCHID[^>]*>([^<]*)<\/ALTVCHID>/.exec(scope)?.[1]), name: name ? decodeXmlEntities(name) : null };
}
