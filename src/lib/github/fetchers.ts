/* eslint-disable @typescript-eslint/no-explicit-any */
// Server-side GitHub GraphQL access. These run inside route handlers (and the
// cron route) with a token resolved from the session or GITHUB_TOKEN; the token
// never reaches the browser.
import { graphql, GraphqlResponseError } from "@octokit/graphql";
import type {
  HistoryPayload,
  MergedPullRequest,
  PullRequest,
  PullsPayload,
  QueuesPayload,
  RepoSlug,
  Viewer,
} from "../types";
import { mapMergedPullRequest, mapMergeQueue, mapPullRequest } from "./mappers";
import {
  buildPullsQuery,
  buildQueuesQuery,
  buildTeamsQuery,
  buildAccessQuery,
  CHANGED_PULLS_QUERY,
  PULL_DETAILS_QUERY,
  DEQUEUE_MUTATION,
  CONVERT_TO_DRAFT_MUTATION,
  ENQUEUE_MUTATION,
  READY_FOR_REVIEW_MUTATION,
  TEAM_MEMBERS_QUERY,
  MERGE_MUTATION,
  MERGED_HISTORY_QUERY,
  MY_REPOS_QUERY,
  PULL_STATES_QUERY,
  VIEWER_QUERY,
} from "./queries";
import { GITHUB_CONCURRENCY, pool } from "../pool";
import { mergeRateLimit, readRateLimit, type RateLimit } from "../rateLimit";
import type { PullChange, PullState } from "./incremental";
import { changedPullsSearches } from "./incremental";
import { historyQuery, splitSearch, type Pacer, type Window as HistoryWindow } from "./history";

/**
 * Per-repo work runs through a pool of GITHUB_CONCURRENCY requests, so large
 * workspaces (100+ repos) never burst past GitHub's secondary rate limits.
 *
 * Pull requests are fetched one repo per request. Per repo the query can touch
 * about 55,250 nodes (50 PRs, each with 40 review threads x 25 comments plus
 * reviews), GitHub rejects a query over 500,000 nodes, and busy repos can hit
 * GitHub's ~10s timeout on their own: one repo per request means a slow repo
 * costs only itself. Merge queues are a light query, so 25 repos share one.
 */
const QUEUE_BATCH = 25;
/** Changed PRs per details request (each PR can touch ~1,100 nodes). */
const DETAILS_BATCH = 10;
/** Pages (100 PRs each) per changed-PRs search before those repos fall back to a full fetch. */
const SEARCH_PAGES = 5;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export type GitHubClient = typeof graphql;

export function createGitHubClient(token: string): GitHubClient {
  return graphql.defaults({ headers: { authorization: `token ${token}` } });
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Valid, de-duplicated `owner/name` slugs. No cap: cost is bounded by pooling and incremental refreshes. */
export function parseRepos(input: unknown): RepoSlug[] {
  if (!Array.isArray(input)) return [];
  const out = new Set<RepoSlug>();
  for (const r of input) {
    if (typeof r === "string" && REPO_RE.test(r.trim())) out.add(r.trim() as RepoSlug);
  }
  return [...out];
}

function repoVars(repos: readonly RepoSlug[]) {
  const vars: Record<string, string> = {};
  repos.forEach((r, i) => {
    const [o, n] = r.split("/");
    vars[`o${i}`] = o;
    vars[`n${i}`] = n;
  });
  return vars;
}

/**
 * GitHub refused the request for rate-limit reasons: the primary hourly budget
 * (GraphQL `RATE_LIMITED`) or a secondary/per-minute limit (HTTP 403/429). Callers
 * should back off rather than retry. `retryAfterMs` comes from `retry-after`;
 * `resetAt` (epoch ms) from `x-ratelimit-reset` or the query's `rateLimit`.
 */
export class RateLimitedError extends Error {
  constructor(
    message: string,
    public retryAfterMs: number | null,
    public resetAt: number | null,
  ) {
    super(message);
    this.name = "RateLimitedError";
  }
}

const RATE_LIMIT_RE = /rate limit/i;

function header(headers: unknown, name: string): string | null {
  const v = (headers as Record<string, unknown> | undefined)?.[name];
  return v === undefined || v === null ? null : String(v);
}

function rateLimitedFrom(err: unknown, headers: unknown, data: unknown): RateLimitedError {
  const retryAfter = Number(header(headers, "retry-after"));
  const reset = Number(header(headers, "x-ratelimit-reset"));
  const fromQuery = readRateLimit(data);
  const resetAt =
    header(headers, "x-ratelimit-remaining") === "0" && reset > 0 ? reset * 1000 : fromQuery && fromQuery.remaining === 0 ? Date.parse(fromQuery.resetAt) : null;
  const message = err instanceof Error ? err.message : String(err);
  return new RateLimitedError(message, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null, Number.isFinite(resetAt) ? resetAt : null);
}

/** The rate-limit error hidden in a GraphQL or HTTP failure, if that's what it is. */
export function asRateLimited(err: unknown): RateLimitedError | null {
  if (err instanceof RateLimitedError) return err;
  if (err instanceof GraphqlResponseError) {
    const limited = err.errors?.some((e) => (e as { type?: string }).type === "RATE_LIMITED" || RATE_LIMIT_RE.test(e.message));
    return limited ? rateLimitedFrom(err, err.headers, err.data) : null;
  }
  const status = Number(statusOf(err));
  if (status !== 403 && status !== 429) return null;
  const headers = (err as { response?: { headers?: unknown } }).response?.headers;
  const message = err instanceof Error ? err.message : "";
  if (status === 429 || header(headers, "retry-after") || header(headers, "x-ratelimit-remaining") === "0" || RATE_LIMIT_RE.test(message)) {
    return rateLimitedFrom(err, headers, (err as { response?: { data?: unknown } }).response?.data);
  }
  return null;
}

/**
 * Run a query and keep whatever data came back: GitHub returns partial data plus
 * errors when e.g. one repo is inaccessible. We surface those errors per repo
 * instead of failing the whole inbox. Also reads the token's rate-limit budget.
 * Rate-limit refusals throw RateLimitedError.
 */
async function partial(client: GitHubClient, query: string, vars: Record<string, unknown>) {
  let data: any;
  let errors: string[] = [];
  try {
    data = await client(query, vars);
  } catch (err) {
    const limited = asRateLimited(err);
    if (limited) throw limited;
    if (!(err instanceof GraphqlResponseError)) throw err;
    data = err.data ?? {};
    errors = err.errors?.map((e) => e.message) ?? [err.message];
  }
  return { data, errors, rateLimit: readRateLimit(data) };
}

function statusOf(e: unknown) {
  return (e as { status?: unknown })?.status;
}

/**
 * Runs per-item GitHub calls through the pool. A GitHub-side failure (5xx, e.g. a
 * 502 timeout on a very busy repo) costs only that item and is reported in
 * `errors`. A rate-limit refusal stops the run: items not yet started are skipped,
 * and it's returned as `rateLimited` (with `limitedAt[i]` marking the items it
 * cost) so callers can back off. Anything else (auth, network) still throws.
 */
async function pooled<T, R>(items: readonly T[], fn: (item: T) => Promise<R>, describe: (item: T) => string) {
  let rateLimited: RateLimitedError | null = null;
  const settled = await pool(items, GITHUB_CONCURRENCY, async (item) => {
    if (rateLimited) throw rateLimited;
    try {
      return await fn(item);
    } catch (err) {
      const limited = asRateLimited(err);
      if (limited) throw (rateLimited ??= limited);
      throw err;
    }
  });
  const limitedAt = settled.map((r) => r.status === "rejected" && r.reason instanceof RateLimitedError);
  const fatal = settled.find((r, i): r is PromiseRejectedResult => r.status === "rejected" && !limitedAt[i] && !(Number(statusOf(r.reason)) >= 500));
  if (fatal) throw fatal.reason;
  const errorsAt = settled.map((r, i) =>
    r.status === "rejected" && !limitedAt[i]
      ? `GitHub couldn't load ${describe(items[i])} in time (HTTP ${statusOf(r.reason)}). Very busy repos can time out; try refreshing.`
      : null,
  );
  return {
    values: settled.map((r) => (r.status === "fulfilled" ? r.value : null)),
    errorsAt,
    errors: errorsAt.filter((e): e is string => e !== null),
    limitedAt,
    rateLimited: rateLimited as RateLimitedError | null,
  };
}

/** Matches GitHub's canonical `nameWithOwner` back to the slug the user configured. */
function repoLookup(repos: readonly RepoSlug[]) {
  const byLower = new Map(repos.map((r) => [r.toLowerCase(), r]));
  return (nameWithOwner: unknown): RepoSlug | null => (typeof nameWithOwner === "string" ? (byLower.get(nameWithOwner.toLowerCase()) ?? null) : null);
}

export async function fetchViewer(client: GitHubClient, owners: string[]): Promise<Viewer & { rateLimit: RateLimit | null }> {
  const { data: me, rateLimit } = await partial(client, VIEWER_QUERY, {});
  const viewer = me?.viewer;
  if (!viewer) throw new ViewerUnavailableError("GitHub didn't return the signed-in user");
  const orgs = [...new Set(owners)].slice(0, 15);
  let teams: string[] = [];
  let rl = rateLimit;
  if (orgs.length) {
    const vars: Record<string, string> = { login: viewer.login };
    orgs.forEach((o, i) => (vars[`org${i}`] = o));
    // User-owned repos make `organization` error; partial() keeps the rest.
    const res = await partial(client, buildTeamsQuery(orgs.length), vars);
    rl = mergeRateLimit(rl, res.rateLimit);
    teams = orgs.flatMap((_, i) => {
      const org = res.data?.[`t${i}`];
      return org ? (org.teams?.nodes ?? []).map((t: any) => `${org.login}/${t.slug}`) : [];
    });
  }
  return { login: viewer.login, avatarUrl: viewer.avatarUrl, name: viewer.name ?? null, teams, rateLimit: rl };
}

export interface RepoPulls {
  pulls: PullRequest[];
  merged: PullRequest[];
}

/**
 * Full fetch: each repo's open and recently merged PRs, one repo per request,
 * pooled. `byRepo[i]` is null when repo i didn't load; `errorsByRepo[i]` says why.
 */
export async function fetchRepoPulls(client: GitHubClient, repos: readonly RepoSlug[]) {
  let rateLimit: RateLimit | null = null;
  const graphErrors: string[][] = repos.map(() => []);
  const { values, errorsAt, limitedAt, rateLimited } = await pooled(
    repos.map((repo, i) => ({ repo, i })),
    async ({ repo, i }) => {
      const r = await partial(client, buildPullsQuery(1), repoVars([repo]));
      rateLimit = mergeRateLimit(rateLimit, r.rateLimit);
      graphErrors[i].push(...r.errors);
      const block = r.data?.r0;
      if (!block) return null;
      const map = (key: "pullRequests" | "merged") => (block[key]?.nodes ?? []).filter(Boolean).map((pr: any) => mapPullRequest(pr, repo));
      return { pulls: map("pullRequests"), merged: map("merged").filter((p: PullRequest) => p.mergedAt) } satisfies RepoPulls;
    },
    ({ repo }) => repo,
  );
  const errorsByRepo = graphErrors.map((errs, i) => (errorsAt[i] ? [...errs, errorsAt[i]] : errs));
  return { byRepo: values, errorsByRepo, errors: errorsByRepo.flat(), limitedAt, rateLimited, rateLimit: rateLimit as RateLimit | null };
}

/** One-shot fetch (cron nudges, digests): no cache. A viewer failure doesn't drop the PRs. */
export async function fetchScopedPullRequests(client: GitHubClient, repos: RepoSlug[]): Promise<PullsPayload> {
  const [viewerRes, res] = await Promise.all([
    fetchViewer(client, repos.map((r) => r.split("/")[0])).then(
      (v) => ({ ok: true as const, v }),
      (err: unknown) => ({ ok: false as const, err }),
    ),
    repos.length
      ? fetchRepoPulls(client, repos)
      : Promise.resolve({ byRepo: [], errorsByRepo: [], errors: [], limitedAt: [], rateLimited: null, rateLimit: null }),
  ]);
  const errors = [...res.errors];
  if (res.rateLimited) errors.push(`GitHub rate limit hit; some repos weren't loaded. ${res.rateLimited.message}`);
  let viewer: Viewer | null = null;
  let rateLimit = res.rateLimit;
  if (viewerRes.ok) {
    const { rateLimit: viewerRate, ...v } = viewerRes.v;
    viewer = v;
    rateLimit = mergeRateLimit(viewerRate, rateLimit);
  } else {
    if (!asRateLimited(viewerRes.err) && !(viewerRes.err instanceof ViewerUnavailableError)) throw viewerRes.err;
    errors.push(viewerError(viewerRes.err));
  }
  return {
    viewer,
    pulls: res.byRepo.flatMap((r) => r?.pulls ?? []),
    recentlyMerged: res.byRepo.flatMap((r) => r?.merged ?? []),
    errors,
    rateLimit,
    rateLimited: !!res.rateLimited || !!asRateLimited(viewerRes.ok ? null : viewerRes.err),
  };
}

/** GitHub answered without the signed-in user (e.g. a partial response). */
export class ViewerUnavailableError extends Error {}

/** The `errors` entry for a viewer that couldn't be loaded. */
export function viewerError(err: unknown): string {
  return `Couldn't load your GitHub profile (${err instanceof Error ? err.message : String(err)}). "Mine" and nudge suggestions are unavailable until it loads.`;
}

export async function fetchRepoMergeQueues(client: GitHubClient, repos: RepoSlug[]): Promise<QueuesPayload & { rateLimitedError?: RateLimitedError | null }> {
  if (!repos.length) return { queues: [], errors: [], rateLimit: null };
  let rateLimit: RateLimit | null = null;
  const errors: string[] = [];
  const batches = chunks(repos, QUEUE_BATCH);
  const { values, errors: failed, rateLimited } = await pooled(
    batches,
    async (batch) => {
      const r = await partial(client, buildQueuesQuery(batch.length), repoVars(batch));
      rateLimit = mergeRateLimit(rateLimit, r.rateLimit);
      errors.push(...r.errors);
      return batch.flatMap((repo, i) => (r.data?.[`r${i}`] ? [mapMergeQueue(r.data[`r${i}`], repo)] : []));
    },
    (batch) => batch.join(", "),
  );
  return { queues: values.flatMap((v) => v ?? []), errors: [...errors, ...failed], rateLimit, rateLimited: !!rateLimited, rateLimitedError: rateLimited };
}

/**
 * Incremental refresh, step 1: PRs in `repos` updated after `since`, open or not,
 * via as few search queries as GitHub's length limit allows. Repos whose search
 * failed, or matched more PRs than SEARCH_PAGES pages, are listed in `needFull`.
 */
export async function searchChangedPulls(client: GitHubClient, repos: readonly RepoSlug[], since: number) {
  let rateLimit: RateLimit | null = null;
  const errors: string[] = [];
  const needFull = new Set<RepoSlug>();
  const toRepo = repoLookup(repos);
  const searches = changedPullsSearches(repos, since);
  const { values, limitedAt, rateLimited } = await pooled(
    searches,
    async ({ q, repos: group }) => {
      const found: PullChange[] = [];
      let after: string | null = null;
      for (let page = 0; page < SEARCH_PAGES; page++) {
        const r = await partial(client, CHANGED_PULLS_QUERY, { q, after });
        rateLimit = mergeRateLimit(rateLimit, r.rateLimit);
        const search = r.data?.search;
        if (!search) {
          errors.push(...r.errors);
          group.forEach((repo) => needFull.add(repo));
          return found;
        }
        for (const n of search.nodes ?? []) {
          const repo = toRepo(n?.repository?.nameWithOwner);
          if (repo && typeof n.id === "string") found.push({ id: n.id, repo, state: n.state as PullState });
        }
        if (!search.pageInfo?.hasNextPage) return found;
        after = search.pageInfo.endCursor;
      }
      group.forEach((repo) => needFull.add(repo)); // too many changes: cheaper to refetch
      return found;
    },
    ({ repos: group }) => group.join(", "),
  );
  // Repos whose search was cut short by a rate limit weren't checked: neither changed nor needing a full fetch.
  const unchecked = new Set<RepoSlug>(searches.flatMap((x, i) => (limitedAt[i] ? x.repos : [])));
  values.forEach((v, i) => v === null && !limitedAt[i] && searches[i].repos.forEach((repo) => needFull.add(repo)));
  return { changes: values.flatMap((v) => v ?? []), needFull, unchecked, errors, rateLimited, rateLimit: rateLimit as RateLimit | null };
}

/** Incremental refresh, step 2: full details for specific PRs, DETAILS_BATCH per request. */
export async function fetchPullDetails(client: GitHubClient, ids: readonly string[], repos: readonly RepoSlug[]) {
  let rateLimit: RateLimit | null = null;
  const errors: string[] = [];
  const toRepo = repoLookup(repos);
  const details = new Map<string, PullChange>();
  const { errors: failed, rateLimited } = await pooled(
    chunks(ids, DETAILS_BATCH),
    async (batch) => {
      const r = await partial(client, PULL_DETAILS_QUERY, { ids: batch });
      rateLimit = mergeRateLimit(rateLimit, r.rateLimit);
      errors.push(...r.errors);
      for (const n of r.data?.nodes ?? []) {
        const repo = toRepo(n?.repository?.nameWithOwner);
        if (!repo || typeof n.id !== "string") continue;
        details.set(n.id, { id: n.id, repo, state: n.state as PullState, pr: mapPullRequest(n, repo) });
      }
    },
    (batch) => `${batch.length} pull requests`,
  );
  return { details, errors: [...errors, ...failed], rateLimited, rateLimit: rateLimit as RateLimit | null };
}

export async function fetchMergedHistory(
  client: GitHubClient,
  repos: RepoSlug[],
  range: number | { from: number; to: number },
  maxPages = 4,
): Promise<HistoryPayload> {
  const { from, to } = typeof range === "number" ? { from: Date.now() - range * 86_400_000, to: Date.now() } : range;
  const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
  const errors: string[] = [];
  const merged: MergedPullRequest[] = [];
  let rateLimit: RateLimit | null = null;
  // One search per repo keeps each result set under GitHub's 1000-hit cap.
  const { errors: failed, rateLimited } = await pooled(
    repos,
    async (repo) => {
      let after: string | null = null;
      for (let page = 0; page < maxPages; page++) {
        const { data, errors: errs, rateLimit: rl } = await partial(client, MERGED_HISTORY_QUERY, {
          q: `repo:${repo} is:pr is:merged merged:${iso(from)}..${iso(to)}`,
          after,
        });
        rateLimit = mergeRateLimit(rateLimit, rl);
        errors.push(...errs.map((e) => `${repo}: ${e}`));
        const search = data?.search;
        if (!search) break;
        for (const n of search.nodes ?? []) {
          const m = mapMergedPullRequest(n);
          if (m) merged.push(m);
        }
        if (!search.pageInfo?.hasNextPage) break;
        after = search.pageInfo.endCursor;
      }
    },
    (repo) => repo,
  );
  merged.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  return { merged: merged.filter((m) => { const t = Date.parse(m.mergedAt); return t >= from && t <= to; }), errors: [...errors, ...failed, ...(rateLimited ? ["GitHub rate limit hit; history is incomplete. Try again in a few minutes."] : [])], rateLimit, rateLimited: !!rateLimited };
}

/**
 * One merged-history search (many repos, one window), every page, each page through
 * `pacer`. If the first page shows the search nearing GitHub's 1000-result cap, it
 * stops and returns `split` (the parts to search instead). Rate-limit refusals throw
 * RateLimitedError; GitHub-side errors (no `search` back) return `ok: false`.
 */
export async function searchMergedBatch(
  client: GitHubClient,
  pacer: Pacer,
  repos: readonly RepoSlug[],
  window: HistoryWindow,
): Promise<{ ok: boolean; merged: MergedPullRequest[]; split: { repos: RepoSlug[]; window: HistoryWindow }[] | null; errors: string[]; rateLimit: RateLimit | null }> {
  const toRepo = repoLookup(repos);
  const q = historyQuery(repos, window);
  const merged: MergedPullRequest[] = [];
  const errors: string[] = [];
  let rateLimit: RateLimit | null = null;
  let after: string | null = null;
  for (let page = 0; ; page++) {
    const r = await pacer.run(() => partial(client, MERGED_HISTORY_QUERY, { q, after }));
    rateLimit = mergeRateLimit(rateLimit, r.rateLimit);
    const search = r.data?.search;
    if (!search) return { ok: false, merged, split: null, errors: r.errors.length ? r.errors : [`GitHub didn't answer the merged-PR search for ${repos.join(", ")}`], rateLimit };
    errors.push(...r.errors);
    if (page === 0) {
      const split = splitSearch(repos, window, Number(search.issueCount) || 0);
      if (split) return { ok: true, merged: [], split, errors, rateLimit };
    }
    for (const n of search.nodes ?? []) {
      const m = mapMergedPullRequest(n);
      const repo = m && toRepo(m.repo);
      if (m && repo) merged.push({ ...m, repo });
    }
    if (!search.pageInfo?.hasNextPage) return { ok: true, merged, split: null, errors, rateLimit };
    after = search.pageInfo.endCursor;
  }
}

/** Repos per access-check query (each costs one node). */
const ACCESS_BATCH = 100;

/**
 * Which repos this token can see. `canonical` maps each checked repo to GitHub's
 * canonical `owner/name`, or null when the token can't see it (NOT_FOUND, or an
 * org's SAML enforcement). Repos whose check failed for other reasons are left out.
 */
export async function fetchRepoAccess(client: GitHubClient, repos: readonly RepoSlug[]) {
  let rateLimit: RateLimit | null = null;
  const batches = chunks(repos, ACCESS_BATCH);
  const { values, rateLimited } = await pooled(
    batches,
    async (batch) => {
      let data: any;
      let errs: { path?: unknown[]; type?: string }[] = [];
      try {
        data = await client(buildAccessQuery(batch.length), repoVars(batch));
      } catch (err) {
        const limited = asRateLimited(err);
        if (limited) throw limited;
        if (!(err instanceof GraphqlResponseError)) throw err;
        data = err.data ?? {};
        errs = (err.errors ?? []) as typeof errs;
      }
      rateLimit = mergeRateLimit(rateLimit, readRateLimit(data));
      return batch.map((_, i): RepoSlug | null | undefined => {
        const name = data?.[`r${i}`]?.nameWithOwner;
        if (typeof name === "string") return name as RepoSlug;
        const e = errs.find((x) => x.path?.[0] === `r${i}`);
        return e && (e.type === "NOT_FOUND" || e.type === "FORBIDDEN") ? null : undefined;
      });
    },
    (batch) => `access to ${batch.length} repos`,
  );
  const canonical = new Map<RepoSlug, RepoSlug | null>();
  batches.forEach((batch, j) => batch.forEach((repo, i) => values[j]?.[i] !== undefined && canonical.set(repo, values[j]![i]!)));
  return { canonical, rateLimited, rateLimit: rateLimit as RateLimit | null };
}

export type QueueAction = "enqueue" | "dequeue" | "merge" | "ready_for_review" | "convert_to_draft";
export type MergeMethod = "SQUASH" | "MERGE" | "REBASE";

export async function runQueueAction(
  client: GitHubClient,
  action: QueueAction,
  pullRequestId: string,
  mergeMethod: MergeMethod = "SQUASH",
) {
  switch (action) {
    case "enqueue":
      return client(ENQUEUE_MUTATION, { id: pullRequestId });
    case "dequeue":
      return client(DEQUEUE_MUTATION, { id: pullRequestId });
    case "merge":
      return client(MERGE_MUTATION, { id: pullRequestId, method: mergeMethod });
    case "ready_for_review":
      return client(READY_FOR_REVIEW_MUTATION, { id: pullRequestId });
    case "convert_to_draft":
      return client(CONVERT_TO_DRAFT_MUTATION, { id: pullRequestId });
  }
}

export async function fetchTeamMembers(client: GitHubClient, githubTeam: string): Promise<string[]> {
  const [org, slug] = githubTeam.split("/");
  const data = (await client(TEAM_MEMBERS_QUERY, { org, slug })) as any;
  const team = data?.organization?.team;
  if (!team) throw new Error(`Team ${githubTeam} not found or not visible to this token (needs read:org)`);
  return (team.members?.nodes ?? []).map((n: any) => n.login as string);
}

/** The signed-in user's own repos, most involved first (capped at `limit`). */
export async function fetchMyRepos(client: GitHubClient, limit = 25): Promise<RepoSlug[]> {
  const data = (await client(MY_REPOS_QUERY)) as any;
  const score = new Map<string, number>();
  const bump = (name: string | undefined, by: number) => name && score.set(name, (score.get(name) ?? 0) + by);
  for (const n of data?.reviewRequested?.nodes ?? []) bump(n?.repository?.nameWithOwner, 3);
  for (const n of data?.involved?.nodes ?? []) bump(n?.repository?.nameWithOwner, 2);
  const contributed = (data?.viewer?.repositoriesContributedTo?.nodes ?? []).filter((n: any) => n && !n.isArchived);
  contributed.forEach((n: any, i: number) => bump(n.nameWithOwner, 1 + (contributed.length - i) / contributed.length));
  return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([r]) => r as RepoSlug);
}

export interface PullStatus {
  id: string;
  number: number;
  title: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  author: string;
  repo: string;
  queuePosition: number | null;
}

/** State of PRs by node id (up to 100 per request). Ids GitHub can't resolve for this token are left out. */
export async function fetchPullStates(client: GitHubClient, ids: readonly string[]): Promise<PullStatus[]> {
  const out: PullStatus[] = [];
  for (const batch of chunks([...new Set(ids)], 100)) {
    let data: any;
    try {
      data = await client(PULL_STATES_QUERY, { ids: batch });
    } catch (err) {
      // Unknown ids fail the whole query with NOT_FOUND but still return the rest.
      if (err instanceof GraphqlResponseError && err.data) data = err.data;
      else throw err;
    }
    for (const n of data?.nodes ?? []) {
      if (!n?.id || typeof n.number !== "number") continue;
      out.push({
        id: n.id,
        number: n.number,
        title: n.title ?? "",
        state: n.state === "MERGED" || n.state === "CLOSED" ? n.state : "OPEN",
        author: n.author?.login ?? "ghost",
        repo: n.repository?.nameWithOwner ?? "",
        queuePosition: typeof n.mergeQueueEntry?.position === "number" ? n.mergeQueueEntry.position : null,
      });
    }
  }
  return out;
}
