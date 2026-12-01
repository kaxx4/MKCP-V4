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
// This file holds only the state. The lock is the gate's own chain: the hold occupies it, so every `withTally` caller queues behind a push
// exactly as before. There is no second lock.
import { AsyncLocalStorage } from "node:async_hooks";

interface TallyCtx {
  /** Work that must give way to a push. */
  background?: boolean;
  /** This async flow IS the push stretch: its own requests pass. */
  hold?: boolean;
  /** Re-entrancy guard for `withTally` (replaces the old process-wide `inside` flag, which also tripped on merely concurrent callers). */
  gate?: string | null;
}
const als = new AsyncLocalStorage<TallyCtx>();
let holds = 0;
let heldLabel: string | null = null;
let bgActive = 0;
let releaseWaiters: Array<() => void> = [];
let drainWaiters: Array<() => void> = [];

/** The context of the running async flow, or undefined. */
export function tallyCtx(): TallyCtx | undefined { return als.getStore(); }
/** Run `fn` with a patch on the context (a copy, so the caller's own context is not touched). */
export function runWithTallyCtx<T>(patch: Partial<TallyCtx>, fn: () => T): T {
  return als.run({ ...(als.getStore() ?? {}), ...patch }, fn);
}

/** True while a push stretch holds Tally. A background reader that would rather skip a round than wait asks this. */
export function isPushHeld(): boolean { return holds > 0; }
/** What holds Tally now (for a log line), or null. */
export function pushHeldLabel(): string | null { return holds > 0 ? heldLabel : null; }
/** How many background requests are on the wire right now (for the tests and the status). */
export function backgroundInFlight(): number { return bgActive; }

/** Mark `fn` and everything it awaits as background work: each Tally request waits while a push is held. A push stretch started inside keeps its own pass. */
export function runAsBackground<T>(fn: () => T): T {
  return als.getStore()?.hold ? fn() : runWithTallyCtx({ background: true }, fn);
}

/** Used by `tallyPost`: a background request waits for a held push to finish, and counts as on the wire until it settles. Anything else passes straight through. */
export function gateBackgroundRequest<T>(fn: () => Promise<T>): Promise<T> {
  const c = als.getStore();
  if (!c?.background || c.hold) return fn();
  const start = (): Promise<T> => {
    bgActive++;
    const done = (): void => { bgActive--; if (bgActive === 0) { const w = drainWaiters; drainWaiters = []; for (const f of w) f(); } };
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
  while (bgActive > 0) await new Promise<void>((r) => drainWaiters.push(r));
}
/** Give the hold back and let every waiting background request go. */
export function releasePushHold(): void {
  if (holds > 0) holds--;
  if (holds === 0) { heldLabel = null; const w = releaseWaiters; releaseWaiters = []; for (const f of w) f(); }
}
