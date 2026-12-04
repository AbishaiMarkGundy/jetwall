// GitHub GraphQL rate-limit state, shared by the server (which reads it from
// every query) and the client (which backs off polling when it runs low).

export interface RateLimit {
  remaining: number;
  limit: number;
  /** ISO time the hourly budget resets. */
  resetAt: string;
}

/** Below this share of the hourly budget, automatic refreshes stop until reset. */
export const LOW_RATE_LIMIT_FRACTION = 0.1;

// `now` is read only when there is a reading: during prerender there never is,
// and Next.js refuses Date.now() there.
export function isRateLimitLow(rl: RateLimit | null | undefined, now?: number): boolean {
  if (!rl || !(rl.limit > 0) || rl.remaining >= rl.limit * LOW_RATE_LIMIT_FRACTION) return false;
  const reset = Date.parse(rl.resetAt);
  return Number.isFinite(reset) && reset > (now ?? Date.now());
}

/** The polling interval to use: `false` (manual refresh only) while the budget is low. */
export function pollInterval(baseMs: number, rl: RateLimit | null | undefined, now?: number): number | false {
  return isRateLimitLow(rl, now) ? false : baseMs;
}

/** GitHub's reported `resetAt` drifts by a second or so between responses in the same window. */
const SAME_WINDOW_MS = 60_000;

/** Combines two readings: a later reset window wins; within one window, the lower remaining. */
export function mergeRateLimit(a: RateLimit | null | undefined, b: RateLimit | null | undefined): RateLimit | null {
  if (!a) return b ?? null;
  if (!b) return a;
  const ra = Date.parse(a.resetAt), rb = Date.parse(b.resetAt);
  if (Math.abs(ra - rb) > SAME_WINDOW_MS) return ra > rb ? a : b;
  return a.remaining <= b.remaining ? a : b;
}

/** Reads `rateLimit { remaining limit resetAt }` from a GraphQL response, if present. */
export function readRateLimit(data: unknown): RateLimit | null {
  const rl = (data as { rateLimit?: Partial<RateLimit> } | null)?.rateLimit;
  return rl && typeof rl.remaining === "number" && typeof rl.limit === "number" && typeof rl.resetAt === "string"
    ? { remaining: rl.remaining, limit: rl.limit, resetAt: rl.resetAt }
    : null;
}
