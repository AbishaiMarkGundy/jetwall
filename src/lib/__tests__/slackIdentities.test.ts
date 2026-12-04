import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SLA, newTeam, type Team } from "../config";
import { buildDigestMessage, buildTeamDigest } from "../digest";
import type { Nudge } from "../nudges";
import { buildNudgeMessage, buildNudgePlainText } from "../slack/blocks";
import { cleanHandle, resolveMembers, slackIdError } from "../slackIdentity";
import type { SlackIdentitiesPayload, SlackIdentityImportResult } from "../slackIdentityApi";
import { pr, T0 } from "./fixtures";

// The signed-in user for each request.
let login = "admin";
vi.mock("@/lib/server/actor", () => ({ resolveActor: async () => ({ login, token: null }) }));

const { POST, } = await import("../../app/api/slack/identities/route");
const { POST: proposeTeam } = await import("../../app/api/teams/proposals/route");
const { registryBackend } = await import("../server/registry");
const { deliverNudge, postChannelMessage } = await import("../slack/send");

const MARKUP = /[*_`]|<[^>]*\|[^>]*>|<@/;
let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "jw-ids-"));
  process.env.JETWALL_TEAM_STORE = "file";
  process.env.JETWALL_DATA_DIR = dir;
  process.env.JETWALL_ADMINS = "admin";
  login = "admin";
  // Platform: alice + bob. Web: carol.
  for (const team of [{ ...newTeam("Platform", ["alice", "bob"]), id: "platform" }, { ...newTeam("Web", ["carol"]), id: "web" }]) {
    const res = await proposeTeam(new Request("http://x/api/teams/proposals", { method: "POST", body: JSON.stringify({ kind: "create", team, apply: true }) }));
    expect(res.status).toBe(200);
  }
});
afterEach(async () => {
  for (const k of ["JETWALL_TEAM_STORE", "JETWALL_DATA_DIR", "JETWALL_ADMINS"]) delete process.env[k];
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

const post = async (body: unknown) => {
  const res = await POST(new Request("http://x/api/slack/identities", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as SlackIdentitiesPayload & SlackIdentityImportResult & { error?: string; conflict?: SlackIdentitiesPayload } };
};
const rev = async () => (await registryBackend()!.readIdentities()).identities.rev;
const set = async (who: string, slackId: string, extra: Record<string, unknown> = {}) => post({ login: who, slackId, baseRev: await rev(), ...extra });
const file = async () => JSON.parse(await readFile(path.join(dir, "teams.json"), "utf8"));

describe("Slack member IDs", () => {
  it("accepts U… and W… IDs, and explains workspace/channel IDs and other junk", () => {
    expect(slackIdError("U012ABCDEF")).toBeNull();
    expect(slackIdError(" W0123456 ")).toBeNull();
    for (const id of ["E012ABCDEF", "T012ABCDEF", "C012ABCDEF"]) {
      expect(slackIdError(id), id).toBe("That's a workspace/channel ID; copy the member ID from the person's Slack profile");
    }
    expect(slackIdError("u012abcdef")).toMatch(/uppercase/);
    expect(slackIdError("@dana")).toMatch(/handle/);
    expect(slackIdError("hello")).toMatch(/isn't a Slack member ID/);
    expect(slackIdError("")).toMatch(/Enter/);
    expect(cleanHandle("@x")).toBe("x");
    expect(cleanHandle("  @@dana.k ")).toBe("dana.k");
  });

  it("resolves shared identities first, then the server's config, then the browser's map", () => {
    const merged = resolveMembers(
      { alice: { slackId: "USHARED01" } },
      { Alice: { slackId: "USERVER01" }, Bob: { slackId: "USERVER02" } },
      { alice: { slackId: "UBROWSER1" }, bob: { slackId: "UBROWSER2" }, carol: { slackId: "UBROWSER3" }, dave: {} },
    );
    expect(merged).toEqual({ alice: { slackId: "USHARED01" }, bob: { slackId: "USERVER02" }, carol: { slackId: "UBROWSER3" } });
  });
});

describe("POST /api/slack/identities", () => {
  it("anyone sets their own; teammates set each other's; approvers anyone; others get 403", async () => {
    login = "carol"; // self
    expect((await set("carol", "U0CAROL01", { handle: "@carol" })).status).toBe(200);
    login = "alice"; // teammate on Platform
    expect((await set("bob", "U0BOB0001")).status).toBe(200);
    const other = await set("carol", "U0CAROL02"); // carol isn't on alice's team
    expect(other.status).toBe(403);
    expect(other.json.error).toMatch(/isn't on any of your teams/);
    login = "admin"; // approver
    expect((await set("carol", "U0CAROL03")).status).toBe(200);
    // Removing someone else's needs an approver, even a teammate's.
    login = "alice";
    expect((await post({ login: "bob", remove: true, baseRev: await rev() })).status).toBe(403);
    login = "bob";
    expect((await post({ login: "bob", remove: true, baseRev: await rev() })).status).toBe(200);
    const { members } = (await registryBackend()!.readIdentities()).identities;
    expect(members).toEqual({ carol: expect.objectContaining({ slackId: "U0CAROL03", handle: "carol", updatedBy: "admin" }) });
  });

  it("rejects bad IDs with the right message", async () => {
    const res = await set("admin", "T012ABCDEF");
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("That's a workspace/channel ID; copy the member ID from the person's Slack profile");
  });

  it("a stale baseRev gets 409 with the current map, and changes nothing", async () => {
    await set("alice", "U0ALICE01");
    const stale = await post({ login: "bob", slackId: "U0BOB0001", baseRev: 0 });
    expect(stale.status).toBe(409);
    expect(stale.json.conflict).toMatchObject({ rev: 1, identities: { alice: { slackId: "U0ALICE01" } } });
    expect(Object.keys((await registryBackend()!.readIdentities()).identities.members)).toEqual(["alice"]);
  });

  it("audits field names only, never values", async () => {
    await set("alice", "U0ALICE01");
    await set("alice", "U0ALICE02", { handle: "ally" });
    await post({ login: "alice", remove: true, baseRev: await rev() });
    const { audit } = (await file()).slackIdentities;
    expect(audit.map((a: { by: string; login: string; field: string }) => [a.by, a.login, a.field])).toEqual([
      ["admin", "alice", "slackId (set)"],
      ["admin", "alice", "slackId (changed)"],
      ["admin", "alice", "handle (set)"],
      ["admin", "alice", "slackId (removed)"],
      ["admin", "alice", "handle (removed)"],
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/U0ALICE|ally/);
  });

  it("loads a doc written before identities existed, and never touches teams, repos, priorities or audits", async () => {
    const before = await file();
    delete before.slackIdentities;
    before.priorities = { rev: 2, items: [], recent: [], audit: [] };
    await writeFile(path.join(dir, "teams.json"), JSON.stringify(before));
    expect((await registryBackend()!.readIdentities()).identities).toEqual({ rev: 0, members: {}, primaryTeams: {}, audit: [] });
    expect((await set("alice", "U0ALICE01")).status).toBe(200);
    const after = await file();
    for (const k of ["teams", "repos", "proposals", "audit", "priorities"]) expect(after[k], k).toEqual(before[k]);
  });

  it("imports a browser's local map: only logins on a team, each validated, in one revision", async () => {
    login = "alice";
    const res = await post({
      import: [
        { login: "bob", slackId: "U0BOB0001" },
        { login: "alice", slackId: "U0ALICE01" },
        { login: "stranger", slackId: "U0STRANG1" },
        { login: "carol", slackId: "U0CAROL01" }, // on a team, but not alice's
        { login: "bob", slackId: "C0CHANNEL1" },
      ],
      baseRev: 0,
    });
    expect(res.status).toBe(200);
    expect(res.json.imported).toEqual(["bob", "alice"]);
    expect(res.json.rejected.map((r) => [r.login, r.reason.split(";")[0].split(".")[0]])).toEqual([
      ["stranger", "Not on any team"],
      ["carol", "You can set Slack IDs for yourself and people on your teams"],
      ["bob", "That's a workspace/channel ID"],
    ]);
    expect(res.json.rev).toBe(1);
  });
});

// ── Delivery through Slack workflows ─────────────────────────────────────────

const WORKFLOW = "https://hooks.slack.com/triggers/T0/123/secret";
const nudge = (extra: Partial<Nudge> = {}): Nudge => ({
  kind: "STALE_PR",
  prId: "PR_1",
  repo: "org/app",
  number: 42,
  title: "Add retries",
  url: "https://github.com/org/app/pull/42",
  author: "alice",
  recipients: ["bob", "carol", "dave"],
  teams: [],
  reason: "Waiting on review",
  idleHours: 30,
  ...extra,
});
const target = { botToken: null, webhookUrl: WORKFLOW, fallbackChannel: null };

describe("workflow delivery", () => {
  let posts: Record<string, unknown>[] = [];
  beforeEach(() => {
    posts = [];
    requireUser = false;
    // With requireUser, like a workflow whose `user` variable is required: posts without it fail.
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      posts.push(body);
      return requireUser && !body.user ? new Response("invalid_workflow_input", { status: 400 }) : new Response("ok");
    });
  });
  let requireUser = false;

  it("one post per recipient with their member ID in `user`; unmapped get '@login', fail, and don't stop the rest", async () => {
    requireUser = true;
    const members = { bob: { slackId: "U0BOB0001" }, dave: { slackId: "U0DAVE001" } };
    const r = await deliverNudge(nudge(), members, target, { workflowMentions: "user-variable", appUrl: "https://jw.example" });
    expect(posts.map((p) => p.user ?? null)).toEqual(["U0BOB0001", null, "U0DAVE001"]);
    expect(posts.every((p) => p.text === posts[0].text || String(p.text).startsWith("@carol "))).toBe(true);
    expect(String(posts[1].text)).toMatch(/^@carol ⏳ Stale PR alert · org\/app#42\n/);
    expect(r.deliveries.map((d) => [d.recipient, d.ok, d.mentioned])).toEqual([
      ["bob", true, true],
      ["carol", false, false],
      ["dave", true, true],
    ]);
    expect(r.deliveries[1].error).toBe("no Slack ID for carol; add it in Settings → Teams");
  });

  it("text-only teams get today's single post with @logins", async () => {
    const r = await deliverNudge(nudge(), { bob: { slackId: "U0BOB0001" } }, target, { workflowMentions: "text-only" });
    expect(posts).toHaveLength(1);
    expect(Object.keys(posts[0])).toEqual(["text"]);
    expect(String(posts[0].text)).toMatch(/^@bob @carol @dave ⏳ Stale PR alert/);
    expect(r.deliveries.map((d) => d.mentioned)).toEqual([false, false, false]);
  });

  it("digests send only `text`, in plain text", async () => {
    const team: Team = { ...newTeam("Platform", ["bob"]), id: "platform" };
    const open = [pr({ id: "PR_9", number: 9, title: "Fix *bold* claims", reviewRequests: [{ kind: "user", login: "bob" }], updatedAt: new Date(T0 - 3_600_000).toISOString() })];
    const d = buildTeamDigest(team, open, [], DEFAULT_SLA, T0);
    const msg = buildDigestMessage(d, (l) => `<@${l}>`, "https://jw.example", (l) => `@${l}`);
    await postChannelMessage(msg, { botToken: null, channel: null, webhookUrl: WORKFLOW });
    expect(Object.keys(posts[0])).toEqual(["text"]);
    const text = String(posts[0].text);
    expect(text).toContain("grid#9 Fix *bold* claims → @bob"); // the title is content, shown as-is
    expect(text.replace("*bold*", "")).not.toMatch(MARKUP);
    expect(text).toContain("\n  https://github.com/encom/grid/pull/1");
    expect(text).toContain("Sprint board: https://jw.example/board?team=platform");
  });
});

describe("plain text for workflows", () => {
  it("has no mrkdwn or <url|label>, links on their own lines, and never '?h'", () => {
    const text = buildNudgePlainText(
      nudge({ kind: "UNADDRESSED_COMMENTS", threads: [{ url: "https://github.com/org/app/pull/42#c1", path: "src/a.ts", excerpt: "see <https://x.dev|docs>", author: "bob" }] }),
      { appUrl: "https://jw.example/" },
    );
    expect(text).not.toMatch(MARKUP);
    expect(text.split("\n")).toEqual([
      "💬 Unaddressed comments · org/app#42",
      "Add retries",
      "1 unresolved review thread(s) waiting on a reply · by alice",
      "- src/a.ts: bob: see docs (https://x.dev)",
      "  https://github.com/org/app/pull/42#c1",
      "PR: https://github.com/org/app/pull/42",
      "jetwall: https://jw.example/inbox",
    ]);
    const stale = buildNudgePlainText(nudge({ idleHours: undefined }));
    expect(stale).toContain("Waiting on review · by alice");
    expect(stale).not.toContain("?h");
    expect(buildNudgePlainText(nudge())).toContain("Waiting on review for 30h · by alice");
    // The mrkdwn version (bot path) doesn't show "?h" either.
    expect(JSON.stringify(buildNudgeMessage(nudge({ idleHours: undefined }), ["@bob"]))).not.toContain("?h");
  });
});
