/**
 * P2.8: the office PC's beat (services/agentBeat.ts). OFFLINE: no Tally, no Supabase. The only sockets are to a throw-away server on this
 * machine's loopback, which stands in for Tally's port, so the real `tallyPost()` transport is what is measured.
 *
 *   npx tsx server/scripts/test-agent-beat.ts
 *
 * What it proves:
 *   1  TallyReach: unknown until a request is made (never "down" from silence), down since the FIRST unanswered request of a run, answered clears it
 *   2  which socket errors count as "no answer" (a refused connection yes, a reset no)
 *   3  BeatThrottle: the first beat at once, then at most one a minute, a clock that steps back does not wedge it
 *   4  makeBeatDetails: base details plus a beat with time, version, Tally yes/no and the last counter; null between beats
 *   5  the real transport: an answering port, a closed port and a port that never replies each move TallyReach correctly; a request that Tally
 *      answers with an error is still an answer
 *   6  the lease write: ErpJobAgent sends the beat once a minute and sends no details (null) in between, on every round and on the renewal timer;
 *      without a beat source it sends what it always sent
 *   7  no extra requests: agentBeat.ts imports no Tally code and a beat round makes no request to the Tally port
 */
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { ErpJobAgent, Journal } from "../src/services/erpJobAgent.js";
import { TallyReach, BeatThrottle, BEAT_EVERY_MS, isNoAnswerCode, makeBeatDetails, setBeatCounterSource, tallyReach, type AgentBeat } from "../src/services/agentBeat.js";
import { tallyPost, HEALTH_XML } from "../src/tally.js";
import { memErpQueue } from "./rigs/lib/memErpQueue.js";
import { sandboxForRig } from "./rigs/lib/simTally.js";

sandboxForRig();
process.env.MKCP_OFFLINE = "true";
let pass = 0, fail = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  if (cond) { pass++; console.log(`  ok    ${label}`); } else { fail++; console.log(`  FAIL  ${label}${detail ? `  -  ${detail}` : ""}`); }
};
const section = (s: string) => console.log(`\n  ${s}\n  ${"-".repeat(66)}`);
const here = dirname(fileURLToPath(import.meta.url));

const T0 = Date.parse("2026-12-01T10:00:00Z");
const MIN = 60_000;

async function main(): Promise<void> {
  section("1  TallyReach");
  {
    const r = new TallyReach();
    ok("nothing asked yet: up is null, not false (G7)", r.snapshot().up === null && r.snapshot().downSince === null);
    r.noAnswer(T0);
    ok("the first unanswered request: down since that moment", r.snapshot().up === false && r.snapshot().downSince === new Date(T0).toISOString());
    r.noAnswer(T0 + 5 * MIN);
    ok("a later unanswered request does not move the start of the run", r.snapshot().downSince === new Date(T0).toISOString());
    r.answered(T0 + 12 * MIN);
    const s = r.snapshot();
    ok("an answer clears it", s.up === true && s.downSince === null && s.lastAnswerAt === new Date(T0 + 12 * MIN).toISOString());
    r.noAnswer(T0 + 20 * MIN);
    ok("a new run after an answer starts its own clock", r.snapshot().downSince === new Date(T0 + 20 * MIN).toISOString());
    r.reset();
    ok("reset forgets everything", r.snapshot().up === null);
  }

  section("2  which errors say 'no answer'");
  ok("refused, timed out and unreachable count", ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE"].every(isNoAnswerCode));
  ok("a reset does not, and neither does no code", !isNoAnswerCode("ECONNRESET") && !isNoAnswerCode(undefined) && !isNoAnswerCode("EACCES"));

  section("3  BeatThrottle");
  {
    const t = new BeatThrottle();
    ok("the first beat goes at once", t.take(T0));
    ok("nothing more inside the minute", !t.take(T0 + 1) && !t.take(T0 + 30_000) && !t.take(T0 + BEAT_EVERY_MS - 1));
    ok("one at the minute", t.take(T0 + BEAT_EVERY_MS));
    ok("and not again straight after", !t.take(T0 + BEAT_EVERY_MS + 5_000));
    const back = new BeatThrottle();
    back.take(T0);
    ok("a clock that steps back lets one through rather than wedging", back.take(T0 - 5 * MIN));
  }

  section("4  makeBeatDetails");
  {
    let now = T0;
    const reach = new TallyReach();
    reach.answered(T0 - 1000);
    let counter: number | null = 41;
    const make = makeBeatDetails({ throttle: new BeatThrottle(), version: () => "1.6.0", reach: () => reach.snapshot(), counter: () => counter });
    const first = make({ nonce: "n1", red: [] }, now) as { nonce: string; beat: AgentBeat } | null;
    ok("the first call carries the base details and a beat", !!first && first.nonce === "n1" && !!first.beat);
    ok("the beat has the time, the version, Tally's state and the counter",
      first!.beat.at === new Date(T0).toISOString() && first!.beat.version === "1.6.0" && first!.beat.tally.up === true && first!.beat.counter === 41);
    ok("a round 30 s later sends no details at all", make({ nonce: "n1", red: [] }, now + 30_000) === null);
    reach.noAnswer(T0 + 40_000);
    counter = 42;
    now = T0 + MIN;
    const next = make({ nonce: "n1", red: [] }, now) as { beat: AgentBeat } | null;
    ok("a minute later it carries what changed: Tally down since 40 s in, counter 42",
      !!next && next.beat.tally.up === false && next.beat.tally.downSince === new Date(T0 + 40_000).toISOString() && next.beat.counter === 42);
    const broken = makeBeatDetails({ throttle: new BeatThrottle(), reach: () => { throw new Error("x"); } })({ nonce: "n" }, T0) as { nonce: string; beat?: unknown } | null;
    ok("a beat that cannot be made sends the base details, never throws", !!broken && broken.nonce === "n" && broken.beat === undefined);
    setBeatCounterSource(() => 7);
    const viaSource = makeBeatDetails({ throttle: new BeatThrottle(), reach: () => reach.snapshot() })({}, T0) as { beat: AgentBeat };
    ok("the counter comes from the change watcher's source when none is passed", viaSource.beat.counter === 7);
    setBeatCounterSource(null);
    ok("with no watcher the counter is null", (makeBeatDetails({ throttle: new BeatThrottle(), reach: () => reach.snapshot() })({}, T0) as { beat: AgentBeat }).beat.counter === null);
  }

  section("5  the real transport against a stand-in for Tally's port");
  {
    const requests: string[] = [];
    const answering = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => { requests.push(body); res.end(body.includes("ERRORME") ? "<ENVELOPE><LINEERROR>no such thing</LINEERROR></ENVELOPE>" : "<ENVELOPE><DATA>ok</DATA></ENVELOPE>"); });
    });
    const hanging = http.createServer(() => { /* never answers */ });
    await Promise.all([new Promise<void>((r) => answering.listen(0, "127.0.0.1", r)), new Promise<void>((r) => hanging.listen(0, "127.0.0.1", r))]);
    const urlOf = (s: http.Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const closed = http.createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const closedUrl = urlOf(closed);
    await new Promise<void>((r) => closed.close(() => r()));
    const quiet = console.log, quietErr = console.error; const ask = (url: string, xml: string, ms = 5_000) => { console.log = () => {}; console.error = () => {}; return tallyPost(url, xml, ms, true).finally(() => { console.log = quiet; console.error = quietErr; }); };
    const REQ = HEALTH_XML;   // the company list: names no company, so the practice-company fence lets it through

    tallyReach.reset();
    ok("before any request it is not known", tallyReach.snapshot().up === null);
    await ask(urlOf(answering), REQ);
    ok("a reply makes it up", tallyReach.snapshot().up === true && tallyReach.snapshot().lastAnswerAt !== null);
    await ask(closedUrl, REQ).then(() => ok("a closed port rejects", false), () => ok("a closed port rejects", true));
    ok("a refused connection makes it down, with a start time", tallyReach.snapshot().up === false && tallyReach.snapshot().downSince !== null);
    const since = tallyReach.snapshot().downSince;
    await ask(closedUrl, REQ).catch(() => undefined);
    ok("the second refusal leaves the start where it was", tallyReach.snapshot().downSince === since);
    await ask(urlOf(answering), REQ);
    ok("a reply clears it again", tallyReach.snapshot().up === true && tallyReach.snapshot().downSince === null);
    await ask(urlOf(hanging), REQ, 300).then(() => ok("a port that never replies rejects", false), () => ok("a port that never replies rejects", true));
    ok("a timeout makes it down", tallyReach.snapshot().up === false);
    await ask(urlOf(answering), REQ + "<!-- ERRORME -->");
    ok("Tally answering with an error is still an answer", tallyReach.snapshot().up === true);
    const before = requests.length;

    section("6  the lease write");
    const dir = mkdtempSync(join(tmpdir(), "beat-journal-"));
    const seen: Array<{ at: number; details: unknown }> = [];
    let clock = T0;
    const mem = memErpQueue();
    const spy = { ...mem.queue, takeLease: (n: string, s: number, d?: unknown) => { seen.push({ at: clock, details: d }); return mem.queue.takeLease(n, s, d); } };
    const mk = (beat: boolean, n: number) => new ErpJobAgent({
      queue: spy, journal: new Journal(join(dir, `j${n}.jsonl`)), company: process.env.MKCP_PRACTICE_COMPANY!,
      push: async () => { throw new Error("no push expected"); }, find: async () => [], leaseSeconds: 90, jobLeaseSeconds: 120, wait: async () => {}, now: () => clock,
      ...(beat ? { beatDetails: makeBeatDetails({ throttle: new BeatThrottle(), version: () => "1.6.0", reach: () => tallyReach.snapshot(), counter: () => 5 }) } : {}),
    });
    const a = mk(true, 1);
    await a.heartbeat(); clock += 30_000; await a.heartbeat(); clock += 30_000; await a.heartbeat(); clock += 30_000; await a.heartbeat();
    const carried = seen.filter((s) => s.details !== null);
    ok("four rounds 30 s apart: the beat goes on the first and the third, nothing on the others", carried.length === 2 && seen[0]!.details !== null && seen[1]!.details === null && seen[2]!.details !== null && seen[3]!.details === null, JSON.stringify(seen.map((s) => s.details !== null)));
    ok("the beat on the wire has the four things asked for", (() => { const b = (carried[0]!.details as { beat: AgentBeat }).beat; return typeof b.at === "string" && b.version === "1.6.0" && "tally" in b && b.counter === 5; })());
    ok("the base details (nonce, red) still travel with it", (carried[0]!.details as { nonce: string; red: string[] }).nonce === a.nonce && Array.isArray((carried[0]!.details as { red: string[] }).red));
    seen.length = 0;
    const b = mk(false, 2);
    await b.heartbeat(); await b.heartbeat();
    ok("without a beat source every round sends the old details, as before", seen.length === 2 && seen.every((s) => (s.details as { nonce: string }).nonce === b.nonce && !("beat" in (s.details as object))));
    rmSync(dir, { recursive: true, force: true });

    section("7  no extra requests");
    ok("those rounds made no request to the Tally port", requests.length === before, `${requests.length - before} extra`);
    const src = readFileSync(join(here, "..", "src", "services", "agentBeat.ts"), "utf8");
    const importLines = src.split("\n").filter((l) => /^\s*import\b/.test(l) || /\brequire\(/.test(l));
    ok("agentBeat.ts imports nothing (so it cannot send a request)", importLines.length === 0, importLines.join(" | "));
    ok("agentBeat.ts does not call tallyPost", !/tallyPost\s*\(/.test(src.replace(/\/\*[\s\S]*?\*\//g, "")));
    await Promise.all([answering, hanging].map((s) => new Promise<void>((r) => { s.closeAllConnections?.(); s.close(() => r()); })));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
