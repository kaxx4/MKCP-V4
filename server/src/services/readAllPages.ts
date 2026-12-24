/**
 * JOB: read every row of a query the database would cut short.
 *
 * The project answers at most 1,000 rows per request, whatever `.limit()` or `.range()` asks for, and says nothing about the rest (audit,
 * 22-Dec-2026, item 2). Any read of a table that can pass 1,000 rows goes through here.
 *
 * `page(from, to)` must build a FRESH query each call, ordered by columns that are unique together (otherwise paging can skip or repeat rows)
 * and ending in `.range(from, to)`. Stops on a short page. Throws if ANY page fails: a part of an answer is never returned, so a caller can
 * not act on one.
 */
export const PAGE_ROWS = 1000;

export async function readAllPages<T = any>(
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE_ROWS) {
    const { data, error } = await page(from, from + PAGE_ROWS - 1);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as T[];
    for (const r of rows) out.push(r);
    if (rows.length < PAGE_ROWS) return out;
  }
}
