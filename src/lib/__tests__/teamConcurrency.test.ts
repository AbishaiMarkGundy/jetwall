import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newTeam, type Team } from "../config";
import { applyTeamPatch, channelError, diffTeam, parseTeamPatch, REDACTED_WEBHOOK, type TeamRegistryPayload } from "../teamRegistry";

// The signed-in user for each request.
let login = "admin";
vi.mock("@/lib/server/actor", () => ({ resolveActor: async () => ({ login, token: null }) }));

const { POST: propose } = await import("../../app/api/teams/proposals/route");
const { POST: decide } = await import("../../app/api/teams/proposals/[id]/route");
// What GET /api/teams returns (the route itself needs a live Next.js request scope).
const { readRegistry } = await import("../server/registry");

const HOOK = "https://hooks.slack.com/services/T000/B000/team-secret";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "jw-teams-"));
  process.env.JETWALL_TEAM_STORE = "file";
  process.env.JETWALL_DATA_DIR = dir;
  process.env.JETWALL_ADMINS = "admin";
  login = "admin";
});
afterEach(async () => {
  delete process.env.JETWALL_TEAM_STORE;
  delete process.env.JETWALL_DATA_DIR;
  delete process.env.JETWALL_ADMINS;
  await rm(dir, { recursive: true, force: true });
});

const post = async (body: unknown) => {
  const res = await propose(new Request("http://x/api/teams/proposals", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, json: await res.json() };
};
const registry = async (): Promise<TeamRegistryPayload> => JSON.parse(JSON.stringify(await readRegistry({ login, token: null })));
const stored = async (): Promise<{ teams: Team[] }> => JSON.parse(await readFile(path.join(dir, "teams.json"), "utf8"));

/** A shared team with members, a webhook, a channel and a custom sprint: rev 1. */
async function seed() {
  const team: Team = {
    ...newTeam("Platform", ["mira", "dex"]),
    id: "platform",
    slackChannel: "#platform",
    slackWebhookUrl: HOOK,
    sprint: { lengthDays: 10, anchor: "2026-11-02", namePrefix: "Cycle" },
  };
  expect((await post({ kind: "create", team, apply: true })).status).toBe(200);
  return (await registry()).teams[0];
}

describe("team saves: revisions, partial updates, webhooks, audit", () => {
  it("a save based on an old rev gets 409 with the current team, and changes nothing", async () => {
    const opened = await seed(); // two people open Settings at rev 1
    expect(opened.rev).toBe(1);
    expect((await post({ kind: "update", teamId: "platform", baseRev: 1, patch: { members: ["mira", "dex", "noor"] }, apply: true })).status).toBe(200);
    const stale = await post({ kind: "update", teamId: "platform", baseRev: 1, patch: { name: "Platform Eng" }, apply: true });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe("This team changed since you opened it");
    expect(stale.json.conflict.current).toMatchObject({ rev: 2, members: ["mira", "dex", "noor"], slackWebhookUrl: REDACTED_WEBHOOK });
    expect((await stored()).teams[0]).toMatchObject({ name: "Platform", rev: 2 });
    // Deletes are checked too.
    expect((await post({ kind: "delete", teamId: "platform", baseRev: 1, apply: true })).status).toBe(409);
    // Approving a proposal made before a newer save: 409, team untouched.
    login = "dex";
    const p = await post({ kind: "update", teamId: "platform", baseRev: 2, patch: { name: "Platform Core" } });
    login = "admin";
    await post({ kind: "update", teamId: "platform", baseRev: 2, patch: { githubTeam: "org/platform" }, apply: true });
    const res = await decide(new Request("http://x", { method: "POST", body: JSON.stringify({ decision: "approve" }) }), { params: Promise.resolve({ id: p.json.proposal.id }) });
    expect(res.status).toBe(409);
    expect((await stored()).teams[0].name).toBe("Platform");
  });

  it("a partial update leaves every other field exactly as stored", async () => {
    await seed();
    const before = (await stored()).teams[0];
    const res = await post({ kind: "update", teamId: "platform", baseRev: 1, patch: { notify: { ...before.notify, stale: false } }, apply: true });
    expect(res.status).toBe(200);
    const after = (await stored()).teams[0];
    expect(after.notify.stale).toBe(false);
    expect({ ...after, notify: before.notify, rev: 1 }).toEqual(before);
  });

  it("a blank or missing webhook never erases the stored one; removing it is explicit and approver-only", async () => {
    await seed();
    await post({ kind: "update", teamId: "platform", baseRev: 1, patch: { name: "Platform", slackWebhookUrl: "", members: ["mira"] }, apply: true });
    await post({ kind: "update", teamId: "platform", baseRev: 2, patch: { slackWebhookUrl: REDACTED_WEBHOOK, members: ["mira", "dex"] }, apply: true });
    expect((await stored()).teams[0].slackWebhookUrl).toBe(HOOK);

    login = "dex"; // not an approver
    const proposal = await post({ kind: "update", teamId: "platform", baseRev: 3, patch: { removeWebhook: true } });
    expect(proposal.status).toBe(422);
    expect(proposal.json.error).toMatch(/Only approvers/);
    login = "admin";
    expect((await post({ kind: "update", teamId: "platform", baseRev: 3, patch: { removeWebhook: true }, apply: true })).status).toBe(200);
    expect((await stored()).teams[0].slackWebhookUrl).toBe("");
  });

  it("rejects user, workspace, enterprise and DM IDs as a Slack channel", async () => {
    await seed();
    for (const bad of ["U012ABCDEF", "W012ABCDEF", "T012ABCDEF", "E012ABCDEF", "D012ABCDEF", "general chat"]) {
      const res = await post({ kind: "update", teamId: "platform", baseRev: 1, patch: { slackChannel: bad }, apply: true });
      expect(res.status, bad).toBe(400);
      expect(res.json.error).toMatch(/channel/);
    }
    expect((await post({ kind: "create", team: { ...newTeam("Web"), slackChannel: "U012ABCDEF" }, apply: true })).status).toBe(400);
    for (const ok of ["C012ABCDEF", "G012ABCDEF", "#web-team", ""]) expect(channelError(ok), ok).toBeNull();
    expect((await post({ kind: "update", teamId: "platform", baseRev: 1, patch: { slackChannel: "C012ABCDEF" }, apply: true })).status).toBe(200);
  });

  it("writes one audit entry per change: who, which team, which fields, never a secret", async () => {
    await seed();
    await post({ kind: "update", teamId: "platform", baseRev: 1, patch: { members: ["mira"], slackWebhookUrl: "https://hooks.slack.com/services/T000/B000/new-secret" }, apply: true });
    login = "dex";
    const p = await post({ kind: "update", teamId: "platform", baseRev: 2, patch: { name: "Platform Eng" } });
    login = "admin";
    await decide(new Request("http://x", { method: "POST", body: JSON.stringify({ decision: "approve" }) }), { params: Promise.resolve({ id: p.json.proposal.id }) });
    await post({ kind: "delete", teamId: "platform", baseRev: 3, apply: true });

    const { audit } = await registry();
    expect(audit!.map((e) => [e.action, e.by, e.proposedBy ?? null, e.fields])).toEqual([
      ["delete", "admin", null, ["deleted"]],
      ["update", "admin", "dex", ["name"]],
      ["update", "admin", null, ["members", "slackWebhookUrl (set)"]],
      ["create", "admin", null, ["created", "slackWebhookUrl (set)"]],
    ]);
    const raw = await readFile(path.join(dir, "teams.json"), "utf8");
    expect(JSON.stringify(JSON.parse(raw).audit)).not.toMatch(/hooks\.slack\.com|secret/);
    expect(JSON.stringify(await registry())).not.toMatch(/hooks\.slack\.com/);
  });

  it("keeps only the last 200 audit entries", async () => {
    await seed();
    for (let rev = 1; rev <= 205; rev++) await post({ kind: "update", teamId: "platform", baseRev: rev, patch: { name: `Platform ${rev}` }, apply: true });
    const { audit } = await registry();
    expect(audit).toHaveLength(200);
    expect(audit![0].fields).toEqual(["name"]);
  });
});

describe("browser patches", () => {
  const base: Team = { ...newTeam("Platform", ["mira"]), id: "platform", slackWebhookUrl: REDACTED_WEBHOOK, rev: 4 };

  it("send only the fields the user changed", () => {
    const draft = { ...base, members: ["mira", "dex"] };
    expect(diffTeam(base, draft)).toEqual({ members: ["mira", "dex"] });
    expect(diffTeam(base, { ...base })).toEqual({});
    // The redacted placeholder or a blank field is never a new webhook.
    expect(diffTeam(base, { ...base, slackWebhookUrl: "" })).toEqual({});
    expect(diffTeam(base, { ...base, slackWebhookUrl: HOOK })).toEqual({ slackWebhookUrl: HOOK });
    expect(diffTeam(base, base, { removeWebhook: true })).toEqual({ removeWebhook: true });
  });

  it("are validated, and merge without touching other fields", () => {
    expect(parseTeamPatch({ name: "  " })).toEqual({ error: "A team needs a name" });
    expect(parseTeamPatch({ slackWebhookUrl: "https://evil.example/x" })).toMatchObject({ error: expect.stringMatching(/hooks\.slack\.com/) });
    expect(parseTeamPatch({ members: ["ok", "not ok!"], surprise: 1 })).toEqual({ patch: { members: ["ok"] } });
    const merged = applyTeamPatch({ ...base, slackWebhookUrl: HOOK }, { members: ["x"], slackWebhookUrl: "" });
    expect(merged).toEqual({ ...base, slackWebhookUrl: HOOK, members: ["x"] });
  });
});
