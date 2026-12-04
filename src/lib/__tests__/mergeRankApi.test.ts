import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newTeam } from "../config";
import type { MergeRankPayload } from "../mergeRankApi";

// The signed-in user for each request.
let login = "quorra";
vi.mock("@/lib/server/actor", () => ({ resolveActor: async () => ({ login, token: null }) }));

// What GitHub says about each PR (the route checks bumps and prunes with it).
type Fake = { id: string; number: number; title: string; state: "OPEN" | "MERGED" | "CLOSED"; author: string; repo: string; queuePosition: number | null };
const github = new Map<string, Fake>();
const notified: string[] = [];
vi.mock("@/lib/server/mergeRank", () => ({
  lookupPulls: async (_token: string, ids: string[]) => ids.flatMap((id) => (github.has(id) ? [github.get(id)!] : [])),
  notifyBump: async (item: { repo: string; number: number }) => void notified.push(`${item.repo}#${item.number}`),
}));

const { POST } = await import("../../app/api/merge-rank/route");
const { registryBackend, readRegistry } = await import("../server/registry");
const { POST: proposeTeam } = await import("../../app/api/teams/proposals/route");

const REASON = "Customers can't check out until this lands";
let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "jw-rank-"));
  process.env.JETWALL_TEAM_STORE = "file";
  process.env.JETWALL_DATA_DIR = dir;
  process.env.JETWALL_ADMINS = "admin";
  process.env.GITHUB_TOKEN = "test-token";
  login = "quorra";
  github.clear();
  notified.length = 0;
  for (let n = 1; n <= 4; n++) github.set(`PR_${n}`, { id: `PR_${n}`, number: n, title: `PR ${n}`, state: "OPEN", author: "sam", repo: "encom/grid", queuePosition: null });
  await registryBackend()!.addRepos({ login: "admin", token: null }, ["encom/grid"]);
});
afterEach(async () => {
  for (const k of ["JETWALL_TEAM_STORE", "JETWALL_DATA_DIR", "JETWALL_ADMINS", "GITHUB_TOKEN"]) delete process.env[k];
  await rm(dir, { recursive: true, force: true });
});

const post = async (body: unknown, headers: Record<string, string> = {}) => {
  const res = await POST(new Request("http://jetwall.test/api/merge-rank", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as MergeRankPayload & { error?: string; conflict?: MergeRankPayload } };
};
const bump = (n: number, baseRev: number, extra: Record<string, unknown> = {}) =>
  post({ action: "bump", prId: `PR_${n}`, repo: "encom/grid", number: n, title: `PR ${n}`, reason: REASON, placement: { top: true }, baseRev, ...extra });
const order = async () => (await registryBackend()!.readPriorities()).items.map((i) => i.prId);
const file = async () => JSON.parse(await readFile(path.join(dir, "teams.json"), "utf8"));

describe("POST /api/merge-rank", () => {
  it("requires a 15–500 character reason", async () => {
    for (const reason of [undefined, "", "      ", "too short"]) {
      const res = await bump(1, 0, { reason });
      expect(res.status, String(reason)).toBe(400);
    }
    expect((await bump(1, 0, { reason: "x".repeat(501) })).json.error).toMatch(/under 500/);
    expect((await bump(1, 0, { reason: `   ${REASON}   ` })).status).toBe(200);
    expect((await registryBackend()!.readPriorities()).items[0].reason).toBe(REASON); // trimmed
  });

  it("places at the top or just above another prioritized PR", async () => {
    await bump(1, 0);
    await bump(2, 1);
    expect(await order()).toEqual(["PR_2", "PR_1"]);
    const res = await bump(3, 2, { placement: { above: "PR_1" } });
    expect(res.status).toBe(200);
    expect(res.json.priorities.map((i) => i.prId)).toEqual(["PR_2", "PR_3", "PR_1"]);
    expect(res.json.rev).toBe(3);
    expect((await bump(4, 3, { placement: { above: "PR_9" } })).status).toBe(400);
  });

  it("a stale baseRev gets 409 with the current list, and changes nothing", async () => {
    await bump(1, 0);
    const stale = await bump(2, 0);
    expect(stale.status).toBe(409);
    expect(stale.json.error).toMatch(/changed since you loaded it/);
    expect(stale.json.conflict).toMatchObject({ rev: 1, priorities: [expect.objectContaining({ prId: "PR_1" })] });
    expect(await order()).toEqual(["PR_1"]);
    expect((await post({ action: "remove", prId: "PR_1", reason: "not urgent", baseRev: 0 })).status).toBe(409);
  });

  it("move down and remove: the latest bumper, the author or an approver; nobody else", async () => {
    await bump(1, 0); // quorra moves up sam's PR
    await bump(2, 1);
    login = "clu"; // not involved
    const denied = await post({ action: "move-down", prId: "PR_2", reason: "not urgent", baseRev: 2 });
    expect(denied.status).toBe(403);
    expect((await post({ action: "remove", prId: "PR_2", reason: "not urgent", baseRev: 2 })).status).toBe(403);
    login = "quorra"; // bumped it
    expect((await post({ action: "move-down", prId: "PR_2", reason: "it can wait", baseRev: 2 })).status).toBe(200);
    expect(await order()).toEqual(["PR_1", "PR_2"]);
    login = "sam"; // the PR's author (from GitHub, not from the request)
    expect((await post({ action: "remove", prId: "PR_2", reason: "not needed", baseRev: 3 })).status).toBe(200);
    login = "admin"; // approver
    expect((await post({ action: "remove", prId: "PR_1", reason: "not needed", baseRev: 4 })).status).toBe(200);
    expect(await order()).toEqual([]);
    // Moving down / removing needs a reason too.
    expect((await post({ action: "remove", prId: "PR_1", reason: " ", baseRev: 5 })).status).toBe(400);
  });

  it("anyone may move up, but only open PRs in shared repos, and not ones in GitHub's merge queue", async () => {
    login = "clu";
    expect((await post({ action: "bump", prId: "PR_1", repo: "other/repo", number: 1, reason: REASON, placement: { top: true }, baseRev: 0 })).json.error).toMatch(/shared repo list/);
    github.set("PR_3", { ...github.get("PR_3")!, queuePosition: 2 });
    expect((await bump(3, 0)).json.error).toMatch(/merge queue \(#2\)/);
    github.set("PR_4", { ...github.get("PR_4")!, state: "MERGED" });
    expect((await bump(4, 0)).json.error).toMatch(/already merged/);
    expect((await bump(2, 0, { number: 9 })).json.error).toMatch(/doesn't match/);
    // The author comes from GitHub, whatever the browser sends.
    expect((await bump(1, 0, { author: "clu" })).status).toBe(200);
    expect((await registryBackend()!.readPriorities()).items[0]).toMatchObject({ author: "sam", by: "clu" });
    expect(notified).toEqual(["encom/grid#1"]);
  });

  it("refuses cross-site requests", async () => {
    expect((await bump(1, 0)).status).toBe(200);
    expect((await post({ action: "remove", prId: "PR_1", reason: "nope", baseRev: 1 }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ action: "remove", prId: "PR_1", reason: "nope", baseRev: 1 }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post({ action: "remove", prId: "PR_1", reason: "fine now", baseRev: 1 }, { origin: "http://jetwall.test", "sec-fetch-site": "same-origin" })).status).toBe(200);
  });

  it("writes one audit entry per change, and prunes merged or closed PRs into Recently merged", async () => {
    await bump(1, 0);
    await bump(2, 1);
    await post({ action: "move-down", prId: "PR_2", reason: "it can wait", baseRev: 2 });
    github.set("PR_1", { ...github.get("PR_1")!, state: "MERGED" });
    github.set("PR_2", { ...github.get("PR_2")!, state: "CLOSED" });
    const pruned = await post({ action: "prune", prIds: ["PR_1", "PR_2", "PR_3"] });
    expect(pruned.status).toBe(200);
    expect(pruned.json.priorities).toEqual([]);
    expect(pruned.json.recent.map((r) => [r.prId, r.state, r.reason])).toEqual([
      ["PR_1", "MERGED", REASON],
      ["PR_2", "CLOSED", REASON], // the reason it was prioritized
    ]);
    const { audit } = (await file()).priorities;
    expect(audit.map((a: { action: string; by: string; pr: string; reason: string }) => [a.action, a.by, a.pr, a.reason])).toEqual([
      ["bump", "quorra", "encom/grid#1", REASON],
      ["bump", "quorra", "encom/grid#2", REASON],
      ["move-down", "quorra", "encom/grid#2", "it can wait"],
      ["prune", "quorra", "encom/grid#1", "merged"],
      ["prune", "quorra", "encom/grid#2", "closed"],
    ]);
  });

  it("loads a doc written before priorities existed, and never touches teams, repos or the team audit", async () => {
    login = "admin";
    const team = { ...newTeam("Grid", ["sam"]), id: "grid", slackWebhookUrl: "https://hooks.slack.com/services/T0/B0/secret" };
    expect((await proposeTeam(new Request("http://x/api/teams/proposals", { method: "POST", body: JSON.stringify({ kind: "create", team, apply: true }) }))).status).toBe(200);
    const before = await file();
    delete before.priorities; // as written by an older jetwall
    await writeFile(path.join(dir, "teams.json"), JSON.stringify(before));

    expect(await registryBackend()!.readPriorities()).toEqual({ rev: 0, items: [], recent: [], audit: [] });
    expect((await readRegistry({ login, token: null })).teams).toHaveLength(1);
    expect((await bump(1, 0)).status).toBe(200);
    const after = await file();
    expect(after.teams).toEqual(before.teams);
    expect(after.repos).toEqual(before.repos);
    expect(after.audit).toEqual(before.audit);
    expect(after.proposals).toEqual(before.proposals);
    expect(after.priorities.items).toHaveLength(1);
  });
});
