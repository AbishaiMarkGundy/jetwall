// Pure helpers for the merged-PR history cache (see lib/server/githubState.ts).
//
// Merged PRs never change, so each repo's history is cached with the window it
// covers. A request only searches the parts of its window the cache doesn't cover
// (usually just "merged since we last looked"), with many repos per search, and
// searches are paced per token to stay under GitHub's per-minute search limits.
import type { RepoSlug } from "../types";

/** Repos per merged-history search. */
export const HISTORY_REPOS_PER_SEARCH = 20;
/**
 * Longest search string we send. GitHub limits the free-text part of a search to
 * 256 characters but doesn't count qualifiers like `repo:`; this keeps the whole
 * string (and the URL GitHub builds from it) comfortably small.
 */
export const HISTORY_QUERY_MAX = 1000;
/** GitHub search returns at most this many results per query. */
export const SEARCH_RESULT_CAP = 1000;
/** Split a search whose result count gets this close to the cap. */
export const SEARCH_SPLIT_AT = 900;
/** Longest window we keep cached per repo (and the longest range a request may ask for). */
export const HISTORY_MAX_DAYS = 92;
export const DAY_MS = 86_400_000;

export interface Window {
  from: number;
  to: number;
}

export const isoSeconds = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");

export const historyQuery = (repos: readonly RepoSlug[], w: Window) =>
  `is:pr is:merged merged:${isoSeconds(w.from)}..${isoSeconds(w.to)}${repos.map((r) => ` repo:${r}`).join("")}`;

/**
 * Searches covering `repos` for one window: at most `maxRepos` per search and each
 * string within `maxLen`. A repo too long to share a query still gets its own.
 */
export function historySearches(
  repos: readonly RepoSlug[],
  w: Window,
  opts: { maxRepos?: number; maxLen?: number } = {},
): { q: string; repos: RepoSlug[]; window: Window }[] {
  const maxRepos = opts.maxRepos ?? HISTORY_REPOS_PER_SEARCH;
  const maxLen = opts.maxLen ?? HISTORY_QUERY_MAX;
  const out: { q: string; repos: RepoSlug[]; window: Window }[] = [];
  let cur: RepoSlug[] = [];
  const flush = () => cur.length && out.push({ q: historyQuery(cur, w), repos: cur, window: w });
  for (const repo of repos) {
    if (cur.length && (cur.length >= maxRepos || historyQuery([...cur, repo], w).length > maxLen)) {
      flush();
      cur = [];
    }
    cur.push(repo);
  }
  flush();
  return out;
}

/**
 * How to split a search that matched `count` results so every part stays under
 * GitHub's 1000-result cap: by repos while there are several, then by time.
 * Null: no split needed.
 */
export function splitSearch(repos: readonly RepoSlug[], w: Window, count: number): { repos: RepoSlug[]; window: Window }[] | null {
  if (count < SEARCH_SPLIT_AT) return null;
  if (repos.length > 1) {
    const mid = Math.ceil(repos.length / 2);
    return [
      { repos: repos.slice(0, mid), window: w },
      { repos: repos.slice(mid), window: w },
    ];
  }
  if (w.to - w.from < 60_000) return null; // can't narrow further; take what we can
  const mid = w.from + Math.floor((w.to - w.from) / 2);
  return [
    { repos: [...repos], window: { from: w.from, to: mid } },
    { repos: [...repos], window: { from: mid, to: w.to } },
  ];
}

/**
 * The window a repo's cache should cover after serving `want`, and the parts of it
 * still to fetch. The covered window stays one contiguous span: it grows to include
 * `want` while that keeps it within `maxSpan`; otherwise it's replaced by `want`
 * (keeping whatever of the old span overlaps).
 */
export function planCoverage(have: Window | null, want: Window, maxSpan = HISTORY_MAX_DAYS * DAY_MS): { target: Window; gaps: Window[] } {
  if (!have) return { target: want, gaps: [want] };
  const union = { from: Math.min(have.from, want.from), to: Math.max(have.to, want.to) };
  const target = union.to - union.from <= maxSpan ? union : want;
  const overlap = { from: Math.max(have.from, target.from), to: Math.min(have.to, target.to) };
  if (overlap.from >= overlap.to) return { target, gaps: [target] };
  const gaps: Window[] = [];
  if (target.from < overlap.from) gaps.push({ from: target.from, to: overlap.from });
  if (overlap.to < target.to) gaps.push({ from: overlap.to, to: target.to });
  return { target, gaps };
}

/**
 * Per-token pacing for search calls: at most `perMinute` started in any rolling
 * minute, and at most `concurrency` in flight. `run` waits for a slot.
 */
export function createPacer(opts: { perMinute: number; concurrency: number; now: () => number; sleep: (ms: number) => Promise<void> }) {
  let log: number[] = [];
  let active = 0;
  const waiters: (() => void)[] = [];
  const prune = (t: number) => (log = log.filter((at) => t - at < 60_000));

  async function acquire() {
    for (;;) {
      const t = opts.now();
      prune(t);
      if (active < opts.concurrency && log.length < opts.perMinute) {
        log.push(t);
        active++;
        return;
      }
      if (active >= opts.concurrency) await new Promise<void>((r) => waiters.push(r));
      else await opts.sleep(log[0] + 60_000 - t);
    }
  }

  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        active--;
        waiters.shift()?.();
      }
    },
    /** Ms until another call could start under the per-minute limit (0: now). */
    waitMs(): number {
      const t = opts.now();
      prune(t);
      return log.length < opts.perMinute ? 0 : log[0] + 60_000 - t;
    },
  };
}

export type Pacer = ReturnType<typeof createPacer>;
