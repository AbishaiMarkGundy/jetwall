// Server-side GitHub state, shared by every tab and view of the same token.
//
// - Cache: per-repo results keyed by (sha256(token), repo), reused for REPO_TTL_MS,
//   so the inbox, board and a second tab share one fetch.
// - Incremental refresh: the first load fetches each repo in full. After that, one
//   search per batch of repos (`is:pr repo:a repo:b updated:>T`) finds PRs changed
//   since the last fetch, including ones closed or merged, and only those (plus PRs
//   whose CI or queue state moves without bumping `updatedAt`) are re-read. A full
//   re-fetch still runs every FULL_REFRESH_MS to catch anything search missed.
// - Merge queues: we remember which repos have one, refresh only those, and re-check
//   the others every QUEUE_RECHECK_MS.
// - Rate limit: the latest budget per token is kept; while it's low, unforced
//   requests are answered from what we have instead of calling GitHub.
//
// State lives in memory per server process (with several replicas, each keeps its
// own). It holds GitHub data, never the token itself.
import { createHash } from "node:crypto";
import {
  createGitHubClient,
  fetchPullDetails,
  fetchRepoMergeQueues,
  fetchRepoPulls,
  fetchViewer,
  searchChangedPulls,
  type GitHubClient,
} from "../github/fetchers";
import { applyPullChanges, volatilePullIds, type PullChange, type RepoSnapshot } from "../github/incremental";
import { isRateLimitLow, mergeRateLimit, type RateLimit } from "../rateLimit";
import type { PullsPayload, QueuesPayload, RepoMergeQueue, RepoSlug, Viewer } from "../types";

export const REPO_TTL_MS = 60_000;
/** Search lags writes a little; look back this much further than the last fetch. */
export const SEARCH_SKEW_MS = 2 * 60_000;
/** Safety net for anything search missed; staggered per repo so they don't all land at once. */
export const FULL_REFRESH_MS = 30 * 60_000;
export const VIEWER_TTL_MS = 5 * 60_000;
export const QUEUE_TTL_MS = 15_000;
export const QUEUE_RECHECK_MS = 30 * 60_000;
export const IDLE_EVICT_MS = 30 * 60_000;
export const MAX_TOKENS = 500;

interface RepoEntry {
  snap: RepoSnapshot | null;
  /** When this repo's data was last brought up to date (full or incremental). */
  fetchedAt: number;
  /** When it was last fetched in full. */
  fullAt: number;
  errors: string[];
  usedAt: number;
}

interface QueueEntry {
  queue: RepoMergeQueue;
  fetchedAt: number;
  usedAt: number;
}

interface TokenState {
  repos: Map<RepoSlug, RepoEntry>;
  queues: Map<RepoSlug, QueueEntry>;
  viewer: { owners: string; value: Viewer; at: number } | null;
  rateLimit: RateLimit | null;
  usedAt: number;
  inflight: Map<string, Promise<unknown>>;
}

export interface FetchOptions {
  /** A user-initiated refresh: skip the cache TTL and the low-rate-limit guard. */
  force?: boolean;
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const key = (repos: readonly RepoSlug[]) => [...repos].sort().join(" ");

/** FULL_REFRESH_MS plus up to 50% more, fixed per repo. */
export function fullRefreshAfter(repo: RepoSlug): number {
  let h = 0;
  for (const ch of repo) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return FULL_REFRESH_MS + (h % 1000) * (FULL_REFRESH_MS / 2000);
}

export function createGitHubState(deps: { now?: () => number; clientFor?: (token: string) => GitHubClient } = {}) {
  const now = deps.now ?? Date.now;
  const clientFor = deps.clientFor ?? createGitHubClient;
  const states = new Map<string, TokenState>();

  function sweep(t: number) {
    for (const [k, s] of states) {
      if (t - s.usedAt > IDLE_EVICT_MS && !s.inflight.size) states.delete(k);
      else {
        for (const [r, e] of s.repos) if (t - e.usedAt > IDLE_EVICT_MS) s.repos.delete(r);
        for (const [r, e] of s.queues) if (t - e.usedAt > IDLE_EVICT_MS) s.queues.delete(r);
      }
    }
    while (states.size > MAX_TOKENS) {
      let oldest: string | null = null;
      for (const [k, s] of states) if (!oldest || s.usedAt < states.get(oldest)!.usedAt) oldest = k;
      states.delete(oldest!);
    }
  }

  function stateFor(token: string): TokenState {
    const t = now();
    sweep(t);
    const k = hashToken(token);
    let s = states.get(k);
    if (!s) {
      s = { repos: new Map(), queues: new Map(), viewer: null, rateLimit: null, usedAt: t, inflight: new Map() };
      states.set(k, s);
    }
    s.usedAt = t;
    return s;
  }

  /** One in-flight request per (token, kind, repo set, force): concurrent callers share it. */
  function singleFlight<T>(s: TokenState, k: string, run: () => Promise<T>): Promise<T> {
    const existing = s.inflight.get(k);
    if (existing) return existing as Promise<T>;
    const p = run().finally(() => s.inflight.delete(k));
    s.inflight.set(k, p);
    return p;
  }

  const lowBudget = (s: TokenState) => isRateLimitLow(s.rateLimit, now());
  const noteRate = (s: TokenState, rl: RateLimit | null | undefined) => {
    s.rateLimit = mergeRateLimit(s.rateLimit, rl);
  };

  async function viewerFor(s: TokenState, client: GitHubClient, repos: readonly RepoSlug[]): Promise<Viewer> {
    const owners = [...new Set(repos.map((r) => r.split("/")[0]))].sort().join(",");
    if (s.viewer && s.viewer.owners === owners && now() - s.viewer.at < VIEWER_TTL_MS) return s.viewer.value;
    const { rateLimit, ...viewer } = await fetchViewer(client, owners ? owners.split(",") : []);
    noteRate(s, rateLimit);
    s.viewer = { owners, value: viewer, at: now() };
    return viewer;
  }

  async function refreshPulls(s: TokenState, client: GitHubClient, repos: RepoSlug[], force: boolean) {
    const t = now();
    const errors: string[] = [];
    const guard = !force && lowBudget(s);
    const full: RepoSlug[] = [];
    const incremental: RepoSlug[] = [];
    for (const repo of repos) {
      const e = s.repos.get(repo);
      if (!e) full.push(repo);
      else if (guard || (!force && t - e.fetchedAt < REPO_TTL_MS)) continue;
      else if (!e.snap || t - e.fullAt >= fullRefreshAfter(repo)) full.push(repo);
      else incremental.push(repo);
    }

    if (incremental.length) {
      const since = Math.min(...incremental.map((r) => s.repos.get(r)!.fetchedAt)) - SEARCH_SKEW_MS;
      const found = await searchChangedPulls(client, incremental, since);
      noteRate(s, found.rateLimit);
      errors.push(...found.errors);
      const updatable = incremental.filter((r) => !found.needFull.has(r));
      full.push(...incremental.filter((r) => found.needFull.has(r)));

      const keep = new Set(updatable);
      const changes = new Map<string, PullChange>();
      for (const c of found.changes) if (keep.has(c.repo)) changes.set(c.id, c);
      const ids = new Set([...changes.values()].filter((c) => c.state !== "CLOSED").map((c) => c.id));
      for (const r of updatable) for (const id of volatilePullIds(s.repos.get(r)!.snap!)) if (!changes.has(id)) ids.add(id);
      if (ids.size) {
        const res = await fetchPullDetails(client, [...ids], updatable);
        noteRate(s, res.rateLimit);
        errors.push(...res.errors);
        for (const [id, d] of res.details) changes.set(id, d);
      }
      for (const repo of updatable) {
        const e = s.repos.get(repo)!;
        const mine = [...changes.values()].filter((c) => c.repo === repo);
        s.repos.set(repo, { ...e, snap: applyPullChanges(e.snap!, mine), fetchedAt: t, errors: [] });
      }
    }

    if (full.length) {
      const res = await fetchRepoPulls(client, full);
      noteRate(s, res.rateLimit);
      full.forEach((repo, i) => {
        const prev = s.repos.get(repo);
        const got = res.byRepo[i];
        s.repos.set(repo, {
          snap: got ?? prev?.snap ?? null,
          fetchedAt: t,
          // A failed periodic re-fetch of a repo we already have still counts: until the
          // next one, incremental refreshes keep it current instead of retrying in full.
          fullAt: got || prev?.snap ? t : 0,
          errors: res.errorsByRepo[i] ?? [],
          usedAt: t,
        });
      });
    }
    return errors;
  }

  async function getPulls(token: string, repos: RepoSlug[], opts: FetchOptions = {}): Promise<PullsPayload> {
    const s = stateFor(token);
    const force = !!opts.force;
    const client = clientFor(token);
    const errors = await singleFlight(s, `pulls:${force}:${key(repos)}`, async () => {
      const [, errs] = await Promise.all([viewerFor(s, client, repos), refreshPulls(s, client, repos, force)]);
      return errs;
    });
    const viewer = s.viewer?.value ?? (await viewerFor(s, client, repos));
    const t = now();
    const entries = repos.map((r) => s.repos.get(r)).filter((e): e is RepoEntry => !!e);
    for (const e of entries) e.usedAt = t;
    return {
      viewer,
      pulls: entries.flatMap((e) => e.snap?.pulls ?? []),
      recentlyMerged: entries.flatMap((e) => e.snap?.merged ?? []),
      errors: [...new Set([...entries.flatMap((e) => e.errors), ...errors])],
      rateLimit: s.rateLimit,
    };
  }

  async function getQueues(token: string, repos: RepoSlug[], opts: FetchOptions = {}): Promise<QueuesPayload> {
    const s = stateFor(token);
    const force = !!opts.force;
    const client = clientFor(token);
    const errors = await singleFlight(s, `queues:${force}:${key(repos)}`, async () => {
      const t = now();
      const guard = !force && lowBudget(s);
      const due = repos.filter((repo) => {
        const e = s.queues.get(repo);
        if (!e) return true;
        if (guard) return false;
        if (!e.queue.enabled) return t - e.fetchedAt >= QUEUE_RECHECK_MS;
        return force || t - e.fetchedAt >= QUEUE_TTL_MS;
      });
      if (!due.length) return [];
      const res = await fetchRepoMergeQueues(client, due);
      noteRate(s, res.rateLimit);
      for (const queue of res.queues) s.queues.set(queue.repo, { queue, fetchedAt: t, usedAt: t });
      return res.errors;
    });
    const t = now();
    const queues = repos.flatMap((r) => {
      const e = s.queues.get(r);
      if (!e) return [];
      e.usedAt = t;
      return [e.queue];
    });
    return { queues, errors, rateLimit: s.rateLimit };
  }

  return {
    getPulls,
    getQueues,
    /** Latest known budget for a token, for tests and diagnostics. */
    rateLimitFor: (token: string) => states.get(hashToken(token))?.rateLimit ?? null,
    size: () => states.size,
  };
}

export type GitHubState = ReturnType<typeof createGitHubState>;

// One instance per server process; kept on globalThis so dev hot reloads don't drop it.
const g = globalThis as { __jetwallGitHubState?: GitHubState };
export const githubState: GitHubState = (g.__jetwallGitHubState ??= createGitHubState());
