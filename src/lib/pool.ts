/**
 * Runs `fn` over `items` with at most `limit` calls in flight, and returns every
 * outcome (fulfilled or rejected) in input order. Used for per-repo GitHub calls,
 * which must stay under GitHub's secondary rate limits.
 */
export async function pool<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: "fulfilled", value: await fn(items[i], i) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

/** GitHub calls in flight at once, per request: well under GitHub's secondary limits. */
export const GITHUB_CONCURRENCY = 8;
