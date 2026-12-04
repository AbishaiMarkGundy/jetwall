// How the browser caches merged-PR history (useHistory). Kept free of React so it
// can be tested with react-query's observer directly.
import { keepPreviousData } from "@tanstack/react-query";
import type { HistoryPayload } from "./types";

export type HistoryRange = number | { from: number; to: number };

/** The query key part for a range: "past N days", or the exact fixed dates. */
export const historyRangeKey = (range: HistoryRange) => (typeof range === "number" ? range : [range.from, range.to]);

/** Wait at least this long before retrying repos that didn't load. */
const MIN_RETRY_MS = 5_000;

/**
 * Re-request only while some repos are missing, once the server expects them to
 * load (cached repos cost nothing on the retry). Otherwise never poll.
 */
// `now` is read only when repos are missing: never during prerender, where Next.js refuses Date.now().
export function historyRetryMs(data: HistoryPayload | undefined, now?: number): number | false {
  if (!data?.missingRepos?.length) return false;
  const at = data.retryAt ? Date.parse(data.retryAt) : NaN;
  return Number.isFinite(at) ? Math.max(MIN_RETRY_MS, at - (now ?? Date.now()) + 1_000) : 60_000;
}

/**
 * Cache behavior. Fixed date ranges (Insights) never refetch on their own: only a
 * new range, Refresh, or a reload asks again. "Past N days" (Board, Teams) stays
 * a minute fresh. Either way the previous data stays on screen while a new range
 * loads, so panels never drop back to skeletons.
 */
export function historyCacheOptions(range: HistoryRange) {
  const fixed = typeof range === "object";
  return {
    placeholderData: keepPreviousData,
    staleTime: fixed ? Infinity : 60_000,
    refetchOnWindowFocus: !fixed,
    refetchInterval: (q: { state: { data: HistoryPayload | undefined } }) => historyRetryMs(q.state.data),
  };
}

/** Skeletons only before the first data arrives; afterwards a refresh just dims what's there. */
export const historyPanels = (q: { data?: unknown; isLoading: boolean; isFetching: boolean }) => ({
  skeleton: q.isLoading && !q.data,
  dimmed: !!q.data && q.isFetching,
});
