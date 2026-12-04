import { GraphqlResponseError } from "@octokit/graphql";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { GitHubClient } from "../github/fetchers";
import { createPacer, historySearches, HISTORY_QUERY_MAX, HISTORY_REPOS_PER_SEARCH, planCoverage, SEARCH_RESULT_CAP, splitSearch } from "../github/history";
import { historyCacheOptions, historyPanels, historyRangeKey, historyRetryMs } from "../historyQuery";
import { createGitHubState, HISTORY_SEARCHES_PER_MINUTE, SEARCH_SKEW_MS } from "../server/githubState";
import { resolveRange, restoreRange, storeRange } from "../timeRange";
import type { HistoryPayload, RepoSlug } from "../types";

const DAY = 86_400_000;
const repos = (n: number, prefix = "org/repo-") => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(3, "0")}` as RepoSlug);

describe("Insights range: resolved once, not on a timer", () => {
  // Thu Dec 4 2026, 15:12 local time
  const t0 = new Date(2026, 11, 4, 15, 12).getTime();

  it("picking 3w stores fixed dates: to = now, from = 21 days back at local midnight", () => {
    const r = resolveRange("3w", t0)!;
    expect(r.to).toBe(t0);
    expect(r.from).toBe(new Date(2026, 10, 13).getTime());
    expect(storeRange(r)).toEqual({ preset: "3w", from: r.from, to: t0 });
  });

  it("sub-day ranges aren't snapped to midnight", () => {
    expect(resolveRange("45m", t0)!.from).toBe(t0 - 45 * 60_000);
  });

  it("time passing doesn't change the query key; refresh, re-pick and reload resolve `to` again", () => {
    const stored = storeRange(resolveRange("3w", t0)!);
    const key = JSON.stringify(historyRangeKey(stored));
    // An hour later, nothing has re-resolved: the key is built from the stored dates only.
    expect(JSON.stringify(historyRangeKey(stored))).toBe(key);
    const later = t0 + 60 * 60_000;
    const refreshed = resolveRange(stored.preset, later)!;
    expect(refreshed.to).toBe(later);
    expect(JSON.stringify(historyRangeKey(refreshed))).not.toBe(key);
    expect(resolveRange("3w", later)!.to).toBe(later);
    const reloaded = restoreRange(stored, later);
    expect(reloaded).toMatchObject({ expr: "3w", to: later, live: true });
  });

  it("reload keeps a fixed range's dates, and reads older prefs that stored only the expression", () => {
    const fixed = storeRange(resolveRange("Nov 1 - Nov 7", t0)!);
    const nextYear = t0 + 400 * DAY;
    expect(restoreRange(fixed, nextYear)).toMatchObject({ from: fixed.from, to: fixed.to, live: false });
    expect(restoreRange("2w", t0)).toMatchObject({ expr: "2w", to: t0 });
    expect(restoreRange(undefined, t0)).toMatchObject({ expr: "3w" });
  });
});

describe("useHistory cache options", () => {
  const payload = (n: number): HistoryPayload => ({ merged: Array.from({ length: n }, () => ({}) as never), errors: [] });

  it("keeps the previous range's data on screen (dimmed, no skeletons) while a new range loads", async () => {
    const client = new QueryClient();
    let release!: () => void;
    const first = { from: 1, to: 2 };
    const second = { from: 1, to: 3 };
    const observer = new QueryObserver<HistoryPayload>(client, { queryKey: ["history", first], queryFn: async () => payload(3), ...historyCacheOptions(first) });
    const unsubscribe = observer.subscribe(() => {});
    await client.fetchQuery({ queryKey: ["history", first], queryFn: async () => payload(3) });
    expect(observer.getCurrentResult().data?.merged).toHaveLength(3);

    observer.setOptions({
      queryKey: ["history", second],
      queryFn: () => new Promise<HistoryPayload>((r) => (release = () => r(payload(5)))),
      ...historyCacheOptions(second),
    });
    const during = observer.getCurrentResult();
    expect(during.isPlaceholderData).toBe(true);
    expect(during.data?.merged).toHaveLength(3);
    expect(historyPanels(during)).toEqual({ skeleton: false, dimmed: true });

    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(observer.getCurrentResult().data?.merged).toHaveLength(5);
    unsubscribe();
    client.clear();
  });

  it("fixed ranges never refetch on their own; only missing repos are retried, when the server expects them", () => {
    const opts = historyCacheOptions({ from: 1, to: 2 });
    expect(opts).toMatchObject({ staleTime: Infinity, refetchOnWindowFocus: false });
    expect(historyRetryMs({ merged: [], errors: [] })).toBe(false);
    const now = Date.parse("2026-12-04T12:00:00Z");
    expect(historyRetryMs({ merged: [], errors: [], missingRepos: ["a/b"], retryAt: "2026-12-04T12:02:00Z" }, now)).toBe(121_000);
    expect(historyPanels({ data: undefined, isLoading: true, isFetching: true })).toEqual({ skeleton: true, dimmed: false });
  });
});

describe("history search batching", () => {
  const w = { from: Date.parse("2026-11-13T00:00:00Z"), to: Date.parse("2026-12-04T12:00:00Z") };

  it("covers every repo once, at most 20 per search and within the length limit", () => {
    const all = repos(110);
    const searches = historySearches(all, w);
    expect(searches).toHaveLength(Math.ceil(110 / HISTORY_REPOS_PER_SEARCH));
    for (const s of searches) {
      expect(s.repos.length).toBeLessThanOrEqual(HISTORY_REPOS_PER_SEARCH);
      expect(s.q.length).toBeLessThanOrEqual(HISTORY_QUERY_MAX);
      expect(s.q).toMatch(/^is:pr is:merged merged:2026-11-13T00:00:00Z\.\.2026-12-04T12:00:00Z( repo:org\/repo-\d{3})+$/);
    }
    expect(searches.flatMap((s) => s.repos)).toEqual(all);
    // Long names: the length limit wins over the repo count.
    const long = repos(40, `some-very-long-organization-name/${"x".repeat(40)}-`);
    for (const s of historySearches(long, w)) expect(s.q.length).toBeLessThanOrEqual(HISTORY_QUERY_MAX);
    expect(historySearches(long, w).length).toBeGreaterThan(2);
  });

  it("splits a search nearing the 1000-result cap: by repos, then by time", () => {
    expect(splitSearch(repos(4), w, 100)).toBeNull();
    expect(splitSearch(repos(4), w, 950)?.map((p) => p.repos.length)).toEqual([2, 2]);
    const byTime = splitSearch(repos(1), w, SEARCH_RESULT_CAP)!;
    expect(byTime.map((p) => p.repos)).toEqual([repos(1), repos(1)]);
    expect(byTime[0].window.from).toBe(w.from);
    expect(byTime[0].window.to).toBe(byTime[1].window.from);
    expect(byTime[1].window.to).toBe(w.to);
  });

  it("plans only the gaps the cache doesn't cover, keeping it one span of at most 92 days", () => {
    expect(planCoverage(null, { from: 0, to: 10 })).toEqual({ target: { from: 0, to: 10 }, gaps: [{ from: 0, to: 10 }] });
    expect(planCoverage({ from: 0, to: 10 }, { from: 2, to: 12 }).gaps).toEqual([{ from: 10, to: 12 }]);
    expect(planCoverage({ from: 5, to: 10 }, { from: 0, to: 12 }).gaps).toEqual([{ from: 0, to: 5 }, { from: 10, to: 12 }]);
    expect(planCoverage({ from: 0, to: 10 }, { from: 2, to: 8 }).gaps).toEqual([]);
    // Too long to keep both: the cache moves to the new window.
    expect(planCoverage({ from: 0, to: 50 * DAY }, { from: 80 * DAY, to: 140 * DAY })).toEqual({
      target: { from: 80 * DAY, to: 140 * DAY },
      gaps: [{ from: 80 * DAY, to: 140 * DAY }],
    });
  });
});

describe("search pacing", () => {
  it("never starts more than 20 searches in any minute, or more than 2 at once", async () => {
    let t = 0;
    const starts: number[] = [];
    let inFlight = 0;
    let peak = 0;
    const pacer = createPacer({ perMinute: 20, concurrency: 2, now: () => t, sleep: async (ms) => void (t += ms) });
    await Promise.all(
      Array.from({ length: 65 }, () =>
        pacer.run(async () => {
          starts.push(t);
          peak = Math.max(peak, ++inFlight);
          await new Promise((r) => setTimeout(r, 0));
          t += 100;
          inFlight--;
        }),
      ),
    );
    expect(starts).toHaveLength(65);
    expect(peak).toBe(2);
    for (const s of starts) expect(starts.filter((x) => x >= s && x < s + 60_000).length).toBeLessThanOrEqual(20);
  });
});

// --- Server cache ---------------------------------------------------------------

const T0 = Date.parse("2026-12-04T12:00:00Z");

const rawMerged = (id: string, repo: string, mergedAt: number) => ({
  id,
  number: 1,
  title: id,
  url: "",
  createdAt: new Date(mergedAt - DAY).toISOString(),
  mergedAt: new Date(mergedAt).toISOString(),
  additions: 1,
  deletions: 1,
  repository: { nameWithOwner: repo },
  author: { login: "dev" },
  reviews: { nodes: [] },
  timelineItems: { nodes: [] },
});

function fakeGitHub() {
  const merged: ReturnType<typeof rawMerged>[] = [];
  const searches: string[] = [];
  const calls = { total: 0, access: 0 };
  const noAccess = new Map<string, Set<string>>();
  const fail: { search?: "rate-limited" | "502" | null } = {};
  const rateLimit = { remaining: 4000, limit: 5000, resetAt: "2026-12-04T13:00:00Z" };
  const clientFor = (token: string) =>
    (async (query: string, vars: Record<string, unknown> = {}) => {
      calls.total++;
      if (/RepoAccess/.test(query)) {
        calls.access++;
        const batch = Object.keys(vars).filter((k) => /^o\d+$/.test(k)).map((k) => `${vars[k]}/${vars[`n${k.slice(1)}`]}`);
        const denied = batch.flatMap((r, i) => (noAccess.get(token)?.has(r) ? [i] : []));
        const data = { ...Object.fromEntries(batch.map((r, i) => [`r${i}`, denied.includes(i) ? null : { nameWithOwner: r }])), rateLimit };
        if (!denied.length) return data;
        throw new GraphqlResponseError({ method: "POST", url: "/graphql" }, {}, {
          data,
          errors: denied.map((i) => ({ type: "NOT_FOUND", path: [`r${i}`], message: "not found" })),
        } as never);
      }
      const q = String(vars.q);
      searches.push(q);
      if (fail.search === "rate-limited") {
        throw new GraphqlResponseError({ method: "POST", url: "/graphql" }, { "retry-after": "600" }, {
          data: null,
          errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
        } as never);
      }
      if (fail.search === "502") throw Object.assign(new Error("HTTP 502"), { status: 502 });
      const [, a, b] = q.match(/merged:(\S+)\.\.(\S+)/)!;
      const inRepos = new Set([...q.matchAll(/repo:(\S+)/g)].map((m) => m[1]));
      const hits = merged.filter((m) => inRepos.has(m.repository.nameWithOwner) && m.mergedAt >= new Date(a).toISOString() && m.mergedAt <= new Date(b).toISOString());
      const offset = Number(vars.after ?? 0);
      const page = hits.slice(offset, offset + 50);
      return {
        search: { issueCount: hits.length, pageInfo: { hasNextPage: offset + 50 < hits.length, endCursor: String(offset + 50) }, nodes: page },
        rateLimit,
      };
    }) as unknown as GitHubClient;
  return { merged, searches, calls, noAccess, fail, clientFor };
}

function harness() {
  const gh = fakeGitHub();
  let t = T0;
  const state = createGitHubState({ now: () => t, clientFor: gh.clientFor, sleep: async (ms) => void (t += ms) });
  return { ...gh, state, advance: (ms: number) => (t += ms), now: () => t };
}

describe("server merged-history cache", () => {
  const all = repos(110);
  const threeWeeks = (to: number) => ({ from: to - 21 * DAY, to });

  it("batches a cold load, then searches only what was merged since", async () => {
    const h = harness();
    h.merged.push(rawMerged("a", all[0], T0 - 5 * DAY), rawMerged("b", all[60], T0 - 2 * DAY));
    const first = await h.state.getHistory("tok", all, threeWeeks(T0));
    expect(first.merged.map((m) => m.id)).toEqual(["a", "b"]);
    expect(first.missingRepos).toEqual([]);
    expect(h.searches).toHaveLength(Math.ceil(110 / HISTORY_REPOS_PER_SEARCH));

    // Same range again, a minute later (e.g. a reload): only a tiny tail is searched.
    h.advance(2 * 60_000);
    h.merged.push(rawMerged("c", all[3], h.now() - 30_000));
    h.searches.length = 0;
    const again = await h.state.getHistory("tok", all, threeWeeks(h.now()));
    expect(h.searches).toHaveLength(Math.ceil(110 / HISTORY_REPOS_PER_SEARCH));
    for (const q of h.searches) expect(q).toContain(`merged:${new Date(T0 - 2 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z")}..`);
    expect(again.merged.map((m) => m.id)).toEqual(["a", "b", "c"]);

    // A narrower range inside what's cached: no searches at all.
    h.searches.length = 0;
    const week = await h.state.getHistory("tok", all, { from: T0 - 7 * DAY, to: T0 - 3 * DAY });
    expect(h.searches).toHaveLength(0);
    expect(week.merged.map((m) => m.id)).toEqual(["a"]);
  });

  it("is shared across users, but only for repos each one can access", async () => {
    const h = harness();
    h.merged.push(rawMerged("pub", all[0], T0 - DAY), rawMerged("priv", all[1], T0 - DAY));
    await h.state.getHistory("tok-1", all, threeWeeks(T0));
    const searched = h.searches.length;
    h.noAccess.set("tok-2", new Set([all[1]]));
    const other = await h.state.getHistory("tok-2", all, threeWeeks(T0));
    expect(h.searches).toHaveLength(searched); // served from the shared cache
    expect(other.merged.map((m) => m.id)).toEqual(["pub"]);
    expect(other.hidden).toBe(1);
  });

  it("concurrent requests for the same repos search each one once", async () => {
    const h = harness();
    const [a, b] = await Promise.all([h.state.getHistory("tok-1", all, threeWeeks(T0)), h.state.getHistory("tok-2", all, threeWeeks(T0))]);
    expect(h.searches).toHaveLength(Math.ceil(110 / HISTORY_REPOS_PER_SEARCH));
    expect(a.missingRepos).toEqual([]);
    expect(b.missingRepos).toEqual([]);
  });

  it("splits a busy batch near the 1000-result cap and still returns every PR", async () => {
    const h = harness();
    const few = repos(4);
    for (let i = 0; i < 1000; i++) h.merged.push(rawMerged(`p${i}`, few[i % 4], T0 - DAY - i * 60_000));
    const res = await h.state.getHistory("tok", few, threeWeeks(T0));
    expect(res.merged).toHaveLength(1000);
    expect(res.missingRepos).toEqual([]);
    expect(h.searches.some((q) => (q.match(/repo:/g) ?? []).length === 2)).toBe(true);
  });

  it("paces searches at 20 a minute, returning what loaded plus the repos still missing", async () => {
    const h = harness();
    const many = repos(30);
    // Enough PRs that every repo needs its own pages: well over 20 searches.
    for (const r of many) for (let i = 0; i < 120; i++) h.merged.push(rawMerged(`${r}#${i}`, r, T0 - DAY - i * 60_000));
    const times: number[] = [];
    const searchLog: string[] = [];
    const client = h.clientFor;
    const state = createGitHubState({
      now: h.now,
      sleep: async (ms) => void h.advance(ms),
      clientFor: (tok) => {
        const c = client(tok);
        return (async (q: string, v: Record<string, unknown>) => {
          if ("q" in (v ?? {})) {
            times.push(h.now());
            searchLog.push(String(v.q));
          }
          return c(q, v);
        }) as unknown as GitHubClient;
      },
    });
    const res = await state.getHistory("tok", many, threeWeeks(T0));
    for (const s of times) expect(times.filter((x) => x >= s && x < s + 60_000).length).toBeLessThanOrEqual(HISTORY_SEARCHES_PER_MINUTE);
    expect(res.merged.length).toBeGreaterThan(0);
    expect(res.missingRepos!.length).toBeGreaterThan(0);
    expect(Date.parse(res.retryAt!)).toBeGreaterThan(h.now());
    // The next request retries only the missing repos.
    const loaded = many.filter((r) => !res.missingRepos!.includes(r));
    expect(loaded.length).toBeGreaterThan(0);
    const before = times.length;
    const searchedBefore = searchLog.length;
    h.advance(2 * 60_000);
    const next = await state.getHistory("tok", many, { from: T0 - 21 * DAY, to: T0 });
    const retried = times.slice(before);
    expect(retried.length).toBeGreaterThan(0);
    // On the retry, repos that already loaded are only re-checked for the last moments
    // before the first request (search lags merges); full windows are for missing repos.
    const tailFrom = new Date(T0 - SEARCH_SKEW_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
    for (const q of searchLog.slice(searchedBefore)) {
      if (loaded.some((r) => new RegExp(`repo:${r}( |$)`).test(q))) expect(q).toContain(`merged:${tailFrom}..`);
    }
    expect(next.missingRepos!.length).toBeLessThan(res.missingRepos!.length);
  });

  it("while backed off, serves history from cache and makes no GitHub calls", async () => {
    const h = harness();
    h.merged.push(rawMerged("a", all[0], T0 - DAY));
    await h.state.getHistory("tok", all, threeWeeks(T0));
    h.advance(5 * 60_000);
    h.fail.search = "rate-limited";
    const limited = await h.state.getHistory("tok", all, threeWeeks(h.now()));
    expect(limited).toMatchObject({ rateLimited: true, limitedBy: "history" });
    expect(limited.merged.map((m) => m.id)).toEqual(["a"]);
    const calls = h.calls.total;
    h.advance(60_000);
    const cached = await h.state.getHistory("tok", all, { from: T0 - 30 * DAY, to: h.now() });
    expect(h.calls.total).toBe(calls);
    expect(cached).toMatchObject({ rateLimited: true });
    expect(cached.merged.map((m) => m.id)).toEqual(["a"]);
    expect(cached.missingRepos).toHaveLength(110);
    expect(cached.retryAt).toBe(cached.resumesAt);
  });

  it("a failed batch leaves only its repos missing, and they're retried next time", async () => {
    const h = harness();
    h.fail.search = "502";
    const res = await h.state.getHistory("tok", repos(5), threeWeeks(T0));
    expect(res.missingRepos).toEqual(repos(5));
    expect(res.errors.join()).toMatch(/HTTP 502/);
    h.fail.search = null;
    h.advance(60_000);
    expect((await h.state.getHistory("tok", repos(5), threeWeeks(T0))).missingRepos).toEqual([]);
  });
});
