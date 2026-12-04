import { GraphqlResponseError } from "@octokit/graphql";
import { describe, expect, it } from "vitest";
import { parseConfig, parseTeam } from "../config";
import { fetchRepoMergeQueues, fetchScopedPullRequests, parseRepos, type GitHubClient } from "../github/fetchers";
import type { RepoSlug } from "../types";

const repos = (n: number) => Array.from({ length: n }, (_, i) => `org/repo-${String(i).padStart(2, "0")}` as RepoSlug);

const rawPr = (repo: string) => ({
  id: `id-${repo}`,
  number: 1,
  title: `PR in ${repo}`,
  url: `https://github.com/${repo}/pull/1`,
  isDraft: false,
  state: "OPEN",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  author: { login: "octocat", avatarUrl: "" },
  headRefName: "feature",
  baseRefName: "main",
});

/**
 * A fake GraphQL client: answers the viewer and teams queries, and each
 * per-repo batch with one PR (and a default branch) per aliased repo block.
 * `failBatchStartingAt` makes the batch whose first repo matches fail with a
 * GraphQL error and no data, like an inaccessible repo.
 */
function fakeClient(failBatchStartingAt?: string, httpStatus?: number) {
  const repoQueries: string[][] = [];
  const client = (async (query: string, vars: Record<string, string> = {}) => {
    if (!("o0" in vars)) {
      if ("org0" in vars) return {};
      return { viewer: { login: "me", avatarUrl: "", name: null } };
    }
    const batch = Object.keys(vars)
      .filter((k) => /^o\d+$/.test(k))
      .map((k) => `${vars[k]}/${vars[`n${k.slice(1)}`]}`);
    repoQueries.push(batch);
    if (batch[0] === failBatchStartingAt) {
      if (httpStatus) throw Object.assign(new Error(`HTTP ${httpStatus}`), { status: httpStatus });
      throw new GraphqlResponseError({ method: "POST", url: "/graphql" }, {}, { data: {}, errors: [{ message: "boom", type: "FORBIDDEN" }] } as never);
    }
    return Object.fromEntries(
      batch.map((repo, i) => [`r${i}`, { pullRequests: { nodes: [rawPr(repo)] }, merged: { nodes: [] }, defaultBranchRef: { name: "main" }, mergeQueue: null }]),
    );
  }) as unknown as GitHubClient;
  return { client, repoQueries };
}

describe("EMU logins", () => {
  it("keeps Enterprise Managed User logins and still rejects malformed ones", () => {
    const team = parseTeam({ name: "Platform", members: ["ABC123_gme", "octocat", "bad login", "-x", "a/b"] });
    expect(team?.members).toEqual(["ABC123_gme", "octocat"]);
  });
});

describe("many repos", () => {
  it("parses any number of repos: no cap, still validated and de-duplicated", () => {
    const many = repos(300);
    expect(parseRepos([...many, ...many, "not a repo", "a/b/c", 42])).toEqual(many);
    expect(parseConfig({ repos: [...many, many[0], "nope"] }).repos).toEqual(many);
  });

  it("fetches 30 repos' pull requests one repo per request and returns all 30, in repo order", async () => {
    const { client, repoQueries } = fakeClient();
    const res = await fetchScopedPullRequests(client, repos(30));
    // Up to ~55,250 nodes per repo (GitHub caps a query at 500,000), and a slow
    // repo can time out on its own, so each repo gets its own request.
    expect(repoQueries).toEqual(repos(30).map((r) => [r]));
    expect(res.pulls.map((p) => p.repo)).toEqual(repos(30));
    expect(res.errors).toEqual([]);
  });

  it("splits 30 repos into 2 merge-queue queries", async () => {
    const { client, repoQueries } = fakeClient();
    const res = await fetchRepoMergeQueues(client, repos(30));
    expect(repoQueries.map((q) => q.length)).toEqual([25, 5]);
    expect(res.queues.map((q) => q.repo)).toEqual(repos(30));
  });

  it("keeps the other batches' data when one batch errors", async () => {
    const all = repos(30);
    const { client } = fakeClient(all[27]);
    const pulls = await fetchScopedPullRequests(client, all);
    expect(pulls.pulls.map((p) => p.repo)).toEqual(all.filter((_, i) => i !== 27));
    expect(pulls.errors).toEqual(["boom"]);
    const queues = await fetchRepoMergeQueues(fakeClient(all[0]).client, all);
    expect(queues.queues.map((q) => q.repo)).toEqual(all.slice(25));
    expect(queues.errors).toEqual(["boom"]);
  });

  it("keeps the other batches when GitHub times out on one (5xx), but still throws auth errors", async () => {
    const all = repos(30);
    const res = await fetchScopedPullRequests(fakeClient(all[9], 502).client, all);
    expect(res.pulls.map((p) => p.repo)).toEqual(all.filter((_, i) => i !== 9));
    expect(res.errors).toEqual([expect.stringContaining("HTTP 502")]);
    expect(res.errors[0]).toContain(all[9]);
    await expect(fetchScopedPullRequests(fakeClient(all[9], 401).client, all)).rejects.toThrow("HTTP 401");
  });
});
