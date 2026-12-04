// Server-side GitHub state.
//
// - Shared repo data: each repo's PRs and merge queue are cached once per server,
//   for every user, and reused for REPO_TTL_MS. A second user (or tab, or view)
//   watching the same repos costs nothing extra; whoever is active refreshes them,
//   with their own token and budget. PR data holds nothing viewer-specific.
// - Access: before a user is served a repo, their own token must be able to see it
//   (one cheap query per 100 repos, remembered ACCESS_TTL_MS). Repos they can't see
//   are left out and counted in `hidden`, so private repos never leak through the
//   shared cache.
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
// - Merged history (Insights, Board): merged PRs never change, so each repo keeps its
//   merged PRs plus the window they cover, shared across users (gated by the same
//   access check). A request searches only what isn't covered yet, usually just
//   "merged since we last looked", many repos per search, paced per token
//   (HISTORY_SEARCHES_PER_MINUTE, HISTORY_SEARCH_CONCURRENCY in flight). Repos that
//   didn't load come back in `missingRepos` and are retried on the next request.
//
// Per-token state (keyed by sha256(token), never the token itself): viewer, access,
// rate-limit budget and back-off, full-fetch allowance, search pacing.
// State lives in memory per server process (with several replicas, each keeps its own).
import { createHash } from "node:crypto";
import {
  asRateLimited,
  createGitHubClient,
  fetchPullDetails,
  fetchRepoAccess,
  fetchRepoMergeQueues,
  fetchRepoPulls,
  fetchViewer,
  searchChangedPulls,
  searchMergedBatch,
  viewerError,
  type GitHubClient,
  type RateLimitedError,
} from "../github/fetchers";
import { applyPullChanges, volatilePullIds, type PullChange, type RepoSnapshot } from "../github/incremental";
import { createPacer, historySearches, planCoverage, type Pacer, type Window } from "../github/history";
import { isRateLimitLow, mergeRateLimit, type RateLimit } from "../rateLimit";
import type { GitHubFeature, HistoryPayload, MergedPullRequest, PullsPayload, QueuesPayload, RepoMergeQueue, RepoSlug, Viewer } from "../types";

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
/** How long a token's access to a repo is remembered: seen / not seen. */
export const ACCESS_TTL_MS = 30 * 60_000;
export const NO_ACCESS_TTL_MS = 10 * 60_000;
/** Merged-history search calls (each page counts) per token per rolling minute, and in flight at once. */
export const HISTORY_SEARCHES_PER_MINUTE = 20;
export const HISTORY_SEARCH_CONCURRENCY = 2;
/** A history search that would wait longer than this for a pacing slot is left for the next request. */
export const HISTORY_MAX_WAIT_MS = 15_000;
/** A history request starts no new searches after this long; the rest load on the next one. */
export const HISTORY_REQUEST_BUDGET_MS = 20_000;
/** Retry repos left over by pacing or the request budget this soon. */
export const HISTORY_PACED_RETRY_MS = 10_000;
/** Within this long of a repo's last history check, "merged since then" isn't searched again. */
export const HISTORY_TTL_MS = 60_000;
/** When to retry repos whose history search failed (not rate limits: those wait out the back-off). */
export const HISTORY_RETRY_MS = 60_000;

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

interface HistoryEntry {
  /** Merged PRs by id, all inside `covered`. */
  merged: Map<string, MergedPullRequest>;
  /** The window every merged PR of this repo is known for. */
  covered: Window;
  /** When it was last searched. */
  checkedAt: number;
  usedAt: number;
}

interface QueueEntry {
  queue: RepoMergeQueue;
  fetchedAt: number;
  usedAt: number;
}

interface TokenState {
  /** Lower-cased requested slug → canonical slug (null: this token can't see it), and when checked. */
  access: Map<string, { repo: RepoSlug | null; at: number }>;
  viewer: { owners: string; value: Viewer; at: number } | null;
  rateLimit: RateLimit | null;
  /** No GitHub calls for this token before this time (GitHub rate-limited us). */
  backoffUntil: number;
  /** The feature whose call GitHub refused. */
  backoffBy: GitHubFeature | null;
  /** Paces this token's merged-history searches. */
  pacer: Pacer;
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
/** Shared entries are keyed case-insensitively, like GitHub names. */
const rk = (repo: string) => repo.toLowerCase();
const statusOf = (e: unknown) => Number((e as { status?: unknown })?.status);

/** FULL_REFRESH_MS plus up to 50% more, fixed per repo. */
export function fullRefreshAfter(repo: RepoSlug): number {
  let h = 0;
  for (const ch of repo) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return FULL_REFRESH_MS + (h % 1000) * (FULL_REFRESH_MS / 2000);
}

export function createGitHubState(
  deps: {
    now?: () => number;
    clientFor?: (token: string) => GitHubClient;
    fullFetchesPerMinute?: number;
    /** Waits for a pacing slot; tests pass one that advances their clock. */
    sleep?: (ms: number) => Promise<void>;
  } = {},
) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fullPerMinute = deps.fullFetchesPerMinute ?? FULL_FETCHES_PER_MINUTE;
  const clientFor = deps.clientFor ?? createGitHubClient;
  const states = new Map<string, TokenState>();
  /** Shared across users, keyed by rk(repo). */
  const repoEntries = new Map<string, RepoEntry>();
  const queueEntries = new Map<string, QueueEntry>();
  /** Repos being refreshed right now (by any user): others wait instead of fetching again. */
  const repoInflight = new Map<string, Promise<void>>();
  const historyEntries = new Map<string, HistoryEntry>();
  const historyInflight = new Map<string, Promise<void>>();

  function sweep(t: number) {
    for (const [k, s] of states) if (t - s.usedAt > IDLE_EVICT_MS && !s.inflight.size && t >= s.backoffUntil) states.delete(k);
    for (const [r, e] of repoEntries) if (t - e.usedAt > IDLE_EVICT_MS && !repoInflight.has(r)) repoEntries.delete(r);
    for (const [r, e] of queueEntries) if (t - e.usedAt > IDLE_EVICT_MS) queueEntries.delete(r);
    for (const [r, e] of historyEntries) if (t - e.usedAt > IDLE_EVICT_MS && !historyInflight.has(r)) historyEntries.delete(r);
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
      s = {
        access: new Map(),
        viewer: null,
        rateLimit: null,
        backoffUntil: 0,
        backoffBy: null,
        pacer: createPacer({ perMinute: HISTORY_SEARCHES_PER_MINUTE, concurrency: HISTORY_SEARCH_CONCURRENCY, now, sleep }),
        fullLog: [],
        usedAt: t,
        inflight: new Map(),
      };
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
  function backOff(s: TokenState, err: RateLimitedError | null | undefined, feature: GitHubFeature) {
    if (!err) return;
    const t = now();
    const until = Math.max(t + MIN_BACKOFF_MS, err.retryAfterMs !== null ? t + err.retryAfterMs : 0, err.resetAt ?? 0);
    if (t >= s.backoffUntil) s.backoffBy = feature;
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
        backOff(s, limited, "pulls"); // the rate-limit banner explains a missing viewer
        return { viewer: cached?.value ?? null };
      }
      return cached ? { viewer: cached.value } : { viewer: null, error: viewerError(err) };
    }
  }

  /**
   * The canonical names of `repos` this token can see, checking (and remembering)
   * access it hasn't checked lately. `unknown`: couldn't be checked yet.
   */
  async function ensureAccess(s: TokenState, client: GitHubClient, repos: readonly RepoSlug[], feature: GitHubFeature) {
    const t = now();
    const stale = repos.filter((r) => {
      const a = s.access.get(rk(r));
      return !a || t - a.at >= (a.repo ? ACCESS_TTL_MS : NO_ACCESS_TTL_MS);
    });
    if (stale.length && !backingOff(s)) {
      const res = await fetchRepoAccess(client, stale);
      noteRate(s, res.rateLimit);
      backOff(s, res.rateLimited, feature);
      for (const [repo, canonical] of res.canonical) s.access.set(rk(repo), { repo: canonical, at: t });
    }
    const visible: RepoSlug[] = [];
    let hidden = 0;
    let unknown = 0;
    const seen = new Set<string>();
    for (const r of repos) {
      const a = s.access.get(rk(r));
      if (!a) unknown++;
      else if (!a.repo) hidden++;
      else if (!seen.has(rk(a.repo))) {
        seen.add(rk(a.repo));
        visible.push(a.repo);
      }
    }
    return { visible, hidden, unknown };
  }

  function recordFull(repo: RepoSlug, t: number, got: RepoSnapshot | null, errors: string[]) {
    const prev = repoEntries.get(rk(repo));
    if (got) {
      repoEntries.set(rk(repo), { snap: got, fetchedAt: t, fullAt: t, errors, usedAt: t, failures: 0, retryAt: 0 });
      return;
    }
    // Failed: keep what we had and back off this repo, doubling per failure.
    const failures = (prev?.failures ?? 0) + 1;
    repoEntries.set(rk(repo), {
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

  /** Brings the shared entries for `repos` (canonical, visible to this token) up to date, using this token. */
  async function refreshPulls(s: TokenState, client: GitHubClient, repos: RepoSlug[], force: boolean): Promise<string[]> {
    // Another user is already refreshing some of these: wait for them instead.
    const busy = repos.filter((r) => repoInflight.has(rk(r)));
    const waitForOthers = () => Promise.allSettled(busy.map((r) => repoInflight.get(rk(r))));
    const t = now();
    if (backingOff(s)) {
      await waitForOthers();
      return [];
    }
    const errors: string[] = [];
    const guard = !force && lowBudget(s);
    const missing: RepoSlug[] = [];
    const periodic: RepoSlug[] = [];
    const incremental: RepoSlug[] = [];
    for (const repo of repos) {
      if (repoInflight.has(rk(repo))) continue;
      const e = repoEntries.get(rk(repo));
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

    // Claim what this request will fetch, so other users' requests wait for it instead.
    const mine = [...full, ...incremental];
    let done!: () => void;
    const claim = new Promise<void>((resolve) => (done = resolve));
    for (const r of mine) repoInflight.set(rk(r), claim);
    try {
      if (incremental.length) {
        const since = Math.min(...incremental.map((r) => repoEntries.get(rk(r))!.fetchedAt)) - SEARCH_SKEW_MS;
        const found = await searchChangedPulls(client, incremental, since);
        noteRate(s, found.rateLimit);
        backOff(s, found.rateLimited, "pulls");
        errors.push(...found.errors);
        // Overflowing or failed searches need a full fetch, if the allowance has room; otherwise they wait.
        const needFull = incremental.filter((r) => found.needFull.has(r));
        full.push(...needFull.slice(0, allowance));
        const updatable = incremental.filter((r) => !found.needFull.has(r) && !found.unchecked.has(r));

        const keep = new Set(updatable);
        const changes = new Map<string, PullChange>();
        for (const c of found.changes) if (keep.has(c.repo)) changes.set(c.id, c);
        const ids = new Set([...changes.values()].filter((c) => c.state !== "CLOSED").map((c) => c.id));
        for (const r of updatable) for (const id of volatilePullIds(repoEntries.get(rk(r))!.snap!)) if (!changes.has(id)) ids.add(id);
        let complete = !backingOff(s);
        if (complete && ids.size) {
          const res = await fetchPullDetails(client, [...ids], updatable);
          noteRate(s, res.rateLimit);
          backOff(s, res.rateLimited, "pulls");
          errors.push(...res.errors);
          for (const [id, d] of res.details) changes.set(id, d);
          complete = !res.rateLimited;
        }
        // If details were cut short, leave these repos as they were: the next search sees the same changes.
        if (complete) {
          for (const repo of updatable) {
            const e = repoEntries.get(rk(repo))!;
            const ofRepo = [...changes.values()].filter((c) => c.repo === repo);
            repoEntries.set(rk(repo), { ...e, snap: applyPullChanges(e.snap!, ofRepo), fetchedAt: t, errors: [], usedAt: t });
          }
        }
      }

      if (full.length && !backingOff(s)) {
        s.fullLog.push(...full.map(() => t));
        const res = await fetchRepoPulls(client, full);
        noteRate(s, res.rateLimit);
        backOff(s, res.rateLimited, "pulls");
        full.forEach((repo, i) => {
          // Refused for rate limits (or never started): leave it as it was; it's retried after the back-off.
          if (!res.limitedAt[i]) recordFull(repo, t, res.byRepo[i], res.errorsByRepo[i] ?? []);
        });
      }
    } finally {
      for (const r of mine) if (repoInflight.get(rk(r)) === claim) repoInflight.delete(rk(r));
      done();
    }
    await waitForOthers();
    return errors;
  }

  const resumesAt = (s: TokenState) => (backingOff(s) ? new Date(s.backoffUntil).toISOString() : null);
  const limitedBy = (s: TokenState) => (backingOff(s) ? s.backoffBy : null);

  async function getPulls(token: string, repos: RepoSlug[], opts: FetchOptions = {}): Promise<PullsPayload> {
    const s = stateFor(token);
    const force = !!opts.force;
    const client = clientFor(token);
    const { errors, viewer, access } = await singleFlight(s, `pulls:${force}:${key(repos)}`, async () => {
      const [v, refreshed] = await Promise.all([
        viewerFor(s, client, repos),
        ensureAccess(s, client, repos, "pulls").then(async (access) => ({ access, errors: await refreshPulls(s, client, access.visible, force) })),
      ]);
      return { viewer: v.viewer, access: refreshed.access, errors: v.error ? [...refreshed.errors, v.error] : refreshed.errors };
    });
    const t = now();
    const entries = access.visible.map((r) => repoEntries.get(rk(r))).filter((e): e is RepoEntry => !!e);
    for (const e of entries) e.usedAt = t;
    return {
      viewer,
      pulls: entries.flatMap((e) => e.snap?.pulls ?? []),
      recentlyMerged: entries.flatMap((e) => e.snap?.merged ?? []),
      errors: [...new Set([...entries.flatMap((e) => e.errors), ...errors])],
      pending: access.visible.length - entries.length + access.unknown,
      hidden: access.hidden,
      rateLimit: s.rateLimit,
      rateLimited: backingOff(s),
      resumesAt: resumesAt(s),
      limitedBy: limitedBy(s),
    };
  }

  async function getQueues(token: string, repos: RepoSlug[], opts: FetchOptions = {}): Promise<QueuesPayload> {
    const s = stateFor(token);
    const force = !!opts.force;
    const client = clientFor(token);
    const { errors, visible } = await singleFlight(s, `queues:${force}:${key(repos)}`, async () => {
      const { visible } = await ensureAccess(s, client, repos, "queues");
      const t = now();
      if (backingOff(s)) return { errors: [], visible };
      const guard = !force && lowBudget(s);
      const due = visible.filter((repo) => {
        const e = queueEntries.get(rk(repo));
        if (!e) return true;
        if (guard) return false;
        if (!e.queue.enabled) return t - e.fetchedAt >= QUEUE_RECHECK_MS;
        return force || t - e.fetchedAt >= QUEUE_TTL_MS;
      });
      if (!due.length) return { errors: [], visible };
      const res = await fetchRepoMergeQueues(client, due);
      noteRate(s, res.rateLimit);
      backOff(s, res.rateLimitedError, "queues");
      for (const queue of res.queues) queueEntries.set(rk(queue.repo), { queue, fetchedAt: t, usedAt: t });
      return { errors: res.errors, visible };
    });
    const t = now();
    const queues = visible.flatMap((r) => {
      const e = queueEntries.get(rk(r));
      if (!e) return [];
      e.usedAt = t;
      return [e.queue];
    });
    return { queues, errors, rateLimit: s.rateLimit, rateLimited: backingOff(s), resumesAt: resumesAt(s), limitedBy: limitedBy(s) };
  }

  /**
   * Brings the shared history of `repos` (canonical, visible to this token) up to
   * `want`, searching only what isn't covered. Returns the repos it couldn't load.
   * Repos another request is already searching are waited for, then filled in a
   * second round if that didn't cover them.
   */
  async function fillHistory(
    s: TokenState,
    client: GitHubClient,
    repos: RepoSlug[],
    want: Window,
    ctx: { errors: string[]; deadline: number; cutShort: boolean },
    round = 0,
  ): Promise<Set<string>> {
    const { errors } = ctx;
    const missing = new Set<string>();
    const busy = repos.filter((r) => historyInflight.has(rk(r)));
    const t = now();

    // What each free repo still needs. The tail just checked by someone else isn't searched again.
    const plans = new Map<RepoSlug, { target: Window; gaps: Window[] }>();
    for (const repo of repos) {
      if (historyInflight.has(rk(repo))) continue;
      const e = historyEntries.get(rk(repo));
      let w = want;
      if (e && t - e.checkedAt < HISTORY_TTL_MS && w.from < e.covered.to && w.to > e.covered.to) w = { from: w.from, to: e.covered.to };
      const plan = planCoverage(e?.covered ?? null, w);
      if (plan.gaps.length) plans.set(repo, plan);
    }

    // One batch of searches per distinct gap (usually every repo shares the same one).
    const byGap = new Map<string, { window: Window; repos: RepoSlug[] }>();
    for (const [repo, { gaps }] of plans) {
      for (const g of gaps) {
        const k = `${g.from}:${g.to}`;
        if (!byGap.has(k)) byGap.set(k, { window: g, repos: [] });
        byGap.get(k)!.repos.push(repo);
      }
    }
    const queue: { repos: RepoSlug[]; window: Window }[] = [...byGap.values()].flatMap((g) => historySearches(g.repos, g.window));
    const found = new Map<string, MergedPullRequest[]>();
    const failed = new Set<string>();
    const fail = (rs: readonly RepoSlug[]) => rs.forEach((r) => failed.add(rk(r)));

    let done!: () => void;
    const claim = new Promise<void>((resolve) => (done = resolve));
    for (const r of plans.keys()) historyInflight.set(rk(r), claim);
    try {
      let stop = false;
      const worker = async () => {
        while (queue.length && !stop) {
          if (backingOff(s)) break;
          if (now() >= ctx.deadline || s.pacer.waitMs() > HISTORY_MAX_WAIT_MS) {
            ctx.cutShort = true;
            break;
          }
          const item = queue.shift()!;
          try {
            const res = await searchMergedBatch(client, s.pacer, item.repos, item.window);
            noteRate(s, res.rateLimit);
            errors.push(...res.errors);
            if (res.split) queue.unshift(...res.split);
            else if (!res.ok) fail(item.repos);
            else for (const m of res.merged) found.set(rk(m.repo), [...(found.get(rk(m.repo)) ?? []), m]);
          } catch (err) {
            fail(item.repos);
            const limited = asRateLimited(err);
            if (limited) {
              backOff(s, limited, "history");
              stop = true;
            } else if (statusOf(err) >= 500) {
              errors.push(`GitHub couldn't search merged PRs for ${item.repos.join(", ")} (HTTP ${statusOf(err)}).`);
            } else {
              stop = true;
              throw err;
            }
          }
        }
      };
      await Promise.all(Array.from({ length: HISTORY_SEARCH_CONCURRENCY }, worker));
      for (const item of queue) fail(item.repos); // not reached: rate limited or paced

      // Commit each repo whose every gap loaded.
      for (const [repo, { target }] of plans) {
        if (failed.has(rk(repo))) {
          missing.add(rk(repo));
          continue;
        }
        const prev = historyEntries.get(rk(repo));
        const merged = new Map<string, MergedPullRequest>();
        const inTarget = (m: MergedPullRequest) => {
          const at = Date.parse(m.mergedAt);
          return at >= target.from && at <= target.to;
        };
        for (const m of prev?.merged.values() ?? []) if (inTarget(m)) merged.set(m.id, m);
        for (const m of found.get(rk(repo)) ?? []) if (inTarget(m)) merged.set(m.id, m);
        // Search lags merges a little: don't claim the last moments as covered.
        const covered = { from: target.from, to: Math.max(target.from, Math.min(target.to, t - SEARCH_SKEW_MS)) };
        historyEntries.set(rk(repo), { merged, covered, checkedAt: t, usedAt: t });
      }
    } finally {
      for (const r of plans.keys()) if (historyInflight.get(rk(r)) === claim) historyInflight.delete(rk(r));
      done();
    }

    if (busy.length) {
      await Promise.allSettled(busy.map((r) => historyInflight.get(rk(r))));
      if (round === 0) for (const r of await fillHistory(s, client, busy, want, ctx, 1)) missing.add(r);
      else busy.forEach((r) => missing.add(rk(r)));
    }
    return missing;
  }

  /** Merged PRs in `want` for the `repos` this token can see, from the shared cache, filling what's missing. */
  async function getHistory(token: string, repos: RepoSlug[], want: Window): Promise<HistoryPayload> {
    const s = stateFor(token);
    const client = clientFor(token);
    const access = await ensureAccess(s, client, repos, "history");
    const ctx = { errors: [] as string[], deadline: now() + HISTORY_REQUEST_BUDGET_MS, cutShort: false };
    const missing = await fillHistory(s, client, access.visible, want, ctx);

    const t = now();
    const merged: MergedPullRequest[] = [];
    for (const repo of access.visible) {
      const e = historyEntries.get(rk(repo));
      if (!e) continue;
      e.usedAt = t;
      for (const m of e.merged.values()) {
        const at = Date.parse(m.mergedAt);
        if (at >= want.from && at <= want.to) merged.push(m);
      }
    }
    merged.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
    const unchecked = repos.filter((r) => !s.access.has(rk(r)));
    const missingRepos = [...access.visible.filter((r) => missing.has(rk(r))), ...unchecked];
    let retryAt: number | null = null;
    if (missingRepos.length) {
      const paced = s.pacer.waitMs();
      retryAt = backingOff(s) ? s.backoffUntil : ctx.cutShort ? t + Math.max(paced, HISTORY_PACED_RETRY_MS) : t + HISTORY_RETRY_MS;
    }
    return {
      merged,
      missingRepos,
      retryAt: retryAt === null ? null : new Date(retryAt).toISOString(),
      hidden: access.hidden,
      errors: [...new Set(ctx.errors)],
      rateLimit: s.rateLimit,
      rateLimited: backingOff(s),
      resumesAt: resumesAt(s),
      limitedBy: limitedBy(s),
    };
  }

  /** Which of `repos` this token can see (for the shared repo list). */
  async function visibleRepos(token: string, repos: RepoSlug[]) {
    const s = stateFor(token);
    return ensureAccess(s, clientFor(token), repos, "pulls");
  }

  return {
    getPulls,
    getQueues,
    getHistory,
    visibleRepos,
    /** Latest known budget for a token, for tests and diagnostics. */
    rateLimitFor: (token: string) => states.get(hashToken(token))?.rateLimit ?? null,
    size: () => states.size,
  };
}

export type GitHubState = ReturnType<typeof createGitHubState>;

// One instance per server process; kept on globalThis so dev hot reloads don't drop it.
const g = globalThis as { __jetwallGitHubState?: GitHubState };
export const githubState: GitHubState = (g.__jetwallGitHubState ??= createGitHubState());
