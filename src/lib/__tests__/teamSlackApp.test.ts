import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SLA, newTeam, parseTeam, type Team } from "../config";
import type { Nudge } from "../nudges";
import { migrateWorkspace, parseIdentities, resolveMembers, type SlackIdentities } from "../slackIdentity";
import { identityFor } from "../slackIdentityApi";
import { SLACK_APP_SCOPES, slackAppManifest, slackAppName } from "../slackApp";
import { diffTeam, patchFields, REDACTED_BOT_TOKEN } from "../teamRegistry";
import { pr } from "./fixtures";

// ── Fakes ────────────────────────────────────────────────────────────────────

// Slack's Web API: one fake client per token. Every call is recorded with the token
// it was made with; responses are scripted per token.
const slack = vi.hoisted(() => {
  const err = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(`An API error occurred: ${code}`), { data: { ok: false, error: code, ...extra } });
  return {
    err,
    calls: [] as { token: string; method: string; args: Record<string, unknown> }[],
    /** token → auth.test result (or an Error to throw). Default: workspace TDEFAULT01. */
    auth: {} as Record<string, Record<string, unknown> | Error>,
    /** token → chat.postMessage error. */
    postError: {} as Record<string, Error>,
    /** email → member ID for users.lookupByEmail. */
    emails: {} as Record<string, string>,
  };
});
vi.mock("@slack/web-api", () => ({
  WebClient: class {
    constructor(private token: string) {}
    private rec(method: string, args: Record<string, unknown> = {}) {
      slack.calls.push({ token: this.token, method, args });
    }
    auth = {
      test: async () => {
        this.rec("auth.test");
        const r = slack.auth[this.token];
        if (r instanceof Error) throw r;
        return r ?? { ok: true, team_id: "TDEFAULT01", team: "Default WS", user_id: "UBOTDEFLT", user: "jetwall" };
      },
    };
    chat = {
      postMessage: async (args: Record<string, unknown>) => {
        this.rec("chat.postMessage", args);
        const e = slack.postError[this.token];
        if (e) throw e;
        return { ok: true };
      },
    };
    users = {
      lookupByEmail: async (args: { email: string }) => {
        this.rec("users.lookupByEmail", args);
        const id = slack.emails[args.email];
        if (!id) throw slack.err("users_not_found");
        return { ok: true, user: { id } };
      },
    };
  },
}));

// GitHub (digests): one open PR in acme/api waiting on bob.
vi.mock("@/lib/github/fetchers", async (orig) => ({
  ...(await orig<typeof import("@/lib/github/fetchers")>()),
  createGitHubClient: () => ({}),
  fetchScopedPullRequests: async () => ({ pulls: [pr({ repo: "acme/api", url: "https://github.com/acme/api/pull/1", author: { login: "alice", avatarUrl: "" }, reviewRequests: [{ kind: "user", login: "bob" }] })], errors: [] }),
  fetchMergedHistory: async () => ({ merged: [], errors: [] }),
}));

let login = "admin";
vi.mock("@/lib/server/actor", () => ({ resolveActor: async () => ({ login, token: null }) }));

const { POST: proposeTeam } = await import("../../app/api/teams/proposals/route");
const { POST: decideProposal } = await import("../../app/api/teams/proposals/[id]/route");
const { POST: verifyRoute } = await import("../../app/api/teams/slack-bot/verify/route");
const { POST: nudgeRoute } = await import("../../app/api/slack/nudge/route");
const { readRegistry, registryBackend } = await import("../server/registry");
const { deliverNudge, NO_DESTINATION, resetEmailLookupCache, routeNudge, teamDestination } = await import("../slack/send");
const { redactTokens, resetServerWorkspaceCache, slackHint, TEST_MESSAGE } = await import("../slack/workspace");
const { runDigests } = await import("../server/digests");

const TOKEN_A = "xoxb-team-a-000000000001";
const TOKEN_A2 = "xoxb-team-a-000000000002";
const SERVER_TOKEN = "xoxb-server-00000000001";
const WS_A = { ok: true, team_id: "TTEAMA0001", team: "Team A WS", user_id: "UBOTTEAMA", user: "jetwall-platform" };
const WS_SERVER = { ok: true, team_id: "TSERVER001", team: "Server WS", user_id: "UBOTSERVER", user: "jetwall" };

const team = (id: string, members: string[], extra: Partial<Team> = {}): Team => ({ ...newTeam(id, members), id, ...extra });

const nudge = (recipients: string[], extra: Partial<Nudge> = {}): Nudge => ({
  kind: "STALE_PR",
  prId: "PR_1",
  repo: "acme/api",
  number: 7,
  title: "Add retries",
  url: "https://github.com/acme/api/pull/7",
  author: "alice",
  recipients,
  teams: [],
  reason: "Waiting on review for 30h",
  ...extra,
});

const targetOf = (r: ReturnType<typeof routeNudge>) => {
  if (r.kind === "skipped") throw new Error("skipped");
  return r.target;
};

const posts = () => slack.calls.filter((c) => c.method === "chat.postMessage");

beforeEach(() => {
  slack.calls = [];
  slack.auth = { [TOKEN_A]: WS_A, [SERVER_TOKEN]: WS_SERVER };
  slack.postError = {};
  slack.emails = {};
  resetServerWorkspaceCache();
  resetEmailLookupCache();
  login = "admin";
});

// ── Shared registry (file store) ─────────────────────────────────────────────

describe("a team's Slack app token in the shared registry", () => {
  let dir = "";
  const doc = async () => JSON.parse(await readFile(path.join(dir, "teams.json"), "utf8"));
  const stored = async (id: string) => (await registryBackend()!.read(null)).teams.find((t) => t.id === id)!;
  const change = async (body: Record<string, unknown>) => {
    const res = await proposeTeam(new Request("http://x/api/teams/proposals", { method: "POST", body: JSON.stringify(body) }));
    return { status: res.status, json: await res.json() };
  };
  const update = async (teamId: string, patch: Record<string, unknown>, apply = true) => change({ kind: "update", teamId, baseRev: (await stored(teamId)).rev, patch, apply });
  const verify = async (body: Record<string, unknown>) => {
    const res = await verifyRoute(new Request("http://x/api/teams/slack-bot/verify", { method: "POST", body: JSON.stringify(body) }));
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text), text };
  };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "jw-slackapp-"));
    process.env.JETWALL_TEAM_STORE = "file";
    process.env.JETWALL_DATA_DIR = dir;
    process.env.JETWALL_ADMINS = "admin";
    for (const t of [team("platform", ["alice", "carol"], { slackChannel: "#platform" }), team("web", ["bob"])]) {
      expect((await change({ kind: "create", team: t, apply: true })).status).toBe(200);
    }
  });
  afterEach(async () => {
    for (const k of ["JETWALL_TEAM_STORE", "JETWALL_DATA_DIR", "JETWALL_ADMINS", "SLACK_BOT_TOKEN"]) delete process.env[k];
    await rm(dir, { recursive: true, force: true });
  });

  it("is checked with Slack before it's saved, then only ever shown as a placeholder", async () => {
    expect((await update("platform", { slackBotToken: TOKEN_A })).status).toBe(200);
    expect(slack.calls.map((c) => [c.method, c.token])).toEqual([["auth.test", TOKEN_A]]);
    const t = await stored("platform");
    expect(t.slackBotToken).toBe(TOKEN_A);
    expect(t.slackWorkspace).toEqual({ id: "TTEAMA0001", name: "Team A WS", botUserId: "UBOTTEAMA" });
    // Browsers: the placeholder, never the token.
    const text = JSON.stringify(await readRegistry({ login: "carol", token: null }));
    expect(text).not.toContain("xoxb-");
    expect(JSON.parse(text).teams.find((x: Team) => x.id === "platform")).toMatchObject({ slackBotToken: REDACTED_BOT_TOKEN, slackWorkspace: { name: "Team A WS" } });
    // The audit says what changed, not the value.
    const audit = (await doc()).audit;
    expect(audit.at(-1).fields).toEqual(["Slack bot (set)"]);
    expect(JSON.stringify(audit)).not.toContain("xoxb-");
  });

  it("saving with the placeholder keeps the stored token; diffTeam sends no token unless a new one is typed", async () => {
    await update("platform", { slackBotToken: TOKEN_A });
    const browser = { ...parseTeam(await stored("platform"))!, slackBotToken: REDACTED_BOT_TOKEN };
    const draft = { ...browser, name: "Platform Eng" };
    const patch = diffTeam(browser, draft);
    expect(patch).toEqual({ name: "Platform Eng" });
    expect(patchFields(diffTeam(browser, { ...draft, slackBotToken: TOKEN_A2 }))).toEqual(["name", "Slack bot (set)"]);
    expect(patchFields(diffTeam(browser, draft, { removeSlackBot: true }))).toEqual(["name", "Slack bot (removed)"]);
    // A placeholder sent as the patch value is ignored too.
    expect((await update("platform", { name: "Platform Eng", slackBotToken: REDACTED_BOT_TOKEN })).status).toBe(200);
    expect((await stored("platform")).slackBotToken).toBe(TOKEN_A);
  });

  it("only the team's members or an approver can set or remove it", async () => {
    login = "bob"; // on web, not platform
    const denied = await update("platform", { slackBotToken: TOKEN_A }, false);
    expect(denied.status).toBe(403);
    expect(denied.json.error).toBe("Only platform's members or an approver can change its Slack app");
    expect((await update("platform", { removeSlackBot: true }, false)).status).toBe(403);
    // A member proposes it; the proposal browsers see carries the placeholder.
    login = "carol";
    const proposed = await update("platform", { slackBotToken: TOKEN_A }, false);
    expect(proposed.status).toBe(200);
    expect(JSON.stringify(proposed.json)).not.toContain("xoxb-");
    expect(proposed.json.proposal.patch.slackBotToken).toBe(REDACTED_BOT_TOKEN);
    // An approver approves: checked with Slack, then stored.
    login = "admin";
    const res = await decideProposal(new Request(`http://x/api/teams/proposals/${proposed.json.proposal.id}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) }), {
      params: Promise.resolve({ id: proposed.json.proposal.id }),
    });
    expect(res.status).toBe(200);
    expect(slack.calls.map((c) => c.method)).toEqual(["auth.test"]);
    expect(await stored("platform")).toMatchObject({ slackBotToken: TOKEN_A, slackWorkspace: { id: "TTEAMA0001" } });
    // Removing it clears the workspace too.
    expect((await update("platform", { removeSlackBot: true })).status).toBe(200);
    expect(await stored("platform")).toMatchObject({ slackBotToken: "", slackWorkspace: null });
    expect((await doc()).audit.at(-1).fields).toEqual(["Slack bot (removed)"]);
  });

  it("a token Slack rejects isn't saved, and the error names the fix without echoing the token", async () => {
    slack.auth[TOKEN_A2] = slack.err("invalid_auth");
    const res = await update("platform", { slackBotToken: TOKEN_A2 });
    expect(res.status).toBe(422);
    expect(res.json.error).toBe("Slack didn't accept the bot token (invalid_auth): Reinstall the app to your workspace and paste the new Bot User OAuth Token (xoxb-…)");
    expect((await stored("platform")).slackBotToken).toBe("");
    // A malformed token never reaches Slack.
    const bad = await update("platform", { slackBotToken: "xoxp-user-token-123456" });
    expect(bad.status).toBe(400);
    expect(slack.calls).toHaveLength(1);
  });

  it("Verify: checks the stored token and records its workspace without a new rev", async () => {
    await update("platform", { slackBotToken: TOKEN_A });
    slack.auth[TOKEN_A] = { ...WS_A, team: "Renamed WS" };
    const rev = (await stored("platform")).rev;
    const res = await verify({ teamId: "platform", action: "verify" });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, workspace: { id: "TTEAMA0001", name: "Renamed WS" }, botUserId: "UBOTTEAMA", shared: false });
    expect(await stored("platform")).toMatchObject({ rev, slackWorkspace: { name: "Renamed WS" } });
    expect((await doc()).audit.at(-1).fields).toEqual(["Slack workspace verified"]);
    expect(res.text).not.toContain("xoxb-");
  });

  it("Verify: a typed token is checked but not saved; non-members get 403", async () => {
    const res = await verify({ teamId: "platform", token: TOKEN_A, action: "verify" });
    expect(res.json).toMatchObject({ ok: true, workspace: { name: "Team A WS" } });
    expect((await stored("platform")).slackBotToken).toBe("");
    login = "bob";
    expect((await verify({ teamId: "platform", token: TOKEN_A, action: "verify" })).status).toBe(403);
  });

  it("Send test message posts once to the team channel with the team's token", async () => {
    await update("platform", { slackBotToken: TOKEN_A });
    slack.calls = [];
    const res = await verify({ teamId: "platform", action: "test" });
    expect(res.json.ok).toBe(true);
    expect(posts()).toEqual([{ token: TOKEN_A, method: "chat.postMessage", args: { channel: "#platform", text: TEST_MESSAGE } }]);
    expect(TEST_MESSAGE).toBe("Jetwall is connected to this channel");
  });

  it("Send test message with no team app uses the shared app, only in the same workspace", async () => {
    process.env.SLACK_BOT_TOKEN = SERVER_TOKEN;
    const res = await verify({ teamId: "platform", action: "test" });
    expect(res.json).toMatchObject({ ok: true, shared: true });
    expect(posts().map((p) => p.token)).toEqual([SERVER_TOKEN]);
    expect(res.text).not.toContain("xoxb-");
  });

  it.each([
    ["not_in_channel", {}, "Invite the app to the channel: /invite @jetwall-platform"],
    ["channel_not_found", {}, "Invite the app to the channel: /invite @jetwall-platform"],
    ["missing_scope", { needed: "chat:write" }, "Add the chat:write scope under OAuth & Permissions → Bot Token Scopes, reinstall, and paste the new token"],
  ])("a test post failing with %s says what to do", async (code, extra, hint) => {
    slack.postError[TOKEN_A] = slack.err(code, extra);
    const res = await verify({ teamId: "platform", token: TOKEN_A, action: "test" });
    expect(res.json).toMatchObject({ ok: false, error: code, hint });
  });

  it.each(["invalid_auth", "token_revoked"])("Verify failing with %s: reinstall and paste a new token", async (code) => {
    slack.auth[TOKEN_A] = slack.err(code);
    const res = await verify({ teamId: "platform", token: TOKEN_A, action: "verify" });
    expect(res.json).toEqual({ ok: false, error: code, hint: "Reinstall the app to your workspace and paste the new Bot User OAuth Token (xoxb-…)" });
  });

  it("Slack error text that quotes a token is redacted", async () => {
    slack.auth[TOKEN_A] = new Error(`request with ${TOKEN_A} failed`);
    const res = await verify({ teamId: "platform", token: TOKEN_A, action: "verify" });
    expect(res.json.ok).toBe(false);
    expect(res.text).not.toContain(TOKEN_A);
    expect(res.json.error).toBe("request with xoxb-… failed");
    expect(redactTokens(`a ${SERVER_TOKEN} b xoxp-123-abc`)).toBe("a xoxb-… b xoxp-…");
  });

  it("team saves and the nudge API work with no Slack at all: 'no Slack destination' is a result, not an error", async () => {
    login = "admin";
    expect((await update("web", { name: "Web team" })).status).toBe(200); // no Slack field needed
    const res = await nudgeRoute(new Request("http://x/api/slack/nudge", { method: "POST", body: JSON.stringify({ nudge: nudge(["bob"], { author: "bob" }), slack: { mode: "server" } }) }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ skipped: true, reason: "Web team has no Slack destination", deliveries: [] });
    expect(slack.calls).toEqual([]);
  });

  it("Slack IDs saved before workspaces move under the server bot's workspace", async () => {
    login = "alice";
    const post = (await import("../../app/api/slack/identities/route")).POST;
    const res = await post(new Request("http://x/api/slack/identities", { method: "POST", body: JSON.stringify({ login: "alice", slackId: "U0ALICE01", baseRev: 0 }) }));
    expect(res.status).toBe(200);
    expect((await doc()).slackIdentities.members).toEqual({ alice: { default: expect.objectContaining({ slackId: "U0ALICE01" }) } });
    // A server bot appears: reads see its workspace; the next write stores it that way.
    process.env.SLACK_BOT_TOKEN = SERVER_TOKEN;
    resetServerWorkspaceCache();
    const read = (await registryBackend()!.readIdentities()).identities;
    expect(Object.keys(read.members.alice)).toEqual(["TSERVER001"]);
    await post(new Request("http://x/api/slack/identities", { method: "POST", body: JSON.stringify({ login: "alice", handle: "ally", workspaceId: "TTEAMA0001", slackId: "U0ALICEA1", baseRev: read.rev }) }));
    expect(Object.keys((await doc()).slackIdentities.members.alice).sort()).toEqual(["TSERVER001", "TTEAMA0001"]);
  });
});

// ── Routing ──────────────────────────────────────────────────────────────────

describe("routing tiers", () => {
  const base = { botToken: SERVER_TOKEN, webhookUrl: "https://hooks.slack.com/services/T/B/default", fallbackChannel: "#jetwall" };
  const HOOK = "https://hooks.slack.com/services/T/B/team";
  const serverWs = { id: "TSERVER001", name: "Server WS", botUserId: "UBOTSERVER" };

  it("team app + channel > shared app + channel (same workspace) > team webhook > default", () => {
    const full = team("a", ["alice"], { slackBotToken: TOKEN_A, slackWorkspace: { id: "TTEAMA0001", name: "A", botUserId: "U1" }, slackChannel: "#a", slackWebhookUrl: HOOK });
    expect(teamDestination(full, base, serverWs)).toEqual({ kind: "team-bot", target: { botToken: TOKEN_A, webhookUrl: null, fallbackChannel: "#a" } });
    const shared = team("a", ["alice"], { slackChannel: "#a", slackWebhookUrl: HOOK });
    expect(teamDestination(shared, base, serverWs)).toEqual({ kind: "team-channel", target: { botToken: SERVER_TOKEN, webhookUrl: null, fallbackChannel: "#a" } });
    expect(teamDestination(team("a", ["alice"], { slackWebhookUrl: HOOK }), base, serverWs)?.kind).toBe("team-webhook");
    expect(teamDestination(team("a", ["alice"]), base, serverWs)).toBeNull();
    expect(routeNudge({ author: "alice", kind: "STALE_PR" }, [team("a", ["alice"])], base, null, serverWs)).toMatchObject({ kind: "default", team: { id: "a" } });
    expect(routeNudge({ author: "zed", kind: "STALE_PR" }, [full], base, null, serverWs)).toMatchObject({ kind: "default", team: null, target: base });
  });

  it("the shared app never posts for a team in another workspace", () => {
    const elsewhere = team("a", ["alice"], { slackWorkspace: { id: "TOTHER0001", name: "Other", botUserId: "U1" }, slackChannel: "#a" });
    expect(teamDestination(elsewhere, base, serverWs)).toBeNull();
    expect(teamDestination({ ...elsewhere, slackWebhookUrl: HOOK }, base, serverWs)?.kind).toBe("team-webhook");
    // Same workspace as the server bot: fine.
    expect(teamDestination({ ...elsewhere, slackWorkspace: { ...serverWs } }, base, serverWs)?.kind).toBe("team-channel");
    // A placeholder token (a browser's copy) is not a token.
    expect(teamDestination(team("a", ["alice"], { slackBotToken: REDACTED_BOT_TOKEN, slackChannel: "#a" }), { ...base, botToken: null }, null)).toBeNull();
  });

  it("a team with no channel gets no DMs from the shared bot unless it asked for them", async () => {
    const quiet = team("a", ["alice"]);
    const route = routeNudge({ author: "alice", kind: "STALE_PR" }, [quiet], { botToken: SERVER_TOKEN, webhookUrl: null, fallbackChannel: null }, null, serverWs);
    expect(route.kind).toBe("default");
    const { routeDeliveryOpts } = await import("../slack/send");
    const members = { bob: { slackId: "U0BOB0001" } };
    const r = await deliverNudge(nudge(["bob"]), members, targetOf(route), routeDeliveryOpts(route));
    expect(r).toMatchObject({ skipped: NO_DESTINATION, deliveries: [] });
    expect(slack.calls).toEqual([]);
    // dmRecipients on: DMs.
    const dms = { ...quiet, notify: { ...quiet.notify, dmRecipients: true } };
    const route2 = routeNudge({ author: "alice", kind: "STALE_PR" }, [dms], { botToken: SERVER_TOKEN, webhookUrl: null, fallbackChannel: null }, null, serverWs);
    const r2 = await deliverNudge(nudge(["bob"]), members, targetOf(route2), routeDeliveryOpts(route2));
    expect(r2.deliveries).toEqual([{ recipient: "bob", via: "dm", ok: true, slackUserId: "U0BOB0001", mentioned: true }]);
    // No team at all (a personal bot): DMs, as before.
    const solo = routeNudge({ author: "zed", kind: "STALE_PR" }, [], { botToken: SERVER_TOKEN, webhookUrl: null, fallbackChannel: null }, null, serverWs);
    expect((await deliverNudge(nudge(["bob"]), members, targetOf(solo), routeDeliveryOpts(solo))).deliveries.map((d) => d.via)).toEqual(["dm"]);
  });
});

// ── One post per nudge ───────────────────────────────────────────────────────

describe("one channel post per nudge, tagging everyone", () => {
  const target = { botToken: TOKEN_A, webhookUrl: null, fallbackChannel: "#platform" };
  const people = (n: number) => Array.from({ length: n }, (_, i) => `dev${i + 1}`);
  const ids = (logins: string[]) => Object.fromEntries(logins.map((l, i) => [l, { slackId: `U0DEV${String(i + 1).padStart(4, "0")}` }]));

  it.each([1, 3, 12])("%i recipients: exactly one chat.postMessage, every <@ID> in it", async (n) => {
    const logins = people(n);
    const r = await deliverNudge(nudge(logins), ids(logins), target, { workspaceId: "TTEAMA0001" });
    expect(posts()).toHaveLength(1);
    const { token, args } = posts()[0];
    expect(token).toBe(TOKEN_A);
    expect(args.channel).toBe("#platform");
    const text = `${args.text} ${JSON.stringify(args.blocks)}`;
    for (const id of Object.values(ids(logins))) expect(text).toContain(`<@${id.slackId}>`);
    // The mentions lead the message.
    expect(String(args.text).startsWith(`<@U0DEV0001>`)).toBe(true);
    expect(r.deliveries).toHaveLength(n);
    expect(r.deliveries.every((d) => d.ok && d.via === "channel" && d.mentioned === true)).toBe(true);
  });

  it("mixed: tagged people and plain @handle / @login; duplicates collapsed", async () => {
    const members = { ann: { slackId: "U0ANN0001" }, ben: { handle: "benny" } as never, cat: { email: "cat@x.io" } };
    slack.emails["cat@x.io"] = "U0CAT0001";
    const r = await deliverNudge(nudge(["ann", "ben", "Ann", "cat", "dan", "dan"]), members, target, { workspaceId: "TTEAMA0001" });
    expect(posts()).toHaveLength(1);
    const text = String(posts()[0].args.text);
    expect(text).toMatch(/^<@U0ANN0001> @benny <@U0CAT0001> @dan /);
    expect(text.match(/U0ANN0001/g)).toHaveLength(1);
    // The email lookup used the team's token.
    expect(slack.calls.find((c) => c.method === "users.lookupByEmail")).toMatchObject({ token: TOKEN_A, args: { email: "cat@x.io" } });
    expect(r.deliveries.map((d) => [d.recipient, d.mentioned])).toEqual([
      ["ann", true],
      ["ben", false],
      ["cat", true],
      ["dan", false],
    ]);
    // Only the member ID is cached: the second nudge doesn't look cat up again.
    slack.calls = [];
    await deliverNudge(nudge(["cat"]), members, target, { workspaceId: "TTEAMA0001" });
    expect(slack.calls.map((c) => c.method)).toEqual(["chat.postMessage"]);
  });

  it("DMs only when the team asks for them, after the channel post", async () => {
    const members = ids(["dev1", "dev2"]);
    await deliverNudge(nudge(["dev1", "dev2"]), members, target);
    expect(posts().map((p) => p.args.channel)).toEqual(["#platform"]);
    slack.calls = [];
    const r = await deliverNudge(nudge(["dev1", "dev2", "dev3"]), members, target, { dmRecipients: true });
    expect(posts().map((p) => p.args.channel)).toEqual(["#platform", "U0DEV0001", "U0DEV0002"]);
    expect(r.deliveries.map((d) => `${d.recipient}:${d.via}`)).toEqual(["dev1:channel", "dev2:channel", "dev3:channel", "dev1:dm", "dev2:dm"]);
  });

  it("a failed post: every recipient's entry says so, with the fix and no token", async () => {
    slack.postError[TOKEN_A] = Object.assign(slack.err("not_in_channel"), { message: `not_in_channel for ${TOKEN_A}` });
    const r = await deliverNudge(nudge(["dev1", "dev2"]), ids(["dev1", "dev2"]), target, { dmRecipients: true });
    expect(r.deliveries).toHaveLength(2); // no DMs after a failed post
    for (const d of r.deliveries) {
      expect(d).toMatchObject({ ok: false, via: "channel", mentioned: false });
      expect(d.error).toBe("not_in_channel: Invite the app to the channel: /invite @your Jetwall app");
    }
    expect(JSON.stringify(r)).not.toContain("xoxb-");
  });

  it("dry runs post nothing and report the one post", async () => {
    const r = await deliverNudge(nudge(["dev1"]), ids(["dev1"]), target, { dryRun: true });
    expect(slack.calls).toEqual([]);
    expect(r.deliveries).toEqual([{ recipient: "dev1", via: "channel", ok: true, slackUserId: "U0DEV0001", mentioned: true }]);
  });
});

// ── Digests ──────────────────────────────────────────────────────────────────

describe("digests on a team's Slack app", () => {
  it("post once with the team's token, tagging people with <@ID>", async () => {
    const platform = team("platform", ["alice", "bob"], {
      repos: ["acme/api"],
      slackChannel: "#platform",
      slackBotToken: TOKEN_A,
      slackWorkspace: { id: "TTEAMA0001", name: "Team A WS", botUserId: "UBOTTEAMA" },
    });
    const { runs } = await runDigests({
      config: { ...parseTeam({ name: "x" }), repos: ["acme/api"], sla: DEFAULT_SLA, slackMembers: { bob: { slackId: "U0BOB0001" } } } as never,
      token: "gh",
      teams: [platform],
      dryRun: false,
      appUrl: "https://jetwall.example",
    });
    expect(runs[0]).toMatchObject({ channel: "#platform", delivery: { ok: true, via: "channel" } });
    expect(posts()).toHaveLength(1);
    expect(posts()[0].token).toBe(TOKEN_A);
    expect(JSON.stringify(posts()[0].args)).toContain("<@U0BOB0001>");
  });

  it("a team with no Slack destination: 'no Slack destination', nothing sent", async () => {
    const { runs } = await runDigests({
      config: { repos: ["acme/api"], sla: DEFAULT_SLA, slackMembers: {} } as never,
      token: "gh",
      teams: [team("quiet", ["alice"], { repos: ["acme/api"] })],
      dryRun: false,
      appUrl: "https://jetwall.example",
      slack: { mode: "webhook", webhookUrl: "", botToken: "" } as never,
    });
    expect(runs[0]).toMatchObject({ delivery: null, reason: NO_DESTINATION, channel: null });
    expect(slack.calls).toEqual([]);
  });
});

// ── Slack IDs per workspace ──────────────────────────────────────────────────

describe("Slack IDs per workspace", () => {
  const at = { updatedBy: "x", updatedAt: "t" };
  const ids: SlackIdentities = {
    rev: 1,
    members: { alice: { TSERVER001: { slackId: "U0SERVER1", ...at }, TTEAMA0001: { slackId: "U0TEAMA01", handle: "al", ...at } }, bob: { default: { slackId: "U0LEGACY1", ...at } } },
    primaryTeams: {},
    audit: [],
  };

  it("resolves the ID saved for the workspace a post goes to", () => {
    expect(resolveMembers(ids.members, null, null, "TTEAMA0001", "TSERVER001").alice).toEqual({ slackId: "U0TEAMA01", handle: "al" });
    expect(resolveMembers(ids.members, null, null, "TSERVER001", "TSERVER001").alice).toEqual({ slackId: "U0SERVER1" });
    // bob's ID predates workspaces: it's the server workspace's, not team A's.
    expect(resolveMembers(ids.members, null, null, "TSERVER001", "TSERVER001").bob).toEqual({ slackId: "U0LEGACY1" });
    expect(resolveMembers(ids.members, null, null, "TTEAMA0001", "TSERVER001").bob).toBeUndefined();
    // Legacy config maps: IDs only in the server's workspace; emails anywhere (the bot looks them up).
    const server = { carol: { slackId: "U0CAROL01", email: "carol@x.io" } };
    expect(resolveMembers(null, server, null, "TTEAMA0001", "TSERVER001").carol).toEqual({ email: "carol@x.io" });
    expect(resolveMembers(null, server, null, "TSERVER001", "TSERVER001").carol).toEqual(server.carol);
  });

  it("migrates 'default' to the server workspace; an ID already saved there wins", () => {
    const s: SlackIdentities = { ...ids, members: { ...ids.members, alice: { ...ids.members.alice, default: { slackId: "U0OLDALIC", ...at } } } };
    const m = migrateWorkspace(s, "TSERVER001");
    expect(m.members.bob).toEqual({ TSERVER001: { slackId: "U0LEGACY1", ...at } });
    expect(m.members.alice.TSERVER001.slackId).toBe("U0SERVER1");
    expect(m.members.alice.default).toBeUndefined();
    // No server bot: nothing moves.
    expect(migrateWorkspace(s, null)).toBe(s);
    expect(migrateWorkspace(m, "TSERVER001")).toBe(m);
  });

  it("old docs (one flat ID per login) load under 'default'", () => {
    const old = parseIdentities({ rev: 3, members: { Alice: { slackId: "U0ALICE01", handle: "@al", updatedBy: "a", updatedAt: "t" }, junk: { slackId: "nope" } } });
    expect(old.members).toEqual({ alice: { default: { slackId: "U0ALICE01", handle: "al", updatedBy: "a", updatedAt: "t" } } });
    expect(parseIdentities({ members: { bob: { TTEAMA0001: { slackId: "U0BOB0001" }, "not a ws": { slackId: "U0BOB0002" } } } }).members.bob).toEqual({
      TTEAMA0001: { slackId: "U0BOB0001", updatedBy: "", updatedAt: "" },
    });
  });

  it("browsers look IDs up per workspace too", () => {
    const data = { identities: { alice: { TTEAMA0001: { slackId: "U0TEAMA01", updatedAt: "t" }, default: { slackId: "U0LEGACY1", updatedAt: "t" } } }, serverWorkspace: null } as never;
    expect(identityFor(data, "Alice", "TTEAMA0001")?.slackId).toBe("U0TEAMA01");
    // No server workspace: legacy IDs stand in for any workspace.
    expect(identityFor(data, "alice", "TOTHER0001")?.slackId).toBe("U0LEGACY1");
  });
});

// ── Settings copy ────────────────────────────────────────────────────────────

describe("the Slack app manifest", () => {
  it("names the app after the team and asks for exactly the scopes it uses", () => {
    expect(slackAppName("Platform")).toBe("Jetwall – Platform");
    expect(slackAppName("A very long team name that goes on and on").length).toBeLessThanOrEqual(35);
    const m = slackAppManifest('Platform "Core"');
    expect(m).toContain('name: "Jetwall – Platform \\"Core\\""');
    expect(m).toContain('display_name: "jetwall-platform-core"');
    for (const s of SLACK_APP_SCOPES) expect(m).toContain(`      - ${s}`);
    expect([...SLACK_APP_SCOPES]).toEqual(["chat:write", "users:read", "users:read.email"]);
  });

  it("hints", () => {
    expect(slackHint("not_in_channel", { botName: "jetwall-web" })).toBe("Invite the app to the channel: /invite @jetwall-web");
    expect(slackHint("something_else")).toBeNull();
  });
});
