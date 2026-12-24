/**
 * JOB: "which vouchers changed since the last one this computer holds?", asked of Tally the cheap way first (25-Dec-2026).
 *
 * The filtered read makes Tally look through every voucher of the year (7.5 to 8 s on 4,592 of them) and Tally does one thing at a time, so nobody
 * else is served meanwhile. The office app asked it after EVERY day-book pull, and nearly always the answer was "none". Tally's own voucher counter
 * (AltVchId, tallyCounters.ts, 7 to 11 ms) moves on every create, edit and deletion and is never below the highest AlterID in the books. At or
 * below the highest one the caller holds, nothing can have changed, so the long read is not sent.
 *
 * A counter that could not be read, or reads 0, proves nothing: the long read is sent, as before.
 */
export async function changedSinceCheaply<T extends { tallymessage: unknown[] }>(
  since: number,
  readCounter: () => Promise<number | null>,
  readChanged: () => Promise<T>,
): Promise<{ converted: T | { tallymessage: never[] }; asked: boolean }> {
  if (since > 0) {
    const counter = await readCounter().catch(() => null);
    if (counter !== null && counter > 0 && counter <= since) return { converted: { tallymessage: [] }, asked: false };
  }
  return { converted: await readChanged(), asked: true };
}
