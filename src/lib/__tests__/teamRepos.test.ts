import { parseIdentities } from "../slackIdentity";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SLA, newTeam, parseTeam, type Team } from "../config";
import { buildDigestMessage, buildTeamDigest } from "../digest";
import { applyTeamPreferences, type Nudge } from "../nudges";
import { teamPerspective, isAuthoredBy } from "../sections";
import { describeChange, diffTeam } from "../teamRegistry";
import { assignRepo, explainRoute, pickTeam, teamFilter } from "../teamRepos";
import { pr, T0 } from "./fixtures";

let login = "admin";
vi.mock("@/lib/server/actor", () => ({ resolveActor: async () => ({ login, token: null }) }));

const { POST: assignRoute } = await import("../../app/api/teams/repos/route");
const { POST: proposeTeam } = await import("../../app/api/teams/proposals/route");
const { POST: identityRoute } = await import("../../app/api/slack/identities/route");
const { registryBackend } = await import("../server/registry");
const { routeNudge } = await import("../slack/send");

const team = (id: string, members: string[], extra: Partial<Team> = {}): Team => ({ ...newTeam(id, members), id, ...extra });

// ── Routing ──────────────────────────────────────────────────────────────────

describe("which team a PR's Slack posts go to", () => {
  const owner = team("owner", ["zed"], { repos: ["acme/api"], slackChannel: "#owner" });
  const first = team("first", ["dana"]); // no Slack destination
  const second = team("second", ["dana"], { slackChannel: "#second" });
  const third = team("third", ["dana"], { slackWebhookUrl: "https://hooks.slack.com/services/T/B/x" });
  const teams = [owner, first, second, third];

  it("repo owner > primary team > the author's only team > first author team with a destination > default", () => {
    expect(pickTeam({ repo: "ACME/api", author: "dana" }, teams, { dana: "third" })).toMatchObject({ team: { id: "owner" }, rule: "repo-owner" });
    expect(pickTeam({ repo: "acme/web", author: "dana" }, teams, { dana: "third" })).toMatchObject({ team: { id: "third" }, rule: "primary-team" });
    // A primary team the author isn't on is ignored.
    expect(pickTeam({ repo: "acme/web", author: "dana" }, teams, { dana: "owner" })).toMatchObject({ team: { id: "second" }, rule: "author-team" });
    expect(pickTeam({ repo: "acme/web", author: "zed" }, teams)).toMatchObject({ team: { id: "owner" }, rule: "author-team" });
    expect(pickTeam({ repo: "acme/web", author: "nobody" }, teams)).toEqual({ team: null, rule: "default" });
    expect(pickTeam({ repo: "acme/web", author: "dana" }, null)).toEqual({ team: null, rule: "default" });
  });

  it("several teams, an unowned repo, no primary team: the first with a Slack destination (else the first)", () => {
    expect(pickTeam({ repo: "acme/web", author: "dana" }, teams).team?.id).toBe("second");
    expect(pickTeam({ repo: "acme/web", author: "dana" }, [first, team("also-none", ["dana"])]).team?.id).toBe("first");
  });

  it("routeNudge reports the rule, and applies the chosen team's notify flags", () => {
    const base = { botToken: "xoxb", webhookUrl: null, fallbackChannel: null };
    const quiet = { ...owner, notify: { ...owner.notify, stale: false } };
    // dana is on teams that want stale nudges, but the repo's owner turned them off.
    expect(routeNudge({ author: "dana", repo: "acme/api", kind: "STALE_PR" }, [quiet, second], base)).toMatchObject({ kind: "skipped", team: { id: "owner" }, rule: "repo-owner" });
    expect(routeNudge({ author: "dana", repo: "acme/api", kind: "UNADDRESSED_COMMENTS" }, [quiet, second], base)).toMatchObject({ kind: "team-channel", team: { id: "owner" }, rule: "repo-owner" });
    expect(routeNudge({ author: "dana", repo: "acme/web", kind: "STALE_PR" }, [quiet, second], base)).toMatchObject({ kind: "team-channel", team: { id: "second" }, rule: "author-team" });
    expect(routeNudge({ author: "dana", repo: "acme/web", kind: "STALE_PR" }, teams, base, { dana: "third" })).toMatchObject({ kind: "team-webhook", rule: "primary-team" });
    expect(routeNudge({ author: "eve", repo: "acme/web", kind: "STALE_PR" }, teams, base)).toMatchObject({ kind: "default", team: null, rule: "default" });
    const n = (repo: string): Nudge => ({ kind: "STALE_PR", prId: repo, repo, number: 1, title: "t", url: "u", author: "dana", recipients: [], teams: [], reason: "r" });
    expect(applyTeamPreferences([n("acme/api"), n("acme/web")], [quiet, second]).map((x) => x.repo)).toEqual(["acme/web"]);
  });

  it("explains the route for the nudge dialog", () => {
    expect(explainRoute(pickTeam({ repo: "acme/api", author: "dana" }, teams), { repo: "acme/api", author: "dana" })).toBe("Goes to owner because it owns acme/api");
    expect(explainRoute(pickTeam({ repo: "x/y", author: "dana" }, teams, { dana: "third" }), { repo: "x/y", author: "dana" })).toBe("Goes to third because it's dana's primary team");
  });
});

// ── Team filter and digests ──────────────────────────────────────────────────

describe("team filter and digest scope", () => {
  const platform = team("platform", ["mira"], { repos: ["encom/grid"], githubTeam: "encom/core" });

  it("a team's views: PRs in its repos OR by its members OR waiting on them (union)", () => {
    const inTeam = teamFilter(platform);
    expect(inTeam(pr({ repo: "encom/grid", author: { login: "stranger", avatarUrl: "" } }))).toBe(true); // its repo
    expect(inTeam(pr({ repo: "other/x", author: { login: "MIRA", avatarUrl: "" } }))).toBe(true); // its member
    expect(inTeam(pr({ repo: "other/x", reviewRequests: [{ kind: "user", login: "mira" }] }))).toBe(true); // waiting on a member
    expect(inTeam(pr({ repo: "other/x", reviewRequests: [{ kind: "team", org: "encom", slug: "core" }] }))).toBe(true); // its GitHub team
    expect(inTeam(pr({ repo: "other/x" }))).toBe(false);
    expect(inTeam({ repo: "Encom/Grid", author: "someone" })).toBe(true); // merged PRs
    expect(teamFilter(team("empty", []))(pr())).toBe(true);
    // Inbox: the team's repo PRs count as the team's.
    expect(isAuthoredBy(pr({ repo: "encom/grid" }), teamPerspective(platform))).toBe(true);
    expect(isAuthoredBy(pr({ repo: "other/x" }), teamPerspective(platform))).toBe(false);
  });

  it("a team's digest counts only its repos; owning none, its members' PRs; the text names the scope", () => {
    const approved = { reviewDecision: "APPROVED" as const, mergeable: "MERGEABLE" as const };
    const open = [
      pr({ id: "a", number: 1, repo: "encom/grid", author: { login: "outsider", avatarUrl: "" }, ...approved }),
      pr({ id: "b", number: 2, repo: "other/x", author: { login: "mira", avatarUrl: "" }, ...approved }),
      pr({ id: "c", number: 3, repo: "encom/grid", reviewRequests: [{ kind: "user", login: "someone" }] }),
    ];
    const byRepo = buildTeamDigest(platform, open, [], DEFAULT_SLA, T0);
    expect(byRepo.scope).toEqual({ kind: "repos", count: 1 });
    expect(byRepo.readyToMerge.map((p) => p.id)).toEqual(["a"]);
    expect(byRepo.needsReview.map((n) => [n.pr.id, n.requested])).toEqual([["c", ["someone"]]]);
    expect(buildDigestMessage(byRepo, (l) => `@${l}`).text).toMatch(/^platform \(1 repo\): /);

    const byMembers = buildTeamDigest({ ...platform, repos: [] }, open, [], DEFAULT_SLA, T0);
    expect(byMembers.scope).toEqual({ kind: "members", count: 1 });
    expect(byMembers.readyToMerge.map((p) => p.id)).toEqual(["b"]);
    expect(byMembers.needsReview).toEqual([]);
    expect(buildDigestMessage(byMembers, (l) => `@${l}`).plainText).toMatch(/^📋 platform \(1 member\) · daily digest/);
  });
});

// ── Data ─────────────────────────────────────────────────────────────────────

describe("team repos: data", () => {
  it("parseTeam: lowercase, de-duplicated, valid slugs; old teams load with []", () => {
    expect(parseTeam({ name: "x", repos: ["Acme/API", "acme/api", "not a repo", 7] })!.repos).toEqual(["acme/api"]);
    expect(parseTeam({ name: "x" })!.repos).toEqual([]);
  });

  it("assignRepo moves a repo and reports both teams; same team is a no-op", () => {
    const a = team("a", [], { repos: ["acme/api"] });
    const b = team("b", []);
    const r = assignRepo([a, b], "ACME/api", "b");
    expect(r.teams.map((t) => t.repos)).toEqual([[], ["acme/api"]]);
    expect(r.moves).toEqual([{ teamId: "a", added: [], removed: ["acme/api"] }, { teamId: "b", added: ["acme/api"], removed: [] }]);
    expect(assignRepo(r.teams, "acme/api", "b").moves).toEqual([]);
    expect(assignRepo(r.teams, "acme/api", null).teams.map((t) => t.repos)).toEqual([[], []]);
  });

  it("describes repo changes for proposal review; diffTeam sends only repos", () => {
    const before = team("a", [], { repos: ["acme/api"] });
    const after = { ...before, repos: ["acme/web"] };
    expect(describeChange(before, after, "update")).toEqual(["Own acme/web", "Stop owning acme/api"]);
    expect(diffTeam(before, after)).toEqual({ repos: ["acme/web"] });
  });
});

// ── Store and API ────────────────────────────────────────────────────────────

describe("POST /api/teams/repos and team edits", () => {
  let dir = "";
  const revs = async () => Object.fromEntries((await registryBackend()!.read(null)).teams.map((t) => [t.id, t.rev ?? 0]));
  const assign = async (repo: string, teamId: string | null, baseRevs?: Record<string, number>) => {
    const res = await assignRoute(new Request("http://x/api/teams/repos", { method: "POST", body: JSON.stringify({ repo, teamId, baseRevs: baseRevs ?? (await revs()) }) }));
    return { status: res.status, json: await res.json() };
  };
  const doc = async () => JSON.parse(await readFile(path.join(dir, "teams.json"), "utf8"));
  const teamsOnDisk = async () => Object.fromEntries((await doc()).teams.map((t: Team) => [t.id, t]));

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "jw-repos-"));
    process.env.JETWALL_TEAM_STORE = "file";
    process.env.JETWALL_DATA_DIR = dir;
    process.env.JETWALL_ADMINS = "admin";
    login = "admin";
    for (const t of [team("platform", ["alice", "carol"]), team("web", ["bob", "carol"]), team("data", ["dee"])]) {
      const res = await proposeTeam(new Request("http://x/api/teams/proposals", { method: "POST", body: JSON.stringify({ kind: "create", team: t, apply: true }) }));
      expect(res.status).toBe(200);
    }
    await registryBackend()!.addRepos({ login: "admin", token: null }, ["acme/api", "acme/web"]);
  });
  afterEach(async () => {
    for (const k of ["JETWALL_TEAM_STORE", "JETWALL_DATA_DIR", "JETWALL_ADMINS"]) delete process.env[k];
    await rm(dir, { recursive: true, force: true });
  });

  it("moves a repo between teams in one write: both revs bump, an audit entry for each; a stale rev gets 409", async () => {
    expect((await assign("acme/api", "platform")).status).toBe(200);
    const before = await revs();
    const res = await assign("ACME/API", "web");
    expect(res.status).toBe(200);
    const t = await teamsOnDisk();
    expect([t.platform.repos, t.web.repos, t.data.repos]).toEqual([[], ["acme/api"], []]);
    expect([t.platform.rev, t.web.rev, t.data.rev]).toEqual([before.platform + 1, before.web + 1, before.data]);
    const audit = (await doc()).audit.slice(-2).map((a: { teamId: string; fields: string[]; by: string }) => [a.teamId, a.fields, a.by]);
    expect(audit).toEqual(expect.arrayContaining([["platform", ["repos (+0 −1)"], "admin"], ["web", ["repos (+1 −0)"], "admin"]]));

    // Either team stale: 409, nothing changes.
    const stale = await assign("acme/api", "data", { ...(await revs()), web: 0 });
    expect(stale.status).toBe(409);
    expect(stale.json.conflict.current.id).toBe("web");
    const staleTarget = await assign("acme/api", "data", { ...(await revs()), data: 0 });
    expect(staleTarget.status).toBe(409);
    expect((await teamsOnDisk()).web.repos).toEqual(["acme/api"]);

    // Unassign.
    expect((await assign("acme/api", null)).status).toBe(200);
    expect(Object.values(await teamsOnDisk()).every((x) => !(x as Team).repos.length)).toBe(true);
  });

  it("only repos on the shared list can be assigned; removing a shared repo unassigns it", async () => {
    const res = await assign("acme/unknown", "platform");
    expect(res.status).toBe(422);
    expect(res.json.error).toMatch(/isn't in the shared repo list/);
    await assign("acme/web", "web");
    const webRev = (await revs()).web;
    await registryBackend()!.removeRepos({ login: "admin", token: null }, ["acme/web"]);
    const t = await teamsOnDisk();
    expect(t.web.repos).toEqual([]);
    expect(t.web.rev).toBe(webRev + 1);
    expect((await doc()).audit.at(-1)).toMatchObject({ teamId: "web", fields: ["repos (+0 −1)"] });
  });

  it("a team edit that takes another team's repo moves it, with an audit entry for both", async () => {
    await assign("acme/api", "platform");
    const { web } = await revs();
    const res = await proposeTeam(new Request("http://x/api/teams/proposals", { method: "POST", body: JSON.stringify({ kind: "update", teamId: "web", baseRev: web, patch: { repos: ["acme/api", "acme/web"] }, apply: true }) }));
    expect(res.status).toBe(200);
    const t = await teamsOnDisk();
    expect([t.platform.repos, t.web.repos]).toEqual([[], ["acme/api", "acme/web"]]);
    const audit = (await doc()).audit.slice(-2).map((a: { teamId: string; fields: string[] }) => [a.teamId, a.fields]);
    expect(audit).toEqual([["web", ["repos (+2 −0)"]], ["platform", ["repos (+0 −1)"]]]);
  });

  it("non-approvers propose the move; approving it moves the repo", async () => {
    await assign("acme/api", "platform");
    login = "bob";
    const res = await assign("acme/api", "web");
    expect(res.status).toBe(200);
    expect(res.json.proposal).toMatchObject({ teamId: "web", patch: { repos: ["acme/api"] } });
    expect((await teamsOnDisk()).platform.repos).toEqual(["acme/api"]); // not yet
    login = "admin";
    await registryBackend()!.decide({ login: "admin", token: null }, res.json.proposal.id, "approve");
    const t = await teamsOnDisk();
    expect([t.platform.repos, t.web.repos]).toEqual([[], ["acme/api"]]);
  });

  it("adding repos with a team: approvers assign in the same write; another team's repo stays put", async () => {
    await assign("acme/api", "platform");
    const r = await registryBackend()!.addRepos({ login: "admin", token: null }, ["acme/api", "acme/new"], "data");
    expect(r.repos).toEqual(["acme/api", "acme/web", "acme/new"]);
    expect(r.skipped).toEqual(["acme/api"]);
    const t = await teamsOnDisk();
    expect([t.platform.repos, t.data.repos]).toEqual([["acme/api"], ["acme/new"]]);
  });

  it("old docs without team.repos load; repo writes never touch identities, priorities or other teams", async () => {
    const raw = await doc();
    for (const t of raw.teams) delete t.repos;
    raw.priorities = { rev: 3, items: [], recent: [], audit: [] };
    raw.slackIdentities = { rev: 2, members: { alice: { slackId: "U0ALICE01", updatedBy: "alice", updatedAt: "x" } }, primaryTeams: { carol: "web" }, audit: [] };
    await writeFile(path.join(dir, "teams.json"), JSON.stringify(raw));
    expect((await registryBackend()!.read(null)).teams.map((t) => t.repos)).toEqual([[], [], []]);
    const before = await doc();
    expect((await assign("acme/api", "platform")).status).toBe(200);
    const after = await doc();
    for (const k of ["priorities", "repos", "proposals"]) expect(after[k], k).toEqual(before[k]);
    // Identities: the same people and IDs (an older flat entry is now read as the "default" workspace's).
    expect(parseIdentities(after.slackIdentities)).toEqual(parseIdentities(before.slackIdentities));
    // Other teams: unchanged (an older team just gains its default empty repo list).
    const untouched = (d: { teams: Team[] }) => d.teams.filter((t) => t.id !== "platform").map((t) => parseTeam(t));
    expect(untouched(after)).toEqual(untouched(before));
  });

  it("primary team: stored with the Slack identity, only a team the person is on", async () => {
    const post = async (body: unknown) => {
      const res = await identityRoute(new Request("http://x/api/slack/identities", { method: "POST", body: JSON.stringify(body) }));
      return { status: res.status, json: await res.json() };
    };
    const rev = async () => (await registryBackend()!.readIdentities()).identities.rev;
    login = "carol";
    expect((await post({ login: "carol", primaryTeamId: "data", baseRev: await rev() })).status).toBe(400);
    const ok = await post({ login: "carol", primaryTeamId: "web", baseRev: await rev() });
    expect(ok.status).toBe(200);
    expect(ok.json.primaryTeams).toEqual({ carol: "web" });
    login = "dee"; // not carol's teammate
    expect((await post({ login: "carol", primaryTeamId: "platform", baseRev: await rev() })).status).toBe(403);
    login = "alice"; // teammate
    expect((await post({ login: "carol", primaryTeamId: null, baseRev: await rev() })).status).toBe(200);
    const { identities } = await registryBackend()!.readIdentities();
    expect(identities.primaryTeams).toEqual({});
    expect(identities.audit.map((a) => a.field)).toEqual(["primaryTeam (set)", "primaryTeam (removed)"]);
    expect(identities.members).toEqual({}); // no Slack ID was set along the way
  });
});
