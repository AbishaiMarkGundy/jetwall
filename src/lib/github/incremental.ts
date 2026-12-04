// Pure helpers for incremental pull-request refreshes (see lib/server/githubState.ts).
//
// First load fetches each repo in full. After that, a refresh asks GitHub search
// which PRs changed since the last fetch (`is:pr repo:a repo:b updated:>T`), loads
// details for only those PRs, and merges them into the per-repo snapshot here.
import type { PullRequest, RepoSlug } from "../types";

/** GitHub rejects search strings longer than this. */
export const SEARCH_QUERY_MAX = 256;
/** Matches the full fetch: open PRs and recently merged PRs kept per repo. */
export const OPEN_PER_REPO = 40;
export const MERGED_PER_REPO = 10;

export interface RepoSnapshot {
  pulls: PullRequest[];
  merged: PullRequest[];
}

export type PullState = "OPEN" | "CLOSED" | "MERGED";

/** One PR that changed since the last refresh; `pr` holds fresh details when fetched. */
export interface PullChange {
  id: string;
  repo: RepoSlug;
  state: PullState;
  pr?: PullRequest;
}

const isoSeconds = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * Search strings covering `repos`, each within GitHub's length limit. A repo name
 * too long to share a query still gets one of its own.
 */
export function changedPullsSearches(repos: readonly RepoSlug[], since: number, maxLen = SEARCH_QUERY_MAX): { q: string; repos: RepoSlug[] }[] {
  const base = `is:pr updated:>${isoSeconds(since)}`;
  const out: { q: string; repos: RepoSlug[] }[] = [];
  let cur: RepoSlug[] = [];
  let q = base;
  for (const repo of repos) {
    const part = ` repo:${repo}`;
    if (cur.length && q.length + part.length > maxLen) {
      out.push({ q, repos: cur });
      cur = [];
      q = base;
    }
    cur.push(repo);
    q += part;
  }
  if (cur.length) out.push({ q, repos: cur });
  return out;
}

const byUpdatedDesc = (a: PullRequest, b: PullRequest) => b.updatedAt.localeCompare(a.updatedAt);
const byMergedDesc = (a: PullRequest, b: PullRequest) => (b.mergedAt ?? "").localeCompare(a.mergedAt ?? "");

/**
 * Applies changes to one repo's snapshot:
 * - open with details: inserted or replaced in `pulls`;
 * - merged: removed from `pulls`, and added to `merged` when details came back;
 * - closed (not merged): removed.
 * An open PR whose details couldn't be fetched keeps its previous version.
 */
export function applyPullChanges(snap: RepoSnapshot, changes: readonly PullChange[]): RepoSnapshot {
  if (!changes.length) return snap;
  const pulls = new Map(snap.pulls.map((p) => [p.id, p]));
  const merged = new Map(snap.merged.map((p) => [p.id, p]));
  for (const c of changes) {
    if (c.state === "OPEN") {
      if (c.pr) pulls.set(c.id, c.pr);
      continue;
    }
    pulls.delete(c.id);
    if (c.state === "MERGED" && c.pr?.mergedAt) merged.set(c.id, c.pr);
  }
  return {
    pulls: [...pulls.values()].sort(byUpdatedDesc).slice(0, OPEN_PER_REPO),
    merged: [...merged.values()].sort(byMergedDesc).slice(0, MERGED_PER_REPO),
  };
}

/**
 * Open PRs whose state can change without bumping `updatedAt` (CI finishing,
 * merge-queue progress, mergeability being computed): re-read on every refresh.
 */
export function volatilePullIds(snap: RepoSnapshot): string[] {
  return snap.pulls
    .filter((p) => p.ciState === "PENDING" || p.ciState === "EXPECTED" || p.mergeQueueEntry !== null || p.mergeable === "UNKNOWN")
    .map((p) => p.id);
}
