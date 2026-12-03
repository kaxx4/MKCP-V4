/**
 * The gate every write to Tally passes through.
 *
 * Tally's XML port is single-threaded and fragile in a specific way: a malformed
 * or unexpected request raises a MODAL DIALOG in the desktop application, and
 * while that dialog is up the port accepts connections but never answers. From
 * the outside this looks like a hang, and every subsequent request piles up
 * behind it. Recovering means a human restarting Tally.
 *
 * So this does three things:
 *
 *  1. **Serialises.** One write at a time, no exceptions. Two concurrent
 *     requests on a single-threaded port is how a hang starts.
 *  2. **Breaks the circuit.** After a transport failure it stops accepting work
 *     rather than hammering a port that is probably behind a dialog. Queued
 *     callers are told immediately instead of timing out one by one.
 *  3. **Recovers deliberately.** The circuit only closes again when a cheap
 *     health probe actually succeeds — never on a timer, never optimistically.
 */
import { tallyPost, HEALTH_XML } from "../tally.js";
import { isTallyBusy, pushHoldOn, tallyCtx, runInHold, runInGate, acquirePushHold, runNeutral, releasePushHold, backgroundInFlight, backgroundStartCount } from "./tallyBusy.js";
import { primaryModeOn, PinRefused } from "./primaryMode.js";

export type GateState = "closed" | "open" | "probing";

let chain: Promise<unknown> = Promise.resolve();
let state: GateState = "closed";
let lastFailure: { at: number; reason: string } | null = null;
let consecutiveFailures = 0;

/** Tally needs a moment to settle between writes; without it rapid-fire
 *  imports have been seen to interleave badly on a single-threaded port. */
const SETTLE_MS = 120;
/** After this many transport failures in a row, stop trying entirely. */
const BREAK_AFTER = 2;
/**
 * How long to wait between recovery probes while the circuit is open.
 *
 * The probe is what closes the circuit, and something has to run it. Doing so
 * on every rejected call would hammer a port that is probably behind a dialog —
 * the exact thing breaking the circuit was meant to stop — so a write arriving
 * at an open gate triggers at most one probe per cooldown, and every other
 * caller in that window is refused immediately as before.
 */
const RECOVERY_PROBE_COOLDOWN_MS = 15_000;

let lastProbeAt = 0;
/** Shared so concurrent callers arriving at an open gate run ONE probe, not N. */
let inFlightProbe: Promise<boolean> | null = null;

export class TallyUnavailableError extends Error {
  constructor(reason: string) {
    super(`Tally is not accepting writes: ${reason}. It is most likely showing a dialog — check the Tally window; it may need restarting.`);
    this.name = "TallyUnavailableError";
  }
}

/**
 * A request failed while a PULL held the port. Not evidence that Tally is behind
 * a dialog: pulls and pushes use two different locks (syncGuard/tallyBusy vs this
 * gate), so a sync that starts mid-batch can hold Tally's one-at-a-time port for
 * minutes, the push times out, and two such timeouts used to open the breaker
 * with "check for a dialog" although Tally was healthy (TALLY-6, 19-Oct-2026).
 * The caller should wait and try again WITHOUT spending a retry.
 */
export class TallyBusyError extends Error {
  constructor(reason: string) {
    super(`Tally was busy with a sync when this request ran (${reason}). Nothing was lost; it will be tried again when the sync ends.`);
    this.name = "TallyBusyError";
  }
}

export function gateState(): { state: GateState; consecutiveFailures: number; lastFailure: typeof lastFailure } {
  return { state, consecutiveFailures, lastFailure };
}

/** Force the gate shut again — for an operator who has just fixed Tally. */
export function resetGate(): void {
  state = "closed";
  consecutiveFailures = 0;
  lastFailure = null;
}

/** Is Tally answering at all? Cheap, and never queued behind the gate. */
export async function probe(tallyUrl: string, timeoutMs = 10_000): Promise<boolean> {
  try {
    await tallyPost(tallyUrl, HEALTH_XML, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run one piece of Tally work, serialised behind every other.
 *
 * `fn` should perform exactly one request. Anything that throws is treated as a
 * possible transport failure and counts toward opening the circuit; a rejection
 * Tally *answered* (a rejected voucher) should be returned normally by `fn`, not
 * thrown, so it does not look like the port died.
 *
 * Inside a held stretch (`withTallyHold`, taken by `safePush` around a whole push) the gate is already ours: a `withTally` call made by that
 * same push runs at once, with the same failure counting, instead of queueing behind itself.
 */
export async function withTally<T>(tallyUrl: string, label: string, fn: () => Promise<T>): Promise<T> {
  if (!pushHoldOn()) return withTallyLegacy(tallyUrl, label, fn);
  const ctx = tallyCtx();
  /* NESTING THIS DEADLOCKS, so say so instead of hanging.
     Calls are serialised through `chain`: the outer call holds it until `fn` resolves, so a `withTally` INSIDE `fn` queues behind a link that
     can never advance, and the request simply stops. That is exactly what two new routes did by wrapping `safePush`, which already goes
     through this gate itself. The mark travels with the async flow (AsyncLocalStorage), so it tells a nested call from a merely concurrent one
     from another flow (the old process-wide flag also threw on a concurrent caller). */
  if (ctx?.gate) {
    throw new Error(
      `withTally("${label}") was called inside withTally("${ctx.gate}"). ` +
      `Nesting deadlocks — the inner call queues behind the outer, which cannot finish. ` +
      `safePush and pushBankPlan already go through the gate; call them directly.`,
    );
  }
  if (ctx?.hold) {
    // The held stretch already owns the chain. An open circuit gets the same one recovery chance, then the same refusal, as a queued call.
    if (state === "open") {
      await maybeRecover(tallyUrl);
      if (state === "open") throw new TallyUnavailableError(lastFailure?.reason ?? "a previous request failed");
    }
    return runCounted(label, fn);
  }

  if (state === "open") {
    // Give recovery a chance before refusing. Until this existed the circuit
    // was a one-way door: `withTally` was the only thing that ever OPENED it,
    // and the only route to `tryRecover` was `assertWritable`, whose one
    // non-script caller (bulkEntry) is unreachable. So two consecutive
    // transport failures made every later safePush throw until the process was
    // restarted — including the failures that happen routinely when an
    // operator has Tally showing a dialog and then clears it.
    await maybeRecover(tallyUrl);
    if (state === "open") {
      throw new TallyUnavailableError(lastFailure?.reason ?? "a previous request failed");
    }
  }

  const run = chain.then(() => {
    // Re-check inside the queue: the request ahead of us may have broken it.
    if (state === "open") throw new TallyUnavailableError(lastFailure?.reason ?? "a previous request failed");
    return runCounted(label, fn);
  });

  // Keep the chain alive regardless of this call's outcome, so one failure does
  // not wedge every later caller behind a rejected promise.
  chain = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * `withTally` exactly as it ran on 1.5.33, used while PUSH_HOLD is off (the default): the process-wide `inside` flag for nesting, and a failure is
 * "busy" whenever the busy flag is up. Kept as a copy so the switch off really is the old behaviour.
 */
let inside: string | null = null;

async function withTallyLegacy<T>(tallyUrl: string, label: string, fn: () => Promise<T>): Promise<T> {
  if (state === "open") {
    await maybeRecover(tallyUrl);
    if (state === "open") {
      throw new TallyUnavailableError(lastFailure?.reason ?? "a previous request failed");
    }
  }
  /* Nesting deadlocks, so say so instead of hanging (see the note on `withTally`). */
  if (inside) {
    throw new Error(
      `withTally("${label}") was called inside withTally("${inside}"). ` +
      `Nesting deadlocks — the inner call queues behind the outer, which cannot finish. ` +
      `safePush and pushBankPlan already go through the gate; call them directly.`,
    );
  }
  const run = chain.then(async () => {
    // Re-check inside the queue: the request ahead of us may have broken it.
    if (state === "open") throw new TallyUnavailableError(lastFailure?.reason ?? "a previous request failed");
    inside = label;
    try {
      const out = await fn();
      consecutiveFailures = 0;
      return out;
    } catch (e) {
      /* D-M.256 item 4: a company-pin refusal means NOTHING was sent. It is no evidence about the port and never counts towards the breaker. */
      if (e instanceof PinRefused) throw e;
      // TALLY-6: a failure while a pull is running is "busy", not breaker evidence.
      // D-M.256 item 5: in the primary mode a pull can never overlap a write (tallyLane.ts), so a failure is real evidence and is never excused as "busy".
      if (isTallyBusy() && !primaryModeOn() && !(e instanceof TallyUnavailableError)) {
        throw e instanceof TallyBusyError ? e : new TallyBusyError((e as Error).message);
      }
      consecutiveFailures++;
      lastFailure = { at: Date.now(), reason: (e as Error).message };
      if (consecutiveFailures >= BREAK_AFTER) {
        state = "open";
        console.error(`[tallyGate] circuit OPEN after ${consecutiveFailures} failures — refusing further writes until a probe succeeds. Last: ${label}: ${(e as Error).message}`);
      }
      throw e;
    } finally {
      inside = null;
      if (SETTLE_MS > 0) await new Promise(r => setTimeout(r, SETTLE_MS));
    }
  });
  chain = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Hold Tally for a WHOLE stretch of work: a push with its masters read, its import, its read-back and any number list (dummy run, 1-Dec-2026:
 * background reads went out between the push's own requests). Queues on the same chain as `withTally`, so it waits its turn behind other work
 * and everything else waits behind it. It then waits for the background requests already on the wire to finish (tallyBusy.ts), and while it
 * holds, background requests wait. The `withTally` calls the stretch makes itself run straight through. Called again from inside a stretch
 * (a renumbered retry, a bank plan's pushes), it simply runs `fn`: the gate is already held.
 */
export async function withTallyHold<T>(tallyUrl: string, label: string, fn: () => Promise<T>): Promise<T> {
  /* PUSH_HOLD is off (the default): no hold, no queueing beyond what each `withTally` step already does, exactly as 1.5.33. */
  if (!pushHoldOn()) return fn();
  const ctx = tallyCtx();
  if (ctx?.hold) return fn();
  if (ctx?.gate) {
    throw new Error(`withTallyHold("${label}") was called inside withTally("${ctx.gate}"). Nesting deadlocks: the hold queues behind the call that is running it.`);
  }
  // No circuit check here: the steps inside (`withTally`) refuse when the circuit is open, so a push the guard would refuse anyway still says so.
  const run = chain.then(async () => {
    await acquirePushHold(label);
    const held = runInHold(async () => fn());
    try {
      return await held.out;
    } finally {
      held.done();                 // work the stretch spawned and left running no longer counts as inside it
      releasePushHold();
      if (SETTLE_MS > 0) await new Promise(r => setTimeout(r, SETTLE_MS));
    }
  });
  chain = run.then(() => undefined, () => undefined);
  return run;
}

/** One counted piece of work: failure bookkeeping, the circuit breaker, and the settle pause. Shared by the queued path and the held stretch. */
async function runCounted<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const bg0 = backgroundStartCount();
  const step = runInGate(label, async () => fn());
  try {
    const out = await step.out;
    consecutiveFailures = 0;
    return out;
  } catch (e) {
    /* D-M.256 item 4: a company-pin refusal means NOTHING was sent. It is no evidence about the port and never counts towards the breaker. */
    if (e instanceof PinRefused) throw e;
    // TALLY-6: a failure while a pull is running is "busy", not breaker evidence.
    // The pull marks tallyBusy for exactly as long as it holds the port, so this
    // is checked at the moment of failure, not at the start of the push.
    // D-M.256 item 5: in the primary mode a pull can never overlap a write (tallyLane.ts), so a failure is real evidence and is never excused as "busy".
    /* A pull that merely QUEUED behind a push also sets the busy flag (syncGuard raises it on entry) and would excuse a real crash. So it is "busy"
       only when a background request was actually on the wire during this step: one in flight when it failed, or one that started meanwhile.
       Inside a held push none can be (the hold keeps them off the wire), so a failure there always counts. */
    const bgDuring = backgroundInFlight() > 0 || backgroundStartCount() !== bg0;
    if (isTallyBusy() && bgDuring && !primaryModeOn() && !(e instanceof TallyUnavailableError)) {
      throw e instanceof TallyBusyError ? e : new TallyBusyError((e as Error).message);
    }
    consecutiveFailures++;
    lastFailure = { at: Date.now(), reason: (e as Error).message };
    if (consecutiveFailures >= BREAK_AFTER) {
      state = "open";
      console.error(`[tallyGate] circuit OPEN after ${consecutiveFailures} failures — refusing further writes until a probe succeeds. Last: ${label}: ${(e as Error).message}`);
    }
    throw e;
  } finally {
    step.done();
    if (SETTLE_MS > 0) await new Promise(r => setTimeout(r, SETTLE_MS));
  }
}

/**
 * Try to close the circuit again, but only on real evidence.
 *
 * Returns true when Tally answered. Deliberately not on a timer: if a dialog is
 * up, time alone changes nothing and retrying just queues more requests behind it.
 */
export async function tryRecover(tallyUrl: string): Promise<boolean> {
  if (state === "closed") return true;
  if (inFlightProbe) return inFlightProbe;

  lastProbeAt = Date.now();
  state = "probing";
  /* NO AMBIENT CONTEXT. The probe is shared: whoever asks first starts it and everyone else awaits it. Started from a background route it would have
     inherited that route's "background" mark and waited for the push hold to end, while the push's own next step (inside the hold) awaited this same
     probe: each waiting for the other for ever (re-review, 1-Dec-2026). A probe is one small health request on behalf of the gate itself, so it runs
     neutral: it never waits for a hold, and a push's own probe passes exactly as before. */
  inFlightProbe = runNeutral(async () => {
    try {
      const alive = await probe(tallyUrl);
      if (alive) {
        console.log("[tallyGate] probe succeeded — circuit closed, writes resume.");
        resetGate();
        return true;
      }
      state = "open";
      return false;
    } finally {
      inFlightProbe = null;
    }
  });
  return inFlightProbe;
}

/**
 * Rate-limited recovery, for callers that hit an open gate on the way to doing
 * real work. Probing on EVERY refused write would queue requests behind the
 * dialog we are trying to stay off; probing on a timer would run forever in a
 * process nobody is using. Once per cooldown, driven by real demand, is both.
 */
async function maybeRecover(tallyUrl: string): Promise<void> {
  if (state !== "open") return;
  if (inFlightProbe) { await inFlightProbe; return; }
  if (Date.now() - lastProbeAt < RECOVERY_PROBE_COOLDOWN_MS) return;
  await tryRecover(tallyUrl);
}

/**
 * Guard a batch: refuse to start at all unless Tally is answering.
 *
 * Cheaper to find out before writing 60 vouchers than on the 31st.
 */
export async function assertWritable(tallyUrl: string): Promise<void> {
  if (state === "open" && !(await tryRecover(tallyUrl))) {
    throw new TallyUnavailableError(lastFailure?.reason ?? "circuit is open");
  }
  if (!(await probe(tallyUrl))) {
    state = "open";
    lastFailure = { at: Date.now(), reason: "health probe failed" };
    throw new TallyUnavailableError("it did not answer a health check");
  }
}
