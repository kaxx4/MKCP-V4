/**
 * JOB: right after safePush has read a pushed voucher back, write that ONE voucher into the old mirror (P2.7, "a pushed voucher shows at once").
 *
 * ── Why ───────────────────────────────────────────────────────────────────
 * The v3 stress test measured push to visible at 25 to 145 s: the voucher was in Tally and the push said done, but the mirror (the tables the
 * web app reads) only learned of it at the next scan. Everything needed is already in hand: safePush has just read the voucher back from Tally.
 *
 * ── What it does ──────────────────────────────────────────────────────────
 *  1. Takes the voucher block safePush READ BACK, never the payload we sent. What was sent is a wish; what Tally returned is the books.
 *  2. Makes it the same message shape a scan makes (the one parser, then `convertVouchers`), and refuses it when it is not trustworthy:
 *     no GUID (a made-up key would later duplicate the row), a date that does not parse, an empty ledger line (`voucherProblem`, the ERP
 *     mirror's own test, shared).
 *  3. Hands it to the existing one-voucher path, `SupabaseSync.syncVouchers([message], company)`. That is the writer every scan uses: the row,
 *     its ledger and inventory lines in one go, the change list, and the change signal (`mirror_change_signal`, after the commit) the web
 *     patches its screens from. No new writer is built here.
 *  4. Tells the change watcher (`nudge`, with the time of the read-back) before the write and how it went after, so the counter move this push made
 *     is not scanned a second time. The watcher still asks for one real scan a few minutes later (the row below is provisional).
 *
 * ── What it does not do ───────────────────────────────────────────────────
 *  - It sends NOTHING to Tally. The read-back is safePush's own request; this module imports no transport and makes no request.
 *  - At most `PUSH_MIRROR_MAX_CONCURRENT` (2) writes are on the wire at once; the rest wait their turn (the watcher is nudged at once, before any wait).
 *  - It is not waited for. safePush starts it and returns its answer at once (the watcher is nudged before that, synchronously); a slow database
 *    never slows a batch of pushes. `pushMirrorIdle()` is how a test or a shutdown waits for what is in flight.
 *  - It is insert-only (the write passes `afterPush`): a row a scan already wrote with a real AlterID is never overwritten, and no
 *    `tally_sync_history` row is written (it would make every client's freshness chip look just-synced).
 *  - It never fails a push. Any error, a missing client, a write that takes longer than `PUSH_MIRROR_TIMEOUT_MS`: one log line, and the
 *    normal scan catches the voucher up (the watcher is told the write failed, so it does not skip that scan).
 *  - It writes only a Create that created. An edit, a cancel or a delete go through the normal scan: an edit's change-list entry needs the new
 *    AlterID, which the read-back does not carry (below), and a deletion has no row to write.
 *  - It does not write the ERP mirror (`erp_mirror_rows`): nothing writes one voucher there today and it is not live until go-live. The ERP
 *    mirror loop is still kicked by the watcher as before.
 *
 * ── The row is provisional ────────────────────────────────────────────────
 * safePush's read-back (MkVerify) names a short field list. It returns the GUID and MASTERID without being asked, but not the AlterID (probed
 * on the dummy, 6-Nov-2026, scripts/probe-readback-alterid.ts), nor Reference, EffectiveDate or the e-way and e-invoice blocks (all empty on
 * a voucher that was only just created). So the row carries `alter_id` null, not 0 (G7: not asked is not zero). The next scan that reads above
 * the cursor finds it unmatched, rewrites it in full and announces it; the cursor is not moved by this write. That scan is the floor.
 *
 * ── OFF by default ────────────────────────────────────────────────────────
 * `PUSH_MIRROR_NOW=on` starts it (`pushMirrorOn`, read when the agent starts, never at import). Off: safePush behaves exactly as before, the
 * hook below is never installed and `afterReadBack` returns at once.
 */
import { parseTallyBody } from "../tally.js";
import { convertVouchers } from "../converters/convert.js";
import { voucherProblem } from "./voucherProblem.js";

/** The longest the push waits for the mirror write. A write that is still running after this carries on by itself; the push goes on. */
export const PUSH_MIRROR_TIMEOUT_MS = 8_000;

/** True only when PUSH_MIRROR_NOW=on. Off by default until the dummy rig has timed push to visible. */
export function pushMirrorOn(env: Record<string, string | undefined> = process.env): boolean {
  /* Owner, 4-Dec-2026 (1.5.35): on by default, so the office PC needs no settings edit; only an explicit `off` turns it off. */
  return (env.PUSH_MIRROR_NOW ?? "").trim().toLowerCase() !== "off";
}

export interface PushMirrorDeps {
  /**
   * The old mirror's one-voucher writer: `SupabaseSync.syncVouchers` called with `afterPush` (row, lines, change list, change signal; insert-only; no history row).
   * It may answer with the problems it met without throwing (a child-row failure) and how many vouchers it left alone because a scan already holds them.
   * Any problem, or a voucher left alone, counts as "did not land": the watcher is told so and the scan is not skipped.
   */
  write: (messages: any[], company: string) => Promise<void | { errors: string[]; skipped: number }>;
  /** Is this the company the old mirror keeps? A push to any other company (last year's books) is not written. */
  mirrors: (company: string) => boolean;
  /** The change watcher's `nudge(at)`, `at` being when safePush finished reading the voucher back: called before the write; the function it returns is told how the write went. */
  nudge?: (at: number) => (ok: boolean) => void;
  log?: (line: string) => void;
  timeoutMs?: number;
}

let installed: PushMirrorDeps | null = null;
/** Install (or remove, with null) the one-voucher writer. Called once at start-up when PUSH_MIRROR_NOW=on. */
export function setPushMirror(deps: PushMirrorDeps | null): void { installed = deps; }

const inFlight = new Set<Promise<unknown>>();
/** Resolves when every mirror write started so far has finished (landed, failed or timed out). Never rejects. */
export async function pushMirrorIdle(): Promise<void> { while (inFlight.size) await Promise.allSettled([...inFlight]); }
/** `pushMirrorIdle`, but for at most `capMs` (shutdown, a stopped watcher): whatever is still running after that is left to the next scan. */
export async function pushMirrorDrain(capMs = 3_000): Promise<void> {
  let t: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([pushMirrorIdle(), new Promise<void>((r) => { t = setTimeout(r, capMs); t.unref?.(); })]);
  if (t) clearTimeout(t);
}

/** How many mirror writes may be on the wire at once. A big batch of pushes queues behind these; each still nudges the watcher at once. */
export const PUSH_MIRROR_MAX_CONCURRENT = 2;
/** More than this many waiting: the voucher is not written (the scan brings it in) rather than letting a queue grow without end. */
export const PUSH_MIRROR_MAX_WAITING = 50;
let active = 0;
const waiters: (() => void)[] = [];
const acquire = (): Promise<void> => active < PUSH_MIRROR_MAX_CONCURRENT ? (active++, Promise.resolve()) : new Promise<void>((r) => waiters.push(r));
const release = (): void => { const w = waiters.shift(); if (w) w(); else active--; };   // a waiting write takes the slot over

export type PushMirrorOutcome =
  | { state: "off" }
  | { state: "skipped"; why: string }
  | { state: "written" }
  | { state: "failed"; why: string };

/**
 * Pure: the voucher block safePush read back, as the message a scan would have made for it, or why not. No request, no database.
 * `alterid` is made null: the converter's 0 means "not in the reply", and a 0 stored as an AlterID would read as real.
 */
export function pushedMessage(readBackBlock: string): { message: any } | { problem: string } {
  if (!/<VOUCHER\b[\s\S]*<\/VOUCHER>/.test(readBackBlock)) return { problem: "the read-back held no voucher block" };
  let parsed: any;
  try { parsed = parseTallyBody(`<ENVELOPE><BODY><DATA><COLLECTION>${readBackBlock}</COLLECTION></DATA></BODY></ENVELOPE>`); }
  catch (e) { return { problem: `the read-back could not be parsed (${(e as Error).message})` }; }
  const messages = convertVouchers(parsed).tallymessage;
  if (messages.length !== 1) return { problem: `the read-back held ${messages.length} vouchers, not one` };
  const v = messages[0];
  const bad = voucherProblem(v);
  if (bad) return { problem: bad };
  return { message: { ...v, alterid: null } };
}

/**
 * Called by safePush after a Create has been read back and matched. Never throws, never sends anything to Tally. Returns what it did, for the
 * log and for tests.
 */
export function afterReadBack(args: { company: string; voucherType: string; voucherNumber?: string; readBackBlock: string; at: number }): Promise<PushMirrorOutcome> {
  const d = installed;
  if (!d) return Promise.resolve({ state: "off" });
  /* Everything up to the write call runs synchronously, so the watcher has been nudged (and holds its scan) before the caller's next line. */
  const p = run(d, args);
  inFlight.add(p);
  void p.catch(() => undefined).finally(() => inFlight.delete(p));   // run() never rejects; the catch makes sure no rejection can ever go unhandled here
  return p;
}

async function run(d: PushMirrorDeps, args: { company: string; voucherType: string; voucherNumber?: string; readBackBlock: string; at: number }): Promise<PushMirrorOutcome> {
  const log = d.log ?? ((l: string) => console.log(`[push-mirror] ${l}`));
  const label = `${args.voucherType} ${args.voucherNumber ?? ""}`.trim();
  let settle: ((ok: boolean) => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    if (!d.mirrors(args.company)) { log(`${label}: not written, the mirror does not keep "${args.company}"`); return { state: "skipped", why: "company not mirrored" }; }
    const m = pushedMessage(args.readBackBlock);
    if ("problem" in m) { log(`${label}: not written, ${m.problem}; the next scan will bring it in`); return { state: "skipped", why: m.problem }; }
    try { settle = d.nudge?.(args.at) ?? null; } catch (e) { log(`${label}: the watcher could not be told (${(e as Error).message})`); }
    if (waiters.length >= PUSH_MIRROR_MAX_WAITING) throw new Error(`${waiters.length} writes are already waiting`);
    await acquire();                                    // at most PUSH_MIRROR_MAX_CONCURRENT writes at once; the watcher was nudged above, before any wait
    let res: Awaited<ReturnType<PushMirrorDeps["write"]>>;
    try {
      const write = d.write([m.message], args.company);
      const late = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`the write took over ${(d.timeoutMs ?? PUSH_MIRROR_TIMEOUT_MS) / 1000} s`)), d.timeoutMs ?? PUSH_MIRROR_TIMEOUT_MS); (timer as any).unref?.(); });
      write.catch(() => { /* a write that loses the race is judged by the race below */ });
      res = await Promise.race([write, late]);
    } finally { release(); }
    if (res && res.skipped > 0 && res.errors.length === 0) {
      settle?.(false);
      log(`${label}: not written, a scan already holds it`);
      return { state: "skipped", why: "a scan already holds it" };
    }
    if (res && res.errors.length > 0) throw new Error(res.errors.join("; ").slice(0, 300));
    settle?.(true);
    return { state: "written" };
  } catch (e) {
    try { settle?.(false); } catch { /* the watcher only loses a hint */ }
    const why = (e as Error)?.message ?? String(e);
    log(`${label}: the mirror write failed (${why}); the push stands and the next scan will bring it in`);
    return { state: "failed", why };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
