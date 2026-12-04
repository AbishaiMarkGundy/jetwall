import { GraphqlResponseError } from "@octokit/graphql";
import { describe, expect, it } from "vitest";
import { asRateLimited, type GitHubClient } from "../github/fetchers";
import { applyPullChanges, changedPullsSearches, SEARCH_QUERY_MAX, volatilePullIds } from "../github/incremental";
import { pool } from "../pool";
import { isRateLimitLow, mergeRateLimit, pollInterval, type RateLimit } from "../rateLimit";
import { createGitHubState, FULL_FETCHES_PER_MINUTE, MIN_BACKOFF_MS, REPO_TTL_MS } from "../server/githubState";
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
  const calls = { total: 0, access: 0, viewer: 0, pulls: [] as string[], queues: [] as string[][], search: [] as string[], details: [] as string[][] };
  // Per repo, the PRs GitHub "has": changed by tests to simulate activity.
  const prs = new Map<string, ReturnType<typeof rawPr>[]>();
  const changed: ReturnType<typeof rawPr>[] = [];
  const failPulls = new Set<string>();
  /** token → repos that token can't see (private repos of someone else's org). */
  const noAccess = new Map<string, Set<string>>();
  /**
   * `viewer`: "partial" answers without the user; "rate-limited" refuses like GitHub's GraphQL RATE_LIMITED.
   * `everything`: every call is refused, as GraphQL RATE_LIMITED or as a 403 secondary limit.
   */
  const fail: { viewer?: "partial" | "rate-limited" | null; everything?: "rate-limited" | "secondary" | null; retryAfter?: number } = {};
  const graphqlRateLimited = () =>
    new GraphqlResponseError({ method: "POST", url: "/graphql" }, { "retry-after": String(fail.retryAfter ?? 120) }, {
      data: null,
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user ID 1." }],
    } as never);
  const rateLimit = () => ({ remaining: opts.remaining ?? 4000, limit: 5000, resetAt: "2026-12-04T13:00:00Z" });
  const clientFor = (token: string) => (async (query: string, vars: Record<string, unknown> = {}) => {
    calls.total++;
    if (fail.everything === "rate-limited") throw graphqlRateLimited();
    if (fail.everything === "secondary") {
      throw Object.assign(new Error("You have exceeded a secondary rate limit. Please wait a few minutes before you try again."), {
        status: 403,
        response: { headers: { "retry-after": String(fail.retryAfter ?? 120) }, data: {} },
      });
    }
    if (/RepoAccess/.test(query)) {
      calls.access++;
      const batch = Object.keys(vars)
        .filter((k) => /^o\d+$/.test(k))
        .map((k) => `${vars[k]}/${vars[`n${k.slice(1)}`]}`);
      const denied = batch.flatMap((r, i) => (noAccess.get(token)?.has(r) ? [i] : []));
      const data = { ...Object.fromEntries(batch.map((r, i) => [`r${i}`, denied.includes(i) ? null : { nameWithOwner: r }])), rateLimit: rateLimit() };
      if (!denied.length) return data;
      throw new GraphqlResponseError({ method: "POST", url: "/graphql" }, {}, {
        data,
        errors: denied.map((i) => ({ type: "NOT_FOUND", path: [`r${i}`], message: `Could not resolve to a Repository with the name '${batch[i]}'.` })),
      } as never);
    }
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
      if (fail.viewer === "rate-limited") throw graphqlRateLimited();
      if (fail.viewer === "partial") return { rateLimit: rateLimit() };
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
  return { client: clientFor("default"), clientFor, calls, prs, changed, failPulls, fail, noAccess };
}

/** `fullFetchesPerMinute` defaults high here so tests about other behavior can load many repos at once. */
function harness(opts: Parameters<typeof fakeGitHub>[0] & { fullFetchesPerMinute?: number } = {}) {
  const gh = fakeGitHub(opts);
  let t = T0;
  const state = createGitHubState({ now: () => t, clientFor: gh.clientFor, fullFetchesPerMinute: opts.fullFetchesPerMinute ?? 1000 });
  return { ...gh, state, advance: (ms: number) => (t += ms) };
}

describe("server GitHub state", () => {
  it("serves tabs, views and other users from one fetch within the TTL", async () => {
    const h = harness();
    const all = repos(30);
    const [a, b] = await Promise.all([h.state.getPulls("tok-1", all), h.state.getPulls("tok-1", all)]);
    expect(a).toEqual(b);
    await h.state.getPulls("tok-1", all);
    expect(h.calls.pulls).toHaveLength(30);
    expect(h.calls.viewer).toBe(1);
    // A second user watching the same repos: only their own access check and viewer, no repo fetches.
    const other = await h.state.getPulls("tok-2", all);
    expect(h.calls.pulls).toHaveLength(30);
    expect(other.pending).toBe(0);
  });

  it("a user who joins later sees repos someone else onboarded without fetching them again", async () => {
    const h = harness({ fullFetchesPerMinute: FULL_FETCHES_PER_MINUTE });
    const all = repos(100);
    h.prs.set(all[42], [rawPr("p42", all[42])]);
    for (let i = 0; i < 10; i++) {
      if (!(await h.state.getPulls("alice", all)).pending) break;
      h.advance(60_000);
    }
    expect(h.calls.pulls).toHaveLength(100);
    const bob = await h.state.getPulls("bob", all);
    expect(bob.pending).toBe(0);
    expect(bob.pulls.map((p) => p.id)).toEqual(["p42"]);
    expect(h.calls.pulls).toHaveLength(100);
  });

  it("never serves a shared repo to a user whose token can't see it", async () => {
    const h = harness();
    const all = repos(3);
    h.prs.set(all[1], [rawPr("secret", all[1])]);
    await h.state.getPulls("alice", all);
    h.noAccess.set("bob", new Set([all[1]]));
    const bob = await h.state.getPulls("bob", all);
    expect(bob.pulls).toEqual([]);
    expect(bob.hidden).toBe(1);
    expect(bob.pending).toBe(0);
    const visible = await h.state.visibleRepos("bob", all);
    expect(visible.visible).toEqual([all[0], all[2]]);
    const queues = await h.state.getQueues("bob", all);
    expect(queues.queues.map((q) => q.repo)).toEqual([all[0], all[2]]);
  });

  it("concurrent users refreshing the same repos fetch each repo once", async () => {
    const h = harness();
    const all = repos(10);
    await Promise.all([h.state.getPulls("alice", all), h.state.getPulls("bob", all), h.state.getPulls("carol", all)]);
    expect(h.calls.pulls).toHaveLength(10);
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

  it("a viewer failure still returns the repo data, with the last viewer or null", async () => {
    const h = harness();
    const all = repos(3);
    h.prs.set(all[1], [rawPr("p1", all[1])]);
    h.fail.viewer = "partial";
    const cold = await h.state.getPulls("tok", all);
    expect(cold.viewer).toBeNull();
    expect(cold.pulls.map((p) => p.id)).toEqual(["p1"]);
    expect(cold.errors).toEqual([expect.stringContaining("Couldn't load your GitHub profile")]);

    h.fail.viewer = null;
    h.advance(REPO_TTL_MS);
    expect((await h.state.getPulls("tok", all)).viewer?.login).toBe("me");

    // Long past the viewer TTL, GitHub fails again: the last viewer is reused, quietly.
    h.fail.viewer = "partial";
    h.advance(10 * 60_000);
    const later = await h.state.getPulls("tok", all);
    expect(later.viewer?.login).toBe("me");
    expect(later.errors).toEqual([]);
  });

  it.each(["rate-limited", "secondary"] as const)("backs off after a %s refusal: cached data, no GitHub calls (even forced) until it expires", async (kind) => {
    const h = harness();
    const all = repos(4);
    h.prs.set(all[0], [rawPr("p1", all[0])]);
    const first = await h.state.getPulls("tok", all);
    expect(first.rateLimited).toBe(false);

    h.fail.everything = kind;
    h.fail.retryAfter = 120;
    h.advance(REPO_TTL_MS);
    const limited = await h.state.getPulls("tok", all, { force: true });
    expect(limited.rateLimited).toBe(true);
    expect(limited.resumesAt).toBe(new Date(T0 + REPO_TTL_MS + 120_000).toISOString());
    expect(limited.viewer?.login).toBe("me");
    expect(limited.pulls.map((p) => p.id)).toEqual(["p1"]);
    expect(limited.errors).toEqual([]);

    const calls = h.calls.total;
    for (let i = 0; i < 10; i++) {
      h.advance(10_000);
      await h.state.getPulls("tok", all, { force: i % 2 === 0 });
      await h.state.getQueues("tok", all, { force: true });
    }
    expect(h.calls.total).toBe(calls);

    h.fail.everything = null;
    h.advance(30_000); // past retry-after
    const resumed = await h.state.getPulls("tok", all);
    expect(h.calls.total).toBeGreaterThan(calls);
    expect(resumed.rateLimited).toBe(false);
    expect(resumed.resumesAt).toBeNull();
  });

  it("backs off at least a minute, and a rate-limited viewer alone triggers it", async () => {
    const h = harness();
    h.fail.viewer = "rate-limited";
    h.fail.retryAfter = 5;
    const res = await h.state.getPulls("tok", repos(2));
    expect(res.viewer).toBeNull();
    expect(res.rateLimited).toBe(true);
    expect(res.errors).toEqual([]); // the banner explains it; no viewer error
    expect(res.resumesAt).toBe(new Date(T0 + MIN_BACKOFF_MS).toISOString());
  });

  it("spreads a cold start with 120 repos over several minutes", async () => {
    const h = harness({ fullFetchesPerMinute: FULL_FETCHES_PER_MINUTE });
    const all = repos(120);
    const pending: number[] = [];
    const fullAt: number[] = [];
    let elapsed = 0;
    for (; elapsed <= 15 * 60_000; elapsed += 10_000) {
      const before = h.calls.pulls.length;
      const res = await h.state.getPulls("tok", all);
      for (let i = before; i < h.calls.pulls.length; i++) fullAt.push(elapsed);
      pending.push(res.pending ?? 0);
      if (!res.pending) break;
      h.advance(10_000);
    }
    expect(pending[0]).toBe(120 - FULL_FETCHES_PER_MINUTE);
    expect(new Set(h.calls.pulls).size).toBe(120);
    expect(elapsed).toBeGreaterThanOrEqual(5 * 60_000);
    // No rolling minute ever holds more than the allowance.
    for (const start of fullAt) expect(fullAt.filter((t) => t >= start && t < start + 60_000).length).toBeLessThanOrEqual(FULL_FETCHES_PER_MINUTE);
  });

  it("backs off a repo that keeps failing instead of re-fetching it on every request", async () => {
    const h = harness();
    const all = repos(2);
    h.failPulls.add(all[0]);
    for (let i = 0; i < 10; i++) {
      await h.state.getPulls("tok", all);
      h.advance(REPO_TTL_MS);
    }
    // 10 minutes of polling: tries at 0, +1, +3 and +7 min (60s, then doubling).
    expect(h.calls.pulls.filter((r) => r === all[0])).toHaveLength(4);
  });
});

describe("rate-limit detection", () => {
  it("recognises GraphQL RATE_LIMITED and 403/429 secondary limits, not other 403s", () => {
    const gql = new GraphqlResponseError({ method: "POST", url: "/graphql" }, { "retry-after": "30" }, {
      data: null,
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
    } as never);
    expect(asRateLimited(gql)?.retryAfterMs).toBe(30_000);
    const secondary = Object.assign(new Error("You have exceeded a secondary rate limit"), { status: 403, response: { headers: {} } });
    expect(asRateLimited(secondary)).not.toBeNull();
    const primary = Object.assign(new Error("API rate limit exceeded"), { status: 403, response: { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" } } });
    expect(asRateLimited(primary)?.resetAt).toBe(1_800_000_000_000);
    expect(asRateLimited(Object.assign(new Error("Too many"), { status: 429 }))).not.toBeNull();
    expect(asRateLimited(Object.assign(new Error("Resource not accessible by integration"), { status: 403, response: { headers: {} } }))).toBeNull();
    expect(asRateLimited(Object.assign(new Error("Bad gateway"), { status: 502 }))).toBeNull();
  });
});

describe("client polling", async () => {
  const { nextPoll } = await import("../../hooks/useGitHubData");
  const none = { rateLimit: null, limitedUntil: null, pending: 0, limitedBy: null };

  it("waits out a rate-limit refusal, then resumes; polls faster while repos are pending", () => {
    expect(nextPoll(60_000, none, "pulls", T0)).toBe(60_000);
    expect(nextPoll(60_000, { ...none, limitedUntil: T0 + 5 * 60_000 }, "pulls", T0)).toBe(5 * 60_000 + 2_000);
    expect(nextPoll(60_000, { ...none, limitedUntil: T0 - 1 }, "pulls", T0)).toBe(60_000);
    expect(nextPoll(60_000, { ...none, pending: 40 }, "pulls", T0)).toBe(10_000);
    expect(nextPoll(30_000, { ...none, pending: 40 }, "queues", T0)).toBe(30_000);
    const low: RateLimit = { remaining: 10, limit: 5000, resetAt: "2026-12-04T13:00:00Z" };
    expect(nextPoll(60_000, { ...none, rateLimit: low, pending: 40 }, "pulls", T0)).toBe(false);
  });
});
