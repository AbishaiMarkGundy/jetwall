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
  return [...out].slice(0, 25);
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

export async function fetchScopedPullRequests(client: GitHubClient, repos: RepoSlug[]): Promise<PullsPayload> {
  const viewerP = fetchViewer(client, repos.map((r) => r.split("/")[0]));
  if (!repos.length) return { viewer: await viewerP, pulls: [], recentlyMerged: [], errors: [] };
  const [viewer, { data, errors }] = await Promise.all([
    viewerP,
    partial(client, buildPullsQuery(repos.length), repoVars(repos)),
  ]);
  const conn = (key: "pullRequests" | "merged") =>
    repos.flatMap((repo, i) => {
      const r = data?.[`r${i}`];
      if (!r) return [];
      return (r[key]?.nodes ?? []).filter(Boolean).map((pr: any) => mapPullRequest(pr, repo));
    });
  return { viewer, pulls: conn("pullRequests"), recentlyMerged: conn("merged").filter((p: { mergedAt: string | null }) => p.mergedAt), errors };
}

export async function fetchRepoMergeQueues(client: GitHubClient, repos: RepoSlug[]): Promise<QueuesPayload> {
  if (!repos.length) return { queues: [], errors: [] };
  const { data, errors } = await partial(client, buildQueuesQuery(repos.length), repoVars(repos));
  const queues = repos.flatMap((repo, i) => (data?.[`r${i}`] ? [mapMergeQueue(data[`r${i}`], repo)] : []));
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
