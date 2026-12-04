import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newTeam, type Team } from "../config";
import type { Nudge } from "../nudges";

// The shared team registry (server-side, unredacted webhooks), swapped per test.
let registry: Team[] | null = null;
let shared: Record<string, { slackId: string; handle?: string }> | null = null;
vi.mock("@/lib/server/registry", () => ({ registryTeams: async () => registry, registryIdentities: async () => shared, registryRepos: async () => null, registryPrimaryTeams: async () => primary }));
let primary: Record<string, string> | null = null;

const { POST } = await import("../../app/api/slack/nudge/route");

const A_HOOK = "https://hooks.slack.com/services/TAAA/BAAA/secret-team-a";
const B_HOOK = "https://hooks.slack.com/services/TBBB/BBBB/secret-team-b";
const USER_HOOK = "https://hooks.slack.com/services/TUSR/BUSR/secret-user";
const WORKFLOW_HOOK = "https://hooks.slack.com/triggers/TAAA/123/secret-workflow";

const team = (name: string, members: string[], extra: Partial<Team> = {}): Team => ({ ...newTeam(name, members), ...extra });

const nudge = (author: string, extra: Partial<Nudge> = {}): Nudge => ({
  kind: "STALE_PR",
  prId: "PR_1",
  repo: "org/app",
  number: 42,
  title: "Add retries",
  url: "https://github.com/org/app/pull/42",
  author,
  recipients: ["rev-one", "rev-two"],
  teams: [],
  reason: "Waiting on review for 30h",
  idleHours: 30,
  ...extra,
});

let posts: { url: string; body: Record<string, unknown> }[] = [];

beforeEach(() => {
  posts = [];
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    posts.push({ url, body: JSON.parse(init.body) });
    return new Response("ok", { status: 200 });
  });
  registry = [team("Team A", ["alice"], { slackWebhookUrl: A_HOOK }), team("Team B", ["bob"], { slackWebhookUrl: B_HOOK })];
  shared = null;
  primary = null;
});
afterEach(() => vi.unstubAllGlobals());

async function send(n: Nudge, extra: Record<string, unknown> = {}) {
  const res = await POST(
    new Request("http://localhost/api/slack/nudge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nudge: n, slackMembers: { "rev-two": { slackId: "U222" } }, slack: { mode: "webhook", webhookUrl: USER_HOOK }, ...extra }),
    }),
  );
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
}

describe("manual nudges route to the author's team", () => {
  it("an author in one team posts once to that team's webhook, mentioning every recipient", async () => {
    const { status, json } = await send(nudge("alice"));
    expect(status).toBe(200);
    expect(posts.map((p) => p.url)).toEqual([A_HOOK]);
    expect(String(posts[0].body.text)).toContain("@rev-one <@U222>");
    expect(posts[0].body.blocks).toBeDefined();
    expect(json.route).toEqual({ kind: "team-webhook", team: "Team A", channel: null, rule: "author-team" });
  });

  it("an author in another team posts to that team's webhook", async () => {
    await send(nudge("bob"));
    expect(posts.map((p) => p.url)).toEqual([B_HOOK]);
  });

  it("an author in no team uses the server or user Slack settings", async () => {
    const { json } = await send(nudge("carol"));
    expect(posts.map((p) => p.url)).toEqual([USER_HOOK]);
    expect(json.route).toEqual({ kind: "default", team: null, channel: null, rule: "default" });
  });

  it("with no shared registry, falls back to the server or user settings", async () => {
    registry = null;
    await send(nudge("alice"));
    expect(posts.map((p) => p.url)).toEqual([USER_HOOK]);
  });

  it("a team that turned this nudge off: nothing is sent", async () => {
    registry = [team("Team A", ["alice"], { slackWebhookUrl: A_HOOK, notify: { ...newTeam("x").notify, stale: false } })];
    const { status, json } = await send(nudge("alice"));
    expect(status).toBe(200);
    expect(json).toMatchObject({ skipped: true, deliveries: [] });
    expect(posts).toHaveLength(0);
    // Other kinds still go through.
    await send(nudge("alice", { kind: "QUEUE_BLOCKER", queue: { position: 1, state: "UNMERGEABLE", reason: null } }));
    expect(posts.map((p) => p.url)).toEqual([A_HOOK]);
  });

  it("never returns a webhook URL to the browser, sent or dry run", async () => {
    for (const extra of [{}, { dryRun: true }]) {
      for (const author of ["alice", "bob", "carol"]) {
        const { text } = await send(nudge(author), extra);
        for (const hook of [A_HOOK, B_HOOK, USER_HOOK]) expect(text).not.toContain(hook);
        expect(text).not.toContain("secret");
      }
    }
  });

  it("a team with a channel but no webhook: the bot DMs, with that channel as the fallback", async () => {
    registry = [team("Team A", ["alice"], { slackChannel: "#team-a" })];
    process.env.SLACK_BOT_TOKEN = "xoxb-test";
    try {
      const { json } = await send(nudge("alice"), { slack: { mode: "server" }, dryRun: true });
      expect(json.route).toEqual({ kind: "team-channel", team: "Team A", channel: "#team-a", rule: "author-team" });
      // rev-two has a Slack ID: DM. rev-one doesn't: the team channel.
      expect(json.deliveries.map((d: { via: string }) => d.via)).toEqual(["channel", "dm"]);
    } finally {
      delete process.env.SLACK_BOT_TOKEN;
    }
  });

  it("Workflow Builder webhooks get one plain-text post per recipient, with their ID in `user`", async () => {
    registry = [team("Team A", ["alice"], { slackWebhookUrl: WORKFLOW_HOOK })];
    const { json } = await send(nudge("alice", { kind: "UNADDRESSED_COMMENTS", threads: [{ url: "https://github.com/org/app/pull/42#c1", path: "src/a.ts", excerpt: "rename this", author: "rev-one" }] }));
    expect(posts).toHaveLength(2);
    // rev-one has no Slack ID: "@rev-one" in the text, no `user`. rev-two (browser map): `user`.
    expect(Object.keys(posts[0].body)).toEqual(["text"]);
    expect(String(posts[0].body.text)).toMatch(/^@rev-one 💬 Unaddressed comments · org\/app#42\n/);
    expect(posts[1].body).toEqual({ text: expect.stringMatching(/^💬 Unaddressed comments/), user: "U222" });
    const text = String(posts[1].body.text);
    expect(text).toContain("rename this");
    expect(text).toContain("PR: https://github.com/org/app/pull/42");
    expect(text).not.toMatch(/[*_`]|<[^>]*\|/);
    expect(json.deliveries.map((d: { recipient: string; mentioned: boolean }) => [d.recipient, d.mentioned])).toEqual([
      ["rev-one", false],
      ["rev-two", true],
    ]);
  });
});
