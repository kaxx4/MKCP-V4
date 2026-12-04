// Shared "Tally is busy with a real pull" signal.
//
// Tally's XML port (9000) is single-threaded. While a heavy pull-sync is in
// flight, lightweight health-check pings ("List of Companies") queue behind the
// sync and time out — spamming errors and flapping the connected indicator.
// Since an in-flight sync is itself proof Tally is reachable, the health endpoint
// and the push agent consult this flag and report healthy WITHOUT pinging while
// a sync is running.
//
// As of the syncGuard lockKey fix (company-only, not company+path), this counter
// and syncGuard's activeSyncs mutex are scoped identically per company: any
// syncGuard-protected route bumps `active` on entry and drops it on
// finish/close, so isTallyBusy() is true for exactly as long as the mutex holds
// the lock for that company — no path-level skew between the two anymore.

let active = 0;

export function beginTallyWork(): void { active++; }
export function endTallyWork(): void { if (active > 0) active--; }
export function isTallyBusy(): boolean { return active > 0; }

// ── One request at a time while a push runs (dummy-TallyPrime run, 1-Dec-2026) ─────────────────────────────────────────
//
// WHAT WENT WRONG. A push is several requests: the masters read, the import, the read-back (and, on a taken number, a list of numbers). The
// gate (tallyGate.ts `withTally`) held Tally for each one of them separately, and every background reader (the change watcher's counter read,
// the old mirror's master poll, a scan) stood down only for a "sync" flag a push never set. So a poll went out beside the push's own ledger
// read, and a counter read went in between the import and its read-back (once it timed out behind a 23 s read-back).
//
// THE RULE. A push is ONE held stretch (`withTallyHold` in tallyGate.ts, taken by `safePush` around its whole body, so its masters read, its
// import, its read-back and any number list are all inside it). While the hold is on, a background reader's request WAITS (it does not fail
// and its own timeout has not started); and the hold itself starts only after every background request already on the wire has finished. So
// Tally never gets a background request beside a push request.
//
// WHO IS "BACKGROUND". Whatever runs inside `runAsBackground(fn)`: the change watcher's read, a tick of the old mirror, a pass of the ERP
// mirror loop, the pull-sync routes (nightly, scheduled, price and GST, a person's Sync now), the status check, the push-to-mirror rescan.
// The mark travels with the work (AsyncLocalStorage), so every `tallyPost` under it is held back without any change at the call sites.
//
// SWITCH: PUSH_HOLD. ON by default since 1.5.35 (owner, 4-Dec-2026); only PUSH_HOLD=off turns it off. With the switch off `withTallyHold` just runs its
// function, `runAsBackground` and `gateBackgroundRequest` pass straight through, `isPushHeld()` is false, and `withTally` is the exact code that
// ran on 1.5.33 (tallyGate.ts `withTallyLegacy`). Read at each call, so a test can flip it; the agent reads it from its environment at start.
//
// This file holds only the state. The lock is the gate's own chain: the hold occupies it, so every `withTally` caller queues behind a push
// exactly as before. There is no second lock.
import { AsyncLocalStorage } from "node:async_hooks";

/** The push hold is on unless PUSH_HOLD=off (default on since 1.5.35). PUSH_HOLD=off leaves the push path exactly as it was on 1.5.33. */
export function pushHoldOn(env: Record<string, string | undefined> = process.env): boolean {
  /* Owner, 4-Dec-2026 (1.5.35): on by default, so the office PC needs no settings edit; only an explicit `off` turns it off. */
  return (env.PUSH_HOLD ?? "").trim().toLowerCase() !== "off";
}

/* The context of one async flow. `hold` and `gate` carry a token that goes dead when the stretch or the step ends, so work that was started
   inside one and outlives it (a setTimeout, an unawaited promise: P2.7's push-to-mirror write is one) does not keep a pass it no longer has. */
interface Tok { live: boolean }
interface RawCtx { background?: boolean; hold?: boolean; holdTok?: Tok; gate?: string | null; gateTok?: Tok }
/** What callers see: only what is still true. */
export interface TallyCtx {
  /** Work that must give way to a push. */
  background?: boolean;
  /** This async flow IS the live push stretch: its own requests pass. */
  hold?: boolean;
  /** Re-entrancy guard for `withTally` (replaces the old process-wide `inside` flag, which also tripped on merely concurrent callers). */
  gate?: string | null;
}
const als = new AsyncLocalStorage<RawCtx>();
let holds = 0;
let heldLabel: string | null = null;
let bgActive = 0;
/** Requests started by background work, ever (a counter: the gate compares it before and after a step to know whether a background request was on the wire during it). */
let bgStarted = 0;
const bgOnWire = new Map<number, string>();
let bgSeq = 0;
let releaseWaiters: Array<() => void> = [];
let drainWaiters: Array<() => void> = [];
/** A push that has waited this long for background requests on the wire says so (with their kind). Settable for the tests. */
let holdWaitLogMs = 10_000;
export function setHoldWaitLogMs(ms: number): void { holdWaitLogMs = ms; }

/** The context of the running async flow as it is NOW (a dead hold or step is gone), or undefined. */
export function tallyCtx(): TallyCtx | undefined {
  const c = als.getStore();
  if (!c) return undefined;
  const hold = !!c.hold && c.holdTok?.live === true;
  const gate = c.gate && c.gateTok?.live ? c.gate : null;
  if (!c.background && !hold && !gate) return undefined;
  return { background: !!c.background && !hold, hold, gate };
}
/** Run `fn` as the live push stretch. The pass goes dead the moment `done()` is called (the stretch ended). */
export function runInHold<T>(fn: () => T): { out: T; done: () => void } {
  const holdTok: Tok = { live: true };
  const prev = als.getStore() ?? {};
  const out = als.run({ ...prev, hold: true, holdTok, gate: null, gateTok: undefined }, fn);
  return { out, done: () => { holdTok.live = false; } };
}
/** Run `fn` as one live gate step labelled `label` (see `withTally`). */
export function runInGate<T>(label: string, fn: () => T): { out: T; done: () => void } {
  const gateTok: Tok = { live: true };
  const out = als.run({ ...(als.getStore() ?? {}), gate: label, gateTok }, fn);
  return { out, done: () => { gateTok.live = false; } };
}

/** Run `fn` with NO ambient context at all: not background, not held, not a gate step. For shared work started on behalf of whoever asks first (the gate's recovery probe), which must not take on the starter's context. */
export function runNeutral<T>(fn: () => T): T { return pushHoldOn() ? als.exit(fn) : fn(); }

/** True while a push stretch holds Tally. A background reader that would rather skip a round than wait asks this. */
export function isPushHeld(): boolean { return pushHoldOn() && holds > 0; }
/** What holds Tally now (for a log line), or null. */
export function pushHeldLabel(): string | null { return holds > 0 ? heldLabel : null; }
/** How many background requests are on the wire right now (for the tests and the status). */
export function backgroundInFlight(): number { return bgActive; }
/** How many background requests have ever been started: compare before and after a piece of work to learn whether one went out meanwhile. */
export function backgroundStartCount(): number { return bgStarted; }

/** Mark `fn` and everything it awaits as background work: each Tally request waits while a push is held. A push stretch started inside keeps its own pass. */
export function runAsBackground<T>(fn: () => T): T {
  if (!pushHoldOn()) return fn();
  const c = tallyCtx();
  if (c?.hold) return fn();
  const prev = als.getStore() ?? {};
  return als.run({ ...prev, background: true }, fn);
}

/** Used by `tallyPost`: a background request waits for a held push to finish, and counts as on the wire until it settles. Anything else passes straight through. `label` is the request's id, for the log. */
export function gateBackgroundRequest<T>(fn: () => Promise<T>, label = "request"): Promise<T> {
  if (!pushHoldOn()) return fn();
  const c = tallyCtx();
  if (!c?.background || c.hold) return fn();
  const start = (): Promise<T> => {
    bgActive++; bgStarted++;
    const n = ++bgSeq;
    bgOnWire.set(n, label);
    const done = (): void => { bgActive--; bgOnWire.delete(n); if (bgActive === 0) { const w = drainWaiters; drainWaiters = []; for (const f of w) f(); } };
    let p: Promise<T>;
    try { p = fn(); } catch (e) { done(); throw e; }
    return p.then((v) => { done(); return v; }, (e) => { done(); throw e; });
  };
  if (holds === 0) return start();
  return (async () => {
    while (holds > 0) await new Promise<void>((r) => releaseWaiters.push(r));
    return start();
  })();
}

/** Take the hold: from now no new background request starts; resolves when the ones already on the wire have finished. Only `withTallyHold` calls it, once it owns the gate's chain. */
export async function acquirePushHold(label: string): Promise<void> {
  holds++; heldLabel = label;
  if (bgActive === 0) return;
  const t0 = Date.now();
  const warn = setTimeout(() => {
    if (bgActive > 0) console.warn(`[tallyHold] "${label}" has waited ${Math.round((Date.now() - t0) / 1000)} s for ${bgActive} background request(s) already on the wire to finish: ${[...bgOnWire.values()].join(", ")}`);
  }, holdWaitLogMs);
  warn.unref?.();
  try {
    while (bgActive > 0) await new Promise<void>((r) => drainWaiters.push(r));
  } finally { clearTimeout(warn); }
}
/** Give the hold back and let every waiting background request go. */
export function releasePushHold(): void {
  if (holds > 0) holds--;
  if (holds === 0) { heldLabel = null; const w = releaseWaiters; releaseWaiters = []; for (const f of w) f(); }
}
