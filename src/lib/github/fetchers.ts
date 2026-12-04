/* eslint-disable @typescript-eslint/no-explicit-any */
// Server-side GitHub GraphQL access. These run inside route handlers (and the
// cron route) with a token resolved from the session or GITHUB_TOKEN; the token
// never reaches the browser.
import { graphql, GraphqlResponseError } from "@octokit/graphql";
import type {
  HistoryPayload,
  MergedPullRequest,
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
  DEQUEUE_MUTATION,
  CONVERT_TO_DRAFT_MUTATION,
  ENQUEUE_MUTATION,
  READY_FOR_REVIEW_MUTATION,
  TEAM_MEMBERS_QUERY,
  MERGE_MUTATION,
  MERGED_HISTORY_QUERY,
  MY_REPOS_QUERY,
  VIEWER_QUERY,
} from "./queries";
import { MAX_REPOS } from "../config";

// Shared with parseConfig, so a saved workspace never holds more repos than we fetch.
export { MAX_REPOS };
/**
 * Repos per GraphQL request: each repo is an aliased block, so big scopes are
 * split into several requests that run in parallel.
 *
 * Pull requests are fetched one repo per request. Per repo the query can touch
 * about 55,250 nodes (50 PRs, each with 40 review threads x 25 comments plus
 * reviews), and GitHub rejects a query over 500,000 nodes, so at most 9 repos
 * would fit. Busy repos also hit GitHub's ~10s timeout on their own, and a
 * timeout fails its whole request: one repo per request means a slow repo
 * costs only itself. (fetchMergedHistory runs one request per repo the same
 * way; even at MAX_REPOS that stays under GitHub's 100 concurrent requests.)
 */
const REPO_BATCH = 25;
const PULLS_BATCH = 1;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export type GitHubClient = typeof graphql;

export function createGitHubClient(token: string): GitHubClient {
  return graphql.defaults({ headers: { authorization: `token ${token}` } });
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function parseRepos(input: unknown): RepoSlug[] {
  if (!Array.isArray(input)) return [];
  const out = new Set<RepoSlug>();
  for (const r of input) {
    if (typeof r === "string" && REPO_RE.test(r.trim())) out.add(r.trim() as RepoSlug);
  }
  return [...out].slice(0, MAX_REPOS);
}

function repoVars(repos: RepoSlug[]) {
  const vars: Record<string, string> = {};
  repos.forEach((r, i) => {
    const [o, n] = r.split("/");
    vars[`o${i}`] = o;
    vars[`n${i}`] = n;
  });
  return vars;
}

/**
 * Run a batched query and keep whatever data came back: GitHub returns partial
 * data plus errors when e.g. one repo is inaccessible. We surface those errors
 * per-repo instead of failing the whole inbox.
 */
async function partial(client: GitHubClient, query: string, vars: Record<string, unknown>) {
  try {
    return { data: (await client(query, vars)) as any, errors: [] as string[] };
  } catch (err) {
    if (err instanceof GraphqlResponseError) {
      return { data: (err.data ?? {}) as any, errors: err.errors?.map((e) => e.message) ?? [err.message] };
    }
    throw err;
  }
}

export async function fetchViewer(client: GitHubClient, owners: string[]): Promise<Viewer> {
  const { viewer } = (await client(VIEWER_QUERY)) as any;
  const orgs = [...new Set(owners)].slice(0, 15);
  let teams: string[] = [];
  if (orgs.length) {
    const vars: Record<string, string> = { login: viewer.login };
    orgs.forEach((o, i) => (vars[`org${i}`] = o));
    // User-owned repos make `organization` error; partial() keeps the rest.
    const { data } = await partial(client, buildTeamsQuery(orgs.length), vars);
    teams = orgs.flatMap((_, i) => {
      const org = data?.[`t${i}`];
      return org ? (org.teams?.nodes ?? []).map((t: any) => `${org.login}/${t.slug}`) : [];
    });
  }
  return { login: viewer.login, avatarUrl: viewer.avatarUrl, name: viewer.name ?? null, teams };
}

/**
 * Runs a per-repo aliased query in batches of REPO_BATCH, in parallel, through
 * partial(). Returns each repo's block (null if missing) in input order, plus
 * every batch's errors: one failing batch doesn't drop the others.
 */
async function batchedRepoQuery(client: GitHubClient, repos: RepoSlug[], build: (count: number) => string, size = REPO_BATCH) {
  const batches = chunks(repos, size);
  const settled = await Promise.allSettled(batches.map((batch) => partial(client, build(batch.length), repoVars(batch))));
  // A GitHub-side failure (5xx, e.g. a 502 timeout on very large repos) costs only
  // that batch. Auth and network errors, or every batch failing, still throw.
  const statusOf = (e: unknown) => (e as { status?: unknown })?.status;
  const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  const fatal = rejected.find((r) => !(Number(statusOf(r.reason)) >= 500)) ?? (rejected.length === settled.length ? rejected[0] : undefined);
  if (fatal) throw fatal.reason;
  const results = settled.map((r, b) =>
    r.status === "fulfilled"
      ? r.value
      : { data: {} as any, errors: [`GitHub couldn't load ${batches[b].join(", ")} in time (HTTP ${statusOf(r.reason)}). Very busy repos can time out; try refreshing.`] },
  );
  const blocks = results.flatMap(({ data }, b) => batches[b].map((repo, i) => ({ repo, block: (data?.[`r${i}`] ?? null) as any })));
  return { blocks, errors: results.flatMap((r) => r.errors) };
}

export async function fetchScopedPullRequests(client: GitHubClient, repos: RepoSlug[]): Promise<PullsPayload> {
  const viewerP = fetchViewer(client, repos.map((r) => r.split("/")[0]));
  if (!repos.length) return { viewer: await viewerP, pulls: [], recentlyMerged: [], errors: [] };
  const [viewer, { blocks, errors }] = await Promise.all([viewerP, batchedRepoQuery(client, repos, buildPullsQuery, PULLS_BATCH)]);
  const conn = (key: "pullRequests" | "merged") =>
    blocks.flatMap(({ repo, block }) => (block?.[key]?.nodes ?? []).filter(Boolean).map((pr: any) => mapPullRequest(pr, repo)));
  return { viewer, pulls: conn("pullRequests"), recentlyMerged: conn("merged").filter((p: { mergedAt: string | null }) => p.mergedAt), errors };
}

export async function fetchRepoMergeQueues(client: GitHubClient, repos: RepoSlug[]): Promise<QueuesPayload> {
  if (!repos.length) return { queues: [], errors: [] };
  const { blocks, errors } = await batchedRepoQuery(client, repos, buildQueuesQuery);
  const queues = blocks.flatMap(({ repo, block }) => (block ? [mapMergeQueue(block, repo)] : []));
  return { queues, errors };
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
  // One search per repo keeps each result set under GitHub's 1000-hit cap.
  await Promise.all(
    repos.map(async (repo) => {
      let after: string | null = null;
      for (let page = 0; page < maxPages; page++) {
        const { data, errors: errs } = await partial(client, MERGED_HISTORY_QUERY, {
          q: `repo:${repo} is:pr is:merged merged:${iso(from)}..${iso(to)}`,
          after,
        });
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
    }),
  );
  merged.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  return { merged: merged.filter((m) => { const t = Date.parse(m.mergedAt); return t >= from && t <= to; }), errors };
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
