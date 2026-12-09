import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newTeam, parseTeam, type Team } from "../config";
import { DEFAULT_STALE_SCHEDULE, teamSchedule } from "../staleSchedule";
import { applyTeamPatch, diffTeam, parseTeamPatch } from "../teamRegistry";
import { pr } from "./fixtures";

// Each team's daily digest and stale reminders follow its own cron schedule, else the
// instance default (9:30 AM America/Chicago, every day).

const ALWAYS = { cron: "* * * * *", timeZone: "UTC" };
const NEVER = { cron: "0 0 30 2 *", timeZone: "UTC" }; // Feb 30

const gh = vi.hoisted(() => ({ pulls: [] as unknown[], calls: 0 }));
vi.mock("@/lib/github/fetchers", async (orig) => ({
  ...(await orig<typeof import("@/lib/github/fetchers")>()),
  createGitHubClient: () => ({}),
  fetchScopedPullRequests: async () => {
    gh.calls++;
    return { pulls: gh.pulls, errors: [] };
  },
  fetchMergedHistory: async () => ({ merged: [], errors: [] }),
  fetchTeamMembers: async () => [],
}));
vi.mock("@slack/web-api", () => ({ WebClient: class {} }));

const { POST: digestRoute } = await import("../../app/api/cron/digest/route");
const { POST: nudgesRoute } = await import("../../app/api/cron/nudges/route");

const team = (name: string, extra: Partial<Team>): Team => ({ ...newTeam(name, ["sam"]), id: `t-${name.toLowerCase()}`, ...extra });

beforeEach(() => {
  gh.pulls = [];
  gh.calls = 0;
  vi.stubEnv("CRON_SECRET", "cron-secret");
  vi.stubEnv("GITHUB_TOKEN", "ghp_test");
  vi.stubEnv("JETWALL_TEAM_STORE", "none");
  vi.stubEnv("SLACK_BOT_TOKEN", "");
  vi.stubEnv("SLACK_WEBHOOK_URL", "");
  // The instance default, from the env (no shared store here): never, unless a test says so.
  vi.stubEnv("JETWALL_STALE_CRON", NEVER.cron);
  vi.stubEnv("JETWALL_TIME_ZONE", NEVER.timeZone);
});
afterEach(() => vi.unstubAllEnvs());

const call = (route: (r: Request) => Promise<Response>, path: string, config: unknown) =>
  route(
    new Request(`http://jetwall.test${path}`, {
      method: "POST",
      headers: { authorization: "Bearer cron-secret", "content-type": "application/json" },
      body: JSON.stringify({ config }),
    }),
  ).then(async (r) => ({ status: r.status, json: await r.json() }));

describe("team schedule model", () => {
  it("a team uses its own schedule, else the instance default", () => {
    expect(teamSchedule(team("A", { schedule: ALWAYS }), DEFAULT_STALE_SCHEDULE)).toEqual(ALWAYS);
    expect(teamSchedule(team("B", { schedule: null }), DEFAULT_STALE_SCHEDULE)).toBe(DEFAULT_STALE_SCHEDULE);
    expect(DEFAULT_STALE_SCHEDULE).toMatchObject({ cron: "30 9 * * *", timeZone: "America/Chicago" });
    expect(newTeam("C").schedule).toBeNull();
  });

  it("parseTeam keeps a valid schedule and drops a bad one", () => {
    expect(parseTeam({ name: "A", schedule: { cron: "0 8 * * 1-5", timeZone: "Europe/Berlin" } })!.schedule).toEqual({ cron: "0 8 * * 1-5", timeZone: "Europe/Berlin" });
    expect(parseTeam({ name: "A", schedule: { cron: "nope", timeZone: "UTC" } })!.schedule).toBeNull();
    expect(parseTeam({ name: "A", schedule: { cron: "0 8 * * *", timeZone: "Mars/Base" } })!.schedule).toBeNull();
    expect(parseTeam({ name: "A" })!.schedule).toBeNull();
  });

  it("schedules travel in team patches; a bad one is refused, null resets to the default", () => {
    const base = team("A", { schedule: null });
    const patch = diffTeam(base, { ...base, schedule: ALWAYS });
    expect(patch).toEqual({ schedule: ALWAYS });
    const parsed = parseTeamPatch(patch);
    expect("patch" in parsed && applyTeamPatch(base, parsed.patch).schedule).toEqual(ALWAYS);
    expect(parseTeamPatch({ schedule: { cron: "61 * * * *", timeZone: "UTC" } })).toMatchObject({ error: expect.stringContaining("Bad schedule") });
    const reset = parseTeamPatch({ schedule: null });
    expect("patch" in reset && applyTeamPatch({ ...base, schedule: ALWAYS }, reset.patch).schedule).toBeNull();
  });
});

describe("digests follow each team's schedule (schedule=teams)", () => {
  it("only the team whose time came up gets a digest", async () => {
    const teams = [team("Due", { schedule: ALWAYS }), team("Later", { schedule: NEVER }), team("Default", { schedule: null })];
    const { json } = await call(digestRoute, "/api/cron/digest?schedule=teams&windowMinutes=15&dryRun=1", { repos: ["org/a"], teams });
    expect(json.runs.map((r: { team: string }) => r.team)).toEqual(["Due"]);
  });

  it("teams on the default go out when the default comes up", async () => {
    vi.stubEnv("JETWALL_STALE_CRON", ALWAYS.cron);
    const teams = [team("Later", { schedule: NEVER }), team("Default", { schedule: null })];
    const { json } = await call(digestRoute, "/api/cron/digest?schedule=teams&windowMinutes=15&dryRun=1", { repos: ["org/a"], teams });
    expect(json.runs.map((r: { team: string }) => r.team)).toEqual(["Default"]);
  });

  it("nobody due: skipped, without calling GitHub", async () => {
    const { json } = await call(digestRoute, "/api/cron/digest?schedule=teams&windowMinutes=15&dryRun=1", { repos: ["org/a"], teams: [team("Later", { schedule: NEVER })] });
    expect(json).toMatchObject({ skipped: true, runs: [] });
    expect(gh.calls).toBe(0);
  });

  it("without a schedule every team with digests on runs (manual / back-compat)", async () => {
    const teams = [team("Due", { schedule: ALWAYS }), team("Later", { schedule: NEVER })];
    const { json } = await call(digestRoute, "/api/cron/digest?dryRun=1", { repos: ["org/a"], teams });
    expect(json.runs.map((r: { team: string }) => r.team).sort()).toEqual(["Due", "Later"]);
  });

  it("a bad explicit schedule is a 400", async () => {
    const { status, json } = await call(digestRoute, "/api/cron/digest?cron=nope&dryRun=1", { repos: ["org/a"], teams: [team("A", {})] });
    expect(status).toBe(400);
    expect(json.error).toContain("Bad schedule");
  });
});

describe("stale reminders follow the routed team's schedule (schedule=teams)", () => {
  const stale = (repo: `${string}/${string}`, n: number) =>
    pr({ id: `PR_${n}`, number: n, repo, url: `https://github.com/${repo}/pull/${n}`, updatedAt: new Date(Date.now() - 100 * 3_600_000).toISOString(), reviewRequests: [{ kind: "user", login: "rev" }] });

  it("sends only for PRs whose team is due", async () => {
    gh.pulls = [stale("org/a", 1), stale("org/b", 2)];
    const teams = [team("A", { schedule: ALWAYS, repos: ["org/a"] }), team("B", { schedule: NEVER, repos: ["org/b"] })];
    const { json } = await call(nudgesRoute, "/api/cron/nudges?kinds=STALE_PR&stale=all&schedule=teams&windowMinutes=15&dryRun=1", { repos: ["org/a", "org/b"], teams });
    expect(json.nudges.map((n: { pr: string }) => n.pr)).toEqual(["org/a#1"]);
    expect(json.dueTeams).toEqual(["A"]);
  });

  it("nobody due: skipped, without calling GitHub", async () => {
    gh.pulls = [stale("org/b", 2)];
    const { json } = await call(nudgesRoute, "/api/cron/nudges?kinds=STALE_PR&stale=all&schedule=teams&windowMinutes=15&dryRun=1", {
      repos: ["org/b"],
      teams: [team("B", { schedule: NEVER, repos: ["org/b"] })],
    });
    expect(json).toMatchObject({ skipped: true, nudges: [] });
    expect(gh.calls).toBe(0);
  });

  it("schedule=saved still means the instance default", async () => {
    gh.pulls = [stale("org/a", 1)];
    const teams = [team("A", { schedule: ALWAYS, repos: ["org/a"] })];
    const { json } = await call(nudgesRoute, "/api/cron/nudges?kinds=STALE_PR&stale=all&schedule=saved&windowMinutes=15&dryRun=1", { repos: ["org/a"], teams });
    expect(json.skipped).toBe(true);
  });
});
