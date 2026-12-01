/**
 * JOB: say, once a minute at most, that the office PC is alive and whether Tally is answering it (P2.8, 1-Dec-2026: "live sync depends on the
 * office PC, the agent and Tally being up; nobody would notice if they stopped"). The web app turns this into "Office PC not answering since
 * 4:12 pm" or "Tally not answering since 4:12 pm" after ten quiet minutes in office hours.
 *
 * ── It rides on the write the agent already makes ─────────────────────────
 * The queue loop renews its database lease every round (`erp_agent_take_lease`, which stamps `erp_agent_leases.heartbeat_at` with the
 * database's own clock and keeps a free-form `details` column nobody reads). That is the agent's existing status path, so the beat is a
 * `beat` key inside `details`: no new table, no new function, no migration, and NO extra database call. The lease still renews every round;
 * the details travel at most once a minute (`BeatThrottle`) and a round in between sends none, which leaves the last one in place
 * (`coalesce(excluded.details, x.details)` in the function).
 *
 * ── It asks Tally for nothing ─────────────────────────────────────────────
 * Tally's port is single-threaded, so the beat adds no request. "Is Tally answering" is what Tally's own replies already say: the one place
 * every request passes (`tallyPostNow` in tally.ts) reports to `tallyReach` when a reply arrives (answered) or when nothing came back (a
 * refused connection, a timeout). "Last counter" is the voucher counter the change watcher already read (P2.1); with the watcher off it is null.
 *
 * ── What counts as "not answering" ────────────────────────────────────────
 * Refused connection (Tally closed), a socket timeout and the hard deadline (Tally hung or showing a message), and other socket errors. A reply
 * that says no (a LINEERROR, a refused company) IS an answer. A reset connection (ECONNRESET) is neither: Tally closed that one request, which
 * says little about Tally. An aborted request is the caller's choice and is not counted. With no request yet since the agent started, the
 * answer is null ("not known"), never false (G7: "never asked" is not "no").
 *
 * Pure apart from the module-level `tallyReach` and counter source, which tests replace.
 */

/** The longest the beat's details may wait between two writes. */
export const BEAT_EVERY_MS = 60_000;

/** What the agent has seen of Tally's replies. `up` null: no request has been made since the agent started. */
export interface TallyReachSnapshot {
  up: boolean | null;
  /** When the current run of unanswered requests began (ISO), or null while Tally answers. */
  downSince: string | null;
  /** The last time any reply came back (ISO), or null. */
  lastAnswerAt: string | null;
}

export class TallyReach {
  private up: boolean | null = null;
  private downSince: number | null = null;
  private lastAnswerAt: number | null = null;

  /** A reply came back, whatever it said. */
  answered(at: number): void {
    this.up = true;
    this.downSince = null;
    this.lastAnswerAt = at;
  }

  /** Nothing came back. The first one after an answer starts the run; later ones do not move its start. */
  noAnswer(at: number): void {
    if (this.up !== false) this.downSince = at;
    this.up = false;
  }

  snapshot(): TallyReachSnapshot {
    const iso = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());
    return { up: this.up, downSince: iso(this.downSince), lastAnswerAt: iso(this.lastAnswerAt) };
  }

  /** For tests. */
  reset(): void { this.up = null; this.downSince = null; this.lastAnswerAt = null; }
}

/** The one tracker the transport reports to. */
export const tallyReach = new TallyReach();

/** Which socket errors say "Tally did not answer" (see the header). ECONNRESET is deliberately absent. */
export function isNoAnswerCode(code: string | undefined): boolean {
  return code === "ECONNREFUSED" || code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EPIPE";
}

let counterSource: () => number | null = () => null;
/** index.ts hands over the change watcher's last voucher counter; without a watcher it stays null. */
export function setBeatCounterSource(fn: (() => number | null) | null): void { counterSource = fn ?? (() => null); }

/** What goes into `erp_agent_leases.details.beat`. The web reads exactly these keys (web: engine/alerts/officeWatch.ts parseBeat). */
export interface AgentBeat {
  /** When this beat was made (ISO, this machine's clock; the web uses the database's heartbeat_at for liveness and this only to see the beat is fresh). */
  at: string;
  version: string | null;
  tally: TallyReachSnapshot;
  /** The voucher change counter the watcher last read, or null. */
  counter: number | null;
}

export function beatOf(o: { now: number; version: string | null; reach: TallyReachSnapshot; counter: number | null }): AgentBeat {
  return { at: new Date(o.now).toISOString(), version: o.version, tally: o.reach, counter: o.counter };
}

/** Lets one beat through per `everyMs`. The first call always passes (a new boot must say who it is at once). */
export class BeatThrottle {
  private last = -Infinity;
  constructor(private everyMs: number = BEAT_EVERY_MS) {}
  take(now: number): boolean {
    if (now - this.last < this.everyMs && now >= this.last) return false;
    this.last = now;
    return true;
  }
}

/**
 * The `details` the lease write carries this round: the base details plus a fresh beat when the throttle lets one through, otherwise null (the
 * lease still renews; the database keeps the last details). Never throws: a beat that cannot be made is a round without one.
 */
export function makeBeatDetails(o: {
  throttle?: BeatThrottle; version?: () => string | null; reach?: () => TallyReachSnapshot; counter?: () => number | null;
} = {}): (base: Record<string, unknown>, now: number) => Record<string, unknown> | null {
  const throttle = o.throttle ?? new BeatThrottle();
  const version = o.version ?? (() => (process.env.MKCP_APP_VERSION ?? "").trim() || null);
  const reach = o.reach ?? (() => tallyReach.snapshot());
  const counter = o.counter ?? (() => counterSource());
  return (base, now) => {
    if (!throttle.take(now)) return null;
    try {
      return { ...base, beat: beatOf({ now, version: version(), reach: reach(), counter: counter() }) };
    } catch {
      return base;
    }
  };
}
