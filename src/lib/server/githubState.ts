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
//   requests are answered from what we have instead of calling GitHub. When GitHub
//   refuses a call for rate-limit reasons (hourly or per-minute/secondary limits),
//   the token backs off: no GitHub calls at all, forced or not, until it expires,
//   and responses carry cached data with `rateLimited: true`.
// - Cold start: at most FULL_FETCHES_PER_MINUTE full repo fetches per token per
//   minute; the rest are reported as `pending` and load on later polls.
// - The viewer never fails a response: the last one we had is reused, or it's null.
//
// State lives in memory per server process (with several replicas, each keeps its
// own). It holds GitHub data, never the token itself.
import { createHash } from "node:crypto";
import {
  asRateLimited,
  createGitHubClient,
  fetchPullDetails,
  fetchRepoMergeQueues,
  fetchRepoPulls,
  fetchViewer,
  searchChangedPulls,
  viewerError,
  type GitHubClient,
  type RateLimitedError,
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
/** Shortest back-off after GitHub refuses a call for rate-limit reasons. */
export const MIN_BACKOFF_MS = 60_000;
/** Longest: an hourly window plus a little. Guards against a bogus reset time. */
export const MAX_BACKOFF_MS = 65 * 60_000;
/** Full repo fetches per token per rolling minute; a cold start with more repos is spread out. */
export const FULL_FETCHES_PER_MINUTE = 20;
/** Back-off for a repo whose fetch failed (5xx): doubles per failure, up to this. */
export const REPO_RETRY_MAX_MS = 15 * 60_000;

interface RepoEntry {
  snap: RepoSnapshot | null;
  /** When this repo's data was last brought up to date (full or incremental). */
  fetchedAt: number;
  /** When it was last fetched in full. */
  fullAt: number;
  errors: string[];
  usedAt: number;
  /** Consecutive failed full fetches, and when to try again. */
  failures: number;
  retryAt: number;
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
  /** No GitHub calls for this token before this time (GitHub rate-limited us). */
  backoffUntil: number;
  /** Start times of recent full repo fetches, for FULL_FETCHES_PER_MINUTE. */
  fullLog: number[];
  usedAt: number;
  inflight: Map<string, Promise<unknown>>;
}

export interface FetchOptions {
  /** A user-initiated refresh: skip the cache TTL, the low-budget guard and per-repo retry back-off. */
  force?: boolean;
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const key = (repos: readonly RepoSlug[]) => [...repos].sort().join(" ");
const statusOf = (e: unknown) => Number((e as { status?: unknown })?.status);

/** FULL_REFRESH_MS plus up to 50% more, fixed per repo. */
export function fullRefreshAfter(repo: RepoSlug): number {
  let h = 0;
  for (const ch of repo) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return FULL_REFRESH_MS + (h % 1000) * (FULL_REFRESH_MS / 2000);
}

export function createGitHubState(deps: { now?: () => number; clientFor?: (token: string) => GitHubClient; fullFetchesPerMinute?: number } = {}) {
  const now = deps.now ?? Date.now;
  const fullPerMinute = deps.fullFetchesPerMinute ?? FULL_FETCHES_PER_MINUTE;
  const clientFor = deps.clientFor ?? createGitHubClient;
  const states = new Map<string, TokenState>();

  function sweep(t: number) {
    for (const [k, s] of states) {
      if (t - s.usedAt > IDLE_EVICT_MS && !s.inflight.size && t >= s.backoffUntil) states.delete(k);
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
      s = { repos: new Map(), queues: new Map(), viewer: null, rateLimit: null, backoffUntil: 0, fullLog: [], usedAt: t, inflight: new Map() };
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
  const backingOff = (s: TokenState) => now() < s.backoffUntil;
  const noteRate = (s: TokenState, rl: RateLimit | null | undefined) => {
    s.rateLimit = mergeRateLimit(s.rateLimit, rl);
  };

  /** GitHub refused a call for rate-limit reasons: stop calling it for this token until the limit clears. */
  function backOff(s: TokenState, err: RateLimitedError | null | undefined) {
    if (!err) return;
    const t = now();
    const until = Math.max(t + MIN_BACKOFF_MS, err.retryAfterMs !== null ? t + err.retryAfterMs : 0, err.resetAt ?? 0);
    s.backoffUntil = Math.max(s.backoffUntil, Math.min(until, t + MAX_BACKOFF_MS));
  }

  function fullAllowance(s: TokenState, t: number) {
    s.fullLog = s.fullLog.filter((at) => t - at < 60_000);
    return Math.max(0, fullPerMinute - s.fullLog.length);
  }

  /** Never throws for GitHub-side trouble: falls back to the last viewer we had (any age), else null. */
  async function viewerFor(s: TokenState, client: GitHubClient, repos: readonly RepoSlug[]): Promise<{ viewer: Viewer | null; error?: string }> {
    const owners = [...new Set(repos.map((r) => r.split("/")[0]))].sort().join(",");
    const cached = s.viewer;
    if (cached && cached.owners === owners && now() - cached.at < VIEWER_TTL_MS) return { viewer: cached.value };
    if (backingOff(s)) return { viewer: cached?.value ?? null };
    try {
      const { rateLimit, ...viewer } = await fetchViewer(client, owners ? owners.split(",") : []);
      noteRate(s, rateLimit);
      s.viewer = { owners, value: viewer, at: now() };
      return { viewer };
    } catch (err) {
      if (statusOf(err) === 401) throw err; // bad token: the client signs in again
      const limited = asRateLimited(err);
      if (limited) {
        backOff(s, limited); // the rate-limit banner explains a missing viewer
        return { viewer: cached?.value ?? null };
      }
      return cached ? { viewer: cached.value } : { viewer: null, error: viewerError(err) };
    }
  }

  function recordFull(s: TokenState, repo: RepoSlug, t: number, got: RepoSnapshot | null, errors: string[]) {
    const prev = s.repos.get(repo);
    if (got) {
      s.repos.set(repo, { snap: got, fetchedAt: t, fullAt: t, errors, usedAt: t, failures: 0, retryAt: 0 });
      return;
    }
    // Failed: keep what we had and back off this repo, doubling per failure.
    const failures = (prev?.failures ?? 0) + 1;
    s.repos.set(repo, {
      snap: prev?.snap ?? null,
      fetchedAt: t,
      // A failed periodic re-fetch of a repo we already have still counts: until the
      // next one, incremental refreshes keep it current instead of retrying in full.
      fullAt: prev?.snap ? t : 0,
      errors,
      usedAt: t,
      failures,
      retryAt: t + Math.min(REPO_TTL_MS * 2 ** (failures - 1), REPO_RETRY_MAX_MS),
    });
  }

  async function refreshPulls(s: TokenState, client: GitHubClient, repos: RepoSlug[], force: boolean): Promise<string[]> {
    const t = now();
    if (backingOff(s)) return [];
    const errors: string[] = [];
    const guard = !force && lowBudget(s);
    const missing: RepoSlug[] = [];
    const periodic: RepoSlug[] = [];
    const incremental: RepoSlug[] = [];
    for (const repo of repos) {
      const e = s.repos.get(repo);
      if (!e) missing.push(repo);
      else if (guard || (!force && (t - e.fetchedAt < REPO_TTL_MS || t < e.retryAt))) continue;
      else if (!e.snap) missing.push(repo);
      else if (t - e.fullAt >= fullRefreshAfter(repo)) periodic.push(repo);
      else incremental.push(repo);
    }

    // Spend the per-minute full-fetch allowance on repos we have nothing for first;
    // periodic re-fetches that don't fit are refreshed incrementally instead.
    let allowance = fullAllowance(s, t);
    const full = missing.slice(0, allowance);
    allowance -= full.length;
    full.push(...periodic.slice(0, allowance));
    incremental.push(...periodic.slice(allowance));
    allowance -= Math.min(allowance, periodic.length);

    if (incremental.length) {
      const since = Math.min(...incremental.map((r) => s.repos.get(r)!.fetchedAt)) - SEARCH_SKEW_MS;
      const found = await searchChangedPulls(client, incremental, since);
      noteRate(s, found.rateLimit);
      backOff(s, found.rateLimited);
      errors.push(...found.errors);
      // Overflowing or failed searches need a full fetch, if the allowance has room; otherwise they wait.
      const needFull = incremental.filter((r) => found.needFull.has(r));
      full.push(...needFull.slice(0, allowance));
      const updatable = incremental.filter((r) => !found.needFull.has(r) && !found.unchecked.has(r));

      const keep = new Set(updatable);
      const changes = new Map<string, PullChange>();
      for (const c of found.changes) if (keep.has(c.repo)) changes.set(c.id, c);
      const ids = new Set([...changes.values()].filter((c) => c.state !== "CLOSED").map((c) => c.id));
      for (const r of updatable) for (const id of volatilePullIds(s.repos.get(r)!.snap!)) if (!changes.has(id)) ids.add(id);
      let complete = !backingOff(s);
      if (complete && ids.size) {
        const res = await fetchPullDetails(client, [...ids], updatable);
        noteRate(s, res.rateLimit);
        backOff(s, res.rateLimited);
        errors.push(...res.errors);
        for (const [id, d] of res.details) changes.set(id, d);
        complete = !res.rateLimited;
      }
      // If details were cut short, leave these repos as they were: the next search sees the same changes.
      if (complete) {
        for (const repo of updatable) {
          const e = s.repos.get(repo)!;
          const mine = [...changes.values()].filter((c) => c.repo === repo);
          s.repos.set(repo, { ...e, snap: applyPullChanges(e.snap!, mine), fetchedAt: t, errors: [], usedAt: t });
        }
      }
    }

    if (full.length && !backingOff(s)) {
      s.fullLog.push(...full.map(() => t));
      const res = await fetchRepoPulls(client, full);
      noteRate(s, res.rateLimit);
      backOff(s, res.rateLimited);
      full.forEach((repo, i) => {
        // Refused for rate limits (or never started): leave it as it was; it's retried after the back-off.
        if (!res.limitedAt[i]) recordFull(s, repo, t, res.byRepo[i], res.errorsByRepo[i] ?? []);
      });
    }
    return errors;
  }

  const resumesAt = (s: TokenState) => (backingOff(s) ? new Date(s.backoffUntil).toISOString() : null);

  async function getPulls(token: string, repos: RepoSlug[], opts: FetchOptions = {}): Promise<PullsPayload> {
    const s = stateFor(token);
    const force = !!opts.force;
    const client = clientFor(token);
    const { errors, viewer } = await singleFlight(s, `pulls:${force}:${key(repos)}`, async () => {
      const [v, errs] = await Promise.all([viewerFor(s, client, repos), refreshPulls(s, client, repos, force)]);
      return { viewer: v.viewer, errors: v.error ? [...errs, v.error] : errs };
    });
    const t = now();
    const entries = repos.map((r) => s.repos.get(r)).filter((e): e is RepoEntry => !!e);
    for (const e of entries) e.usedAt = t;
    return {
      viewer,
      pulls: entries.flatMap((e) => e.snap?.pulls ?? []),
      recentlyMerged: entries.flatMap((e) => e.snap?.merged ?? []),
      errors: [...new Set([...entries.flatMap((e) => e.errors), ...errors])],
      pending: repos.length - entries.length,
      rateLimit: s.rateLimit,
      rateLimited: backingOff(s),
      resumesAt: resumesAt(s),
    };
  }

  async function getQueues(token: string, repos: RepoSlug[], opts: FetchOptions = {}): Promise<QueuesPayload> {
    const s = stateFor(token);
    const force = !!opts.force;
    const client = clientFor(token);
    const errors = await singleFlight(s, `queues:${force}:${key(repos)}`, async () => {
      const t = now();
      if (backingOff(s)) return [];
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
      backOff(s, res.rateLimitedError);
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
    return { queues, errors, rateLimit: s.rateLimit, rateLimited: backingOff(s), resumesAt: resumesAt(s) };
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
