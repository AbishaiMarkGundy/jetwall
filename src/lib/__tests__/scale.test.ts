import { describe, expect, it } from "vitest";
import type { GitHubClient } from "../github/fetchers";
import { applyPullChanges, changedPullsSearches, SEARCH_QUERY_MAX, volatilePullIds } from "../github/incremental";
import { pool } from "../pool";
import { isRateLimitLow, mergeRateLimit, pollInterval, type RateLimit } from "../rateLimit";
import { createGitHubState, REPO_TTL_MS } from "../server/githubState";
import type { PullRequest, RepoSlug } from "../types";

const repos = (n: number) => Array.from({ length: n }, (_, i) => `org/repo-${String(i).padStart(3, "0")}` as RepoSlug);
const T0 = Date.parse("2026-12-04T12:00:00Z");

const pr = (id: string, repo: string, extra: Partial<PullRequest> = {}) =>
  ({ id, number: 1, repo, updatedAt: "2026-12-01T00:00:00Z", mergedAt: null, ciState: "SUCCESS", mergeQueueEntry: null, mergeable: "MERGEABLE", ...extra }) as PullRequest;

describe("pool", () => {
  it("never has more than the limit in flight, and keeps results in input order", async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 40 }, (_, i) => i);
    const res = await pool(items, 8, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, (n * 7) % 5));
      inFlight--;
      if (n === 13) throw new Error("thirteen");
      return n * 2;
    });
    expect(peak).toBe(8);
    expect(res.map((r) => (r.status === "fulfilled" ? r.value : "x"))).toEqual(items.map((n) => (n === 13 ? "x" : n * 2)));
    expect(res[13]).toMatchObject({ status: "rejected", reason: new Error("thirteen") });
  });

  it("handles an empty list", async () => {
    expect(await pool([], 8, async () => 1)).toEqual([]);
  });
});

describe("changed-PR searches", () => {
  it("covers every repo once, with each query within GitHub's length limit", () => {
    const all = repos(120);
    const searches = changedPullsSearches(all, T0);
    expect(searches.length).toBeGreaterThan(1);
    expect(searches.length).toBeLessThan(all.length / 5);
    for (const s of searches) {
      expect(s.q.length).toBeLessThanOrEqual(SEARCH_QUERY_MAX);
      expect(s.q).toMatch(/^is:pr updated:>2026-12-04T12:00:00Z( repo:org\/repo-\d{3})+$/);
    }
    expect(searches.flatMap((s) => s.repos)).toEqual(all);
  });
});

describe("incremental merge", () => {
  const snap = { pulls: [pr("a", "o/r"), pr("b", "o/r"), pr("c", "o/r")], merged: [] as PullRequest[] };

  it("updates changed PRs, adds new ones, drops closed ones and moves merged ones", () => {
    const next = applyPullChanges(snap, [
      { id: "a", repo: "o/r" as RepoSlug, state: "OPEN", pr: pr("a", "o/r", { updatedAt: "2026-12-04T00:00:00Z", ciState: "FAILURE" }) },
      { id: "d", repo: "o/r" as RepoSlug, state: "OPEN", pr: pr("d", "o/r", { updatedAt: "2026-12-03T00:00:00Z" }) },
      { id: "b", repo: "o/r" as RepoSlug, state: "CLOSED" },
      { id: "c", repo: "o/r" as RepoSlug, state: "MERGED", pr: pr("c", "o/r", { mergedAt: "2026-12-04T01:00:00Z" }) },
    ]);
    expect(next.pulls.map((p) => p.id)).toEqual(["a", "d"]);
    expect(next.pulls[0].ciState).toBe("FAILURE");
    expect(next.merged.map((p) => p.id)).toEqual(["c"]);
  });

  it("keeps the previous copy of an open PR whose details didn't load", () => {
    expect(applyPullChanges(snap, [{ id: "a", repo: "o/r" as RepoSlug, state: "OPEN" }]).pulls.map((p) => p.id)).toEqual(["a", "b", "c"]);
  });

  it("re-reads PRs whose state moves without bumping updatedAt", () => {
    const s = { pulls: [pr("a", "o/r", { ciState: "PENDING" }), pr("b", "o/r"), pr("c", "o/r", { mergeable: "UNKNOWN" })], merged: [] };
    expect(volatilePullIds(s)).toEqual(["a", "c"]);
  });
});

describe("rate-limit backoff", () => {
  const rl = (remaining: number, resetAt = "2026-12-04T13:00:00Z"): RateLimit => ({ remaining, limit: 5000, resetAt });

  it("polls normally with budget left, stops below 10%, and resumes after reset", () => {
    expect(pollInterval(60_000, null, T0)).toBe(60_000);
    expect(pollInterval(60_000, rl(600), T0)).toBe(60_000);
    expect(isRateLimitLow(rl(499), T0)).toBe(true);
    expect(pollInterval(60_000, rl(499), T0)).toBe(false);
    expect(pollInterval(60_000, rl(499), Date.parse("2026-12-04T13:00:01Z"))).toBe(60_000);
  });

  it("keeps the lowest reading in a window and the newest window across resets", () => {
    expect(mergeRateLimit(rl(900), rl(800))?.remaining).toBe(800);
    expect(mergeRateLimit(rl(10), rl(4999, "2026-12-04T14:00:00Z"))?.remaining).toBe(4999);
    // GitHub's resetAt drifts by a second between responses in one window.
    expect(mergeRateLimit(rl(900), rl(950, "2026-12-04T13:00:01Z"))?.remaining).toBe(900);
  });
});

// --- Server state layer against a fake GitHub ---------------------------------

const rawPr = (id: string, repo: string, extra: Record<string, unknown> = {}) => ({
  id,
  number: Number(id.replace(/\D/g, "")) || 1,
  title: `PR ${id}`,
  url: `https://github.com/${repo}/pull/1`,
  isDraft: false,
  state: "OPEN",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  author: { login: "octocat", avatarUrl: "" },
  headRefName: "feature",
  baseRefName: "main",
  mergeable: "MERGEABLE",
  repository: { nameWithOwner: repo },
  ...extra,
});

function fakeGitHub(opts: { remaining?: number; queueRepos?: string[] } = {}) {
  const calls = { viewer: 0, pulls: [] as string[], queues: [] as string[][], search: [] as string[], details: [] as string[][] };
  // Per repo, the PRs GitHub "has": changed by tests to simulate activity.
  const prs = new Map<string, ReturnType<typeof rawPr>[]>();
  const changed: ReturnType<typeof rawPr>[] = [];
  const failPulls = new Set<string>();
  const rateLimit = () => ({ remaining: opts.remaining ?? 4000, limit: 5000, resetAt: "2026-12-04T13:00:00Z" });
  const client = (async (query: string, vars: Record<string, unknown> = {}) => {
    if ("q" in vars) {
      calls.search.push(String(vars.q));
      const nodes = changed.filter((p) => String(vars.q).includes(`repo:${p.repository.nameWithOwner}`));
      return { search: { issueCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes }, rateLimit: rateLimit() };
    }
    if ("ids" in vars) {
      const ids = vars.ids as string[];
      calls.details.push(ids);
      const all = [...changed, ...[...prs.values()].flat()];
      return { nodes: ids.map((id) => all.find((p) => p.id === id) ?? null), rateLimit: rateLimit() };
    }
    if (!("o0" in vars)) {
      if ("org0" in vars) return {};
      calls.viewer++;
      return { viewer: { login: "me", avatarUrl: "", name: null }, rateLimit: rateLimit() };
    }
    const batch = Object.keys(vars)
      .filter((k) => /^o\d+$/.test(k))
      .map((k) => `${vars[k]}/${vars[`n${k.slice(1)}`]}`);
    if (/mergeQueue\s*\{/.test(query)) {
      calls.queues.push(batch);
      return {
        ...Object.fromEntries(batch.map((r, i) => [`r${i}`, { defaultBranchRef: { name: "main" }, mergeQueue: opts.queueRepos?.includes(r) ? { id: "q", url: "", entries: { nodes: [] } } : null }])),
        rateLimit: rateLimit(),
      };
    }
    calls.pulls.push(batch[0]);
    if (failPulls.has(batch[0])) throw Object.assign(new Error("HTTP 502"), { status: 502 });
    return { r0: { pullRequests: { nodes: prs.get(batch[0]) ?? [] }, merged: { nodes: [] } }, rateLimit: rateLimit() };
  }) as unknown as GitHubClient;
  return { client, calls, prs, changed, failPulls };
}

function harness(opts: Parameters<typeof fakeGitHub>[0] = {}) {
  const gh = fakeGitHub(opts);
  let t = T0;
  const state = createGitHubState({ now: () => t, clientFor: () => gh.client });
  return { ...gh, state, advance: (ms: number) => (t += ms) };
}

describe("server GitHub state", () => {
  it("serves tabs and views from one fetch within the TTL, keyed by token", async () => {
    const h = harness();
    const all = repos(30);
    const [a, b] = await Promise.all([h.state.getPulls("tok-1", all), h.state.getPulls("tok-1", all)]);
    expect(a).toEqual(b);
    await h.state.getPulls("tok-1", all);
    expect(h.calls.pulls).toHaveLength(30);
    expect(h.calls.viewer).toBe(1);
    await h.state.getPulls("tok-2", all);
    expect(h.calls.pulls).toHaveLength(60);
  });

  it("refreshes incrementally: one search per batch of repos, details only for what changed, and closed PRs drop off", async () => {
    const h = harness();
    const all = repos(100);
    h.prs.set(all[0], [rawPr("p1", all[0]), rawPr("p2", all[0])]);
    h.prs.set(all[50], [rawPr("p3", all[50], { mergeable: "UNKNOWN" })]);
    const first = await h.state.getPulls("tok", all);
    expect(first.pulls.map((p) => p.id).sort()).toEqual(["p1", "p2", "p3"]);
    expect(h.calls.pulls).toHaveLength(100);

    // p1 updated, p2 closed, p4 opened in a repo that had none.
    h.changed.push(
      rawPr("p1", all[0], { title: "PR p1 (edited)", updatedAt: "2026-12-04T12:01:00Z" }),
      rawPr("p2", all[0], { state: "CLOSED" }),
      rawPr("p4", all[99], { updatedAt: "2026-12-04T12:01:30Z" }),
    );
    h.advance(REPO_TTL_MS);
    const next = await h.state.getPulls("tok", all);
    expect(h.calls.pulls).toHaveLength(100); // no full refetch
    expect(h.calls.search.length).toBeGreaterThan(0);
    expect(h.calls.search.length).toBeLessThanOrEqual(Math.ceil(all.length / 10));
    expect(h.calls.search.every((q) => q.length <= 256 && q.includes("updated:>2026-12-04T11:58:00Z"))).toBe(true);
    // p3 is re-read because GitHub was still computing its mergeability; closed p2 needs no details.
    expect(h.calls.details).toEqual([["p1", "p4", "p3"]]);
    expect(next.pulls.map((p) => p.id).sort()).toEqual(["p1", "p3", "p4"]);
    expect(next.pulls.find((p) => p.id === "p1")?.title).toBe("PR p1 (edited)");
  });

  it("after a failed periodic full re-fetch, goes back to incremental instead of retrying in full", async () => {
    const h = harness();
    const all = repos(2);
    await h.state.getPulls("tok", all);
    // GitHub now times out on repo 0. Keep polling (an idle half hour would evict the
    // snapshots) past its periodic full re-fetch (due 30-45 min after the last one).
    h.failPulls.add(all[0]);
    const errors: string[][] = [];
    for (let i = 0; i < 5; i++) {
      h.advance(14 * 60_000);
      errors.push((await h.state.getPulls("tok", all)).errors);
    }
    // One failed full attempt, reported once; every other refresh stayed incremental.
    expect(h.calls.pulls.filter((r) => r === all[0])).toHaveLength(2);
    expect(errors.flat()).toEqual([expect.stringContaining(`${all[0]} in time (HTTP 502)`)]);
    expect(h.calls.search.length).toBeGreaterThanOrEqual(3);
  });

  it("a forced refresh skips the TTL", async () => {
    const h = harness();
    await h.state.getPulls("tok", repos(3));
    await h.state.getPulls("tok", repos(3), { force: true });
    expect(h.calls.pulls).toHaveLength(3);
    expect(h.calls.search).toHaveLength(1);
  });

  it("refreshes merge queues only for repos that have one, re-checking the rest rarely", async () => {
    const all = repos(30);
    const h = harness({ queueRepos: [all[3], all[27]] });
    const first = await h.state.getQueues("tok", all);
    expect(h.calls.queues.map((b) => b.length)).toEqual([25, 5]);
    expect(first.queues.filter((q) => q.enabled).map((q) => q.repo)).toEqual([all[3], all[27]]);
    h.advance(60_000);
    const next = await h.state.getQueues("tok", all);
    expect(h.calls.queues.slice(2)).toEqual([[all[3], all[27]]]);
    expect(next.queues).toHaveLength(30);
    h.advance(31 * 60_000);
    await h.state.getQueues("tok", all);
    expect(h.calls.queues.slice(3).flat()).toHaveLength(30);
  });

  it("while the budget is low, answers from cache without calling GitHub unless forced, and reports the budget", async () => {
    const h = harness({ remaining: 100 });
    const first = await h.state.getPulls("tok", repos(5));
    expect(first.rateLimit).toEqual({ remaining: 100, limit: 5000, resetAt: "2026-12-04T13:00:00Z" });
    h.advance(5 * 60_000);
    const calls = h.calls.pulls.length + h.calls.search.length;
    const cached = await h.state.getPulls("tok", repos(5));
    expect(h.calls.pulls.length + h.calls.search.length).toBe(calls);
    expect(cached.pulls).toEqual(first.pulls);
    await h.state.getPulls("tok", repos(5), { force: true });
    expect(h.calls.search).toHaveLength(1);
  });
});
