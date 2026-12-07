import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SLA, newTeam, type Team } from "../config";
import { buildDigestMessage, buildDigestPlainText, buildTeamDigest } from "../digest";
import { mergeTeamMembers, NO_TEAM_MEMBERS_NOTE, TEAM_TAG_CAP, type Nudge } from "../nudges";
import { pr } from "./fixtures";

// Requested GitHub teams are expanded into their people for Slack: a team handle
// ("@org/team") never appears in any post.

const TOKEN = "ghp_SECRETTOKEN1234567890";

// GitHub: team memberships (or an error) per "org/slug"; every lookup is counted.
const gh = vi.hoisted(() => ({
  teams: {} as Record<string, string[] | Error>,
  lookups: [] as string[],
  pulls: [] as unknown[],
}));
vi.mock("@/lib/github/fetchers", async (orig) => ({
  ...(await orig<typeof import("@/lib/github/fetchers")>()),
  createGitHubClient: () => ({}),
  fetchTeamMembers: async (_client: unknown, team: string) => {
    gh.lookups.push(team);
    const t = gh.teams[team];
    if (t instanceof Error) throw t;
    if (!t) throw new Error(`Team ${team} not found or not visible to this token (needs read:org)`);
    return t;
  },
  fetchScopedPullRequests: async () => ({ pulls: gh.pulls, errors: [] }),
}));

let registry: Team[] | null = null;
vi.mock("@/lib/server/registry", () => ({ registryTeams: async () => registry, registryIdentities: async () => null, registryRepos: async () => null, registryPrimaryTeams: async () => null }));

const slack = vi.hoisted(() => ({ calls: [] as { token: string; args: Record<string, unknown> }[] }));
vi.mock("@slack/web-api", () => ({
  WebClient: class {
    constructor(private token: string) {}
    auth = { test: async () => ({ ok: true, team_id: "TSERVER01", team: "Server WS", user_id: "UBOT", user: "jetwall" }) };
    chat = {
      postMessage: async (args: Record<string, unknown>) => {
        slack.calls.push({ token: this.token, args });
        return { ok: true };
      },
    };
    users = { lookupByEmail: async () => ({ ok: false }) };
  },
}));

const { POST: nudgeRoute } = await import("../../app/api/slack/nudge/route");
const { POST: cronRoute } = await import("../../app/api/cron/nudges/route");
const { resetTeamCache, teamMembersCached, TEAM_CACHE_MS } = await import("../server/teamExpansion");
const { expandDigestTeams } = await import("../server/digests");

const HOOK = "https://hooks.slack.com/services/TAAA/BAAA/secret-team-a";
const WORKFLOW_HOOK = "https://hooks.slack.com/triggers/TAAA/123/secret-workflow";

const team = (name: string, members: string[], extra: Partial<Team> = {}): Team => ({ ...newTeam(name, members), ...extra });

const nudge = (extra: Partial<Nudge> = {}): Nudge => ({
  kind: "STALE_PR",
  prId: "PR_1",
  repo: "org/app",
  number: 42,
  title: "Add retries",
  url: "https://github.com/org/app/pull/42",
  author: "alice",
  recipients: [],
  teams: ["org/reviewers"],
  reason: "Waiting on review for 30h",
  idleHours: 30,
  ...extra,
});

let posts: { url: string; body: Record<string, unknown>; raw: string }[] = [];

beforeEach(() => {
  posts = [];
  slack.calls = [];
  gh.teams = {};
  gh.lookups = [];
  gh.pulls = [];
  resetTeamCache();
  vi.stubEnv("GITHUB_TOKEN", TOKEN);
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    posts.push({ url, body: JSON.parse(init.body), raw: init.body });
    return new Response("ok", { status: 200 });
  });
  registry = [team("Team A", ["alice"], { slackWebhookUrl: HOOK })];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ids = { "tm-one": { slackId: "U301" }, "tm-two": { slackId: "U302" }, "rev-one": { slackId: "U101" } };

async function send(n: Nudge, extra: Record<string, unknown> = {}) {
  const res = await nudgeRoute(
    new Request("http://localhost/api/slack/nudge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nudge: n, slackMembers: ids, slack: { mode: "webhook", webhookUrl: "" }, ...extra }),
    }),
  );
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
}

/** Every byte that reached Slack (webhook bodies and bot API args). */
const sentToSlack = () => posts.map((p) => p.raw).join("\n") + slack.calls.map((c) => JSON.stringify(c.args)).join("\n");

describe("nudges tag a requested team's people, never the team", () => {
  it("a team-only request tags the team's members", async () => {
    gh.teams["org/reviewers"] = ["tm-one", "tm-two"];
    const { status, json } = await send(nudge());
    expect(status).toBe(200);
    expect(posts).toHaveLength(1);
    const text = String(posts[0].body.text);
    expect(text).toContain("<@U301>");
    expect(text).toContain("<@U302>");
    expect(sentToSlack()).not.toMatch(/org\/reviewers|@reviewers/);
    expect(json.teamExpansion).toEqual([{ team: "org/reviewers", members: 2 }]);
    expect(json.nudge.recipients).toEqual(["tm-one", "tm-two"]);
  });

  it("mixed: individuals first, then members, once each; the author and bots are left out", async () => {
    gh.teams["org/reviewers"] = ["alice", "REV-ONE", "tm-one", "renovate[bot]"];
    const { json } = await send(nudge({ recipients: ["rev-one"] }));
    expect(json.nudge.recipients).toEqual(["rev-one", "tm-one"]);
    const text = String(posts[0].body.text);
    expect(text.indexOf("<@U101>")).toBeLessThan(text.indexOf("<@U301>"));
    expect(text).not.toContain("@alice");
    expect(text).not.toContain("renovate");
  });

  it("prefers members of the routed Jetwall team when there's any overlap", async () => {
    registry = [team("Team A", ["alice", "tm-two"], { slackWebhookUrl: HOOK })];
    gh.teams["org/reviewers"] = ["tm-one", "tm-two", "tm-three"];
    const { json } = await send(nudge());
    expect(json.nudge.recipients).toEqual(["tm-two"]);
  });

  it("tags everyone on the team when none of them are in the routed Jetwall team", async () => {
    gh.teams["org/reviewers"] = ["tm-one", "tm-two"];
    expect(mergeTeamMembers(nudge(), ["tm-one", "tm-two"], ["zed"]).recipients).toEqual(["tm-one", "tm-two"]);
    expect(mergeTeamMembers(nudge(), ["tm-one", "tm-two"], ["TM-ONE"]).recipients).toEqual(["tm-one"]);
  });

  it(`caps tagged people at ${TEAM_TAG_CAP} and adds a "+N more" line with no handles`, async () => {
    gh.teams["org/reviewers"] = Array.from({ length: 20 }, (_, i) => `member-${i + 1}`);
    const { json } = await send(nudge({ recipients: ["rev-one", "rev-two"] }));
    expect(json.nudge.recipients).toHaveLength(15);
    expect(json.nudge.recipients.slice(0, 2)).toEqual(["rev-one", "rev-two"]);
    expect(json.nudge.teamNote).toBe("+7 more on the requested team");
    const text = String(posts[0].body.text);
    expect(text).toContain("+7 more on the requested team");
    expect(text).not.toContain("member-14");
    expect(sentToSlack()).not.toMatch(/org\/reviewers|@reviewers/);
    // Plural with two teams.
    expect(mergeTeamMembers(nudge({ teams: ["org/a", "org/b"] }), Array.from({ length: 16 }, (_, i) => `m${i}`), null).teamNote).toBe("+1 more on the requested teams");
  });

  it("a 403 skips the team with one warning (no token in it) and still nudges the individuals", async () => {
    gh.teams["org/reviewers"] = Object.assign(new Error(`HttpError: Resource not accessible by integration (token ${TOKEN})`), { status: 403 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { status, json } = await send(nudge({ recipients: ["rev-one"] }));
    expect(status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("org/reviewers");
    expect(logged).not.toContain(TOKEN);
    expect(json.teamExpansion).toEqual([{ team: "org/reviewers", members: 0, error: expect.stringContaining("Resource not accessible") }]);
    expect(JSON.stringify(json)).not.toContain(TOKEN);
    expect(String(posts[0].body.text)).toContain("<@U101>");
    expect(String(posts[0].body.text)).not.toContain(NO_TEAM_MEMBERS_NOTE);
  });

  it("with nobody to tag, it still posts, with the fallback line and no mentions", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { status, json } = await send(nudge());
    expect(status).toBe(200);
    expect(posts).toHaveLength(1);
    const text = String(posts[0].body.text);
    expect(text).toContain(NO_TEAM_MEMBERS_NOTE);
    expect(text).not.toContain("<@");
    expect(JSON.stringify(posts[0].body.blocks)).toContain(NO_TEAM_MEMBERS_NOTE);
    expect(json.nudge.recipients).toEqual([]);
    expect(sentToSlack()).not.toMatch(/org\/reviewers|@reviewers/);
  });

  it("caches a team's members for an hour", async () => {
    gh.teams["org/reviewers"] = ["tm-one"];
    await send(nudge());
    await send(nudge({ number: 43 }));
    expect(gh.lookups).toEqual(["org/reviewers"]);
    // Case-insensitive key; a fresh lookup after the hour.
    const now = Date.now();
    await teamMembersCached(TOKEN, "Org/Reviewers", now + 1000);
    expect(gh.lookups).toHaveLength(1);
    await teamMembersCached(TOKEN, "org/reviewers", now + TEAM_CACHE_MS + 1000);
    expect(gh.lookups).toHaveLength(2);
  });

  it("failures aren't cached: the next nudge tries again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await send(nudge());
    gh.teams["org/reviewers"] = ["tm-one"];
    const { json } = await send(nudge());
    expect(json.nudge.recipients).toEqual(["tm-one"]);
    expect(gh.lookups).toHaveLength(2);
  });

  it("a Slack workflow webhook gets people, not the team", async () => {
    registry = [team("Team A", ["alice"], { slackWebhookUrl: WORKFLOW_HOOK })];
    gh.teams["org/reviewers"] = ["tm-one", "tm-two"];
    await send(nudge());
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(WORKFLOW_HOOK);
    expect(posts[0].raw).toContain("U301");
    expect(sentToSlack()).not.toMatch(/org\/reviewers|@reviewers/);
  });

  it("the server bot's channel post and DMs get people, not the team", async () => {
    registry = [team("Team A", ["alice"], { slackChannel: "#team-a" })];
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-server-bot");
    gh.teams["org/reviewers"] = ["tm-one", "tm-two"];
    const { json } = await send(nudge(), { slack: { mode: "server", botToken: "", webhookUrl: "" } });
    expect(json.route.kind).toBe("team-channel");
    expect(slack.calls.length).toBeGreaterThan(0);
    expect(sentToSlack()).toContain("<@U301>");
    expect(sentToSlack()).not.toMatch(/org\/reviewers|@reviewers/);
  });
});

describe("scheduled nudges expand teams too", () => {
  it("the cron run tags the requested team's people and reports the expansion", async () => {
    vi.stubEnv("CRON_SECRET", "cron-secret");
    gh.teams["org/reviewers"] = ["tm-one", "tm-two"];
    const old = new Date(Date.now() - 100 * 3_600_000).toISOString();
    gh.pulls = [
      pr({ repo: "org/app", url: "https://github.com/org/app/pull/7", number: 7, author: { login: "alice", avatarUrl: "" }, createdAt: old, updatedAt: old, lastCommitAt: old, reviewRequests: [{ kind: "team", org: "org", slug: "reviewers" } as never] }),
    ];
    const res = await cronRoute(
      new Request("http://localhost/api/cron/nudges", {
        method: "POST",
        headers: { authorization: "Bearer cron-secret", "content-type": "application/json" },
        body: JSON.stringify({ config: { repos: ["org/app"], slackMembers: ids }, kinds: ["STALE_PR"], stale: "all" }),
      }),
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.nudges).toHaveLength(1);
    expect(json.nudges[0].recipients).toEqual(["tm-one", "tm-two"]);
    expect(json.nudges[0].teamExpansion).toEqual([{ team: "org/reviewers", members: 2 }]);
    expect(posts).toHaveLength(1);
    expect(String(posts[0].body.text)).toContain("<@U301>");
    expect(sentToSlack()).not.toMatch(/org\/reviewers|@reviewers/);
  });
});

describe("a schedule passed in", () => {
  const run = (extra: Record<string, unknown>) =>
    cronRoute(
      new Request("http://localhost/api/cron/nudges", {
        method: "POST",
        headers: { authorization: "Bearer cron-secret", "content-type": "application/json" },
        body: JSON.stringify({ config: { repos: ["org/app"], slackMembers: ids }, kinds: ["STALE_PR"], stale: "all", windowMinutes: 15, ...extra }),
      }),
    );

  it("sends only when the cron fired in the window, in its time zone", async () => {
    vi.stubEnv("CRON_SECRET", "cron-secret");
    gh.teams["org/reviewers"] = ["tm-one"];
    const old = new Date(Date.now() - 100 * 3_600_000).toISOString();
    gh.pulls = [pr({ repo: "org/app", number: 7, author: { login: "alice", avatarUrl: "" }, createdAt: old, updatedAt: old, lastCommitAt: old, reviewRequests: [{ kind: "team", org: "org", slug: "reviewers" } as never] })];
    // A minute that's never "now": skipped before GitHub is asked anything.
    const notNow = await (await run({ cron: "0 0 30 2 *", timeZone: "America/Chicago" })).json();
    expect(notNow).toMatchObject({ skipped: true, nudges: [] });
    expect(posts).toHaveLength(0);
    // Every minute: always due.
    const due = await (await run({ cron: "* * * * *", timeZone: "America/Chicago" })).json();
    expect(due.nudges).toHaveLength(1);
    expect(posts).toHaveLength(1);
  });

  it("a bad schedule is a 400 with the reason", async () => {
    vi.stubEnv("CRON_SECRET", "cron-secret");
    const bad = await run({ cron: "30 25 * * *" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/Bad schedule/);
    expect((await run({ cron: "30 9 * * *", timeZone: "Nowhere/Land" })).status).toBe(400);
  });
});

describe("digests name people, never a team handle", () => {
  const digestTeam = () => team("Platform", ["alice", "tm-two"], { githubTeam: "org/reviewers", repos: ["org/app"] });
  const open = () => [
    pr({ repo: "org/app", url: "https://github.com/org/app/pull/9", number: 9, author: { login: "alice", avatarUrl: "" }, reviewRequests: [{ kind: "team", org: "org", slug: "reviewers" } as never, { kind: "user", login: "rev-one" }] }),
  ];

  it("expands requested teams into people (preferring the digest team's own members)", async () => {
    gh.teams["org/reviewers"] = ["tm-one", "tm-two"];
    const d = await expandDigestTeams(buildTeamDigest(digestTeam(), open(), [], DEFAULT_SLA), TOKEN, digestTeam().members);
    expect(d.needsReview[0]).toMatchObject({ requested: ["rev-one", "tm-two"], teams: [] });
    const msg = buildDigestMessage(d, (l) => `<@${l}>`);
    const plain = buildDigestPlainText(d, (l) => `@${l}`);
    for (const out of [JSON.stringify(msg), plain]) {
      expect(out).toContain("tm-two");
      expect(out).not.toMatch(/org\/reviewers|@reviewers/);
    }
  });

  it("a team that can't be looked up reads \"a GitHub team\"", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = await expandDigestTeams(buildTeamDigest(digestTeam(), open(), [], DEFAULT_SLA), TOKEN, digestTeam().members);
    const plain = buildDigestPlainText(d, (l) => `@${l}`);
    expect(plain).toContain("@rev-one and a GitHub team");
    expect(plain).not.toMatch(/org\/reviewers|@reviewers/);
    // Unexpanded (no server lookup at all) never prints the handle either.
    expect(JSON.stringify(buildDigestMessage(buildTeamDigest(digestTeam(), open(), [], DEFAULT_SLA), (l) => `<@${l}>`))).not.toMatch(/org\/reviewers|@reviewers/);
  });
});
