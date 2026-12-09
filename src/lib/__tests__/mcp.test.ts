import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SLA, newTeam, parseConfig, type Team } from "../config";
import { handleBody, LATEST_PROTOCOL, validateArgs } from "../mcp/protocol";
import type { PullRequest } from "../types";
import { pr } from "./fixtures";

const iso = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();

// Jetwall's MCP endpoint, end to end with GitHub and Slack faked.

const TOKEN = "ghp_agentTOKEN1234567890abcdef";
const TEAM_HOOK = "https://hooks.slack.com/services/TGRD/BGRD/secret-grid-hook";

const gh = vi.hoisted(() => ({
  verify: async () => ({ ok: true as boolean, login: "alan", avatarUrl: null, scopes: ["repo", "read:org"] as string[] | null, reason: undefined as string | undefined }),
  verifyCalls: 0,
  pulls: [] as unknown[],
  teams: {} as Record<string, string[]>,
}));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => {} }));
vi.mock("@/lib/server/githubToken", () => ({
  verifyGitHubToken: async (raw: unknown) => {
    gh.verifyCalls++;
    void raw;
    return gh.verify();
  },
}));
vi.mock("@/lib/server/githubState", () => ({
  githubState: {
    getPulls: async () => ({ viewer: { login: "alan", avatarUrl: "", name: null, teams: [] }, pulls: gh.pulls, recentlyMerged: [], errors: [] }),
    getQueues: async () => ({ queues: [], errors: [] }),
  },
}));
vi.mock("@/lib/github/fetchers", async (orig) => ({
  ...(await orig<typeof import("@/lib/github/fetchers")>()),
  createGitHubClient: () => ({}),
  fetchMergedHistory: async () => ({ merged: [], errors: [] }),
  fetchTeamMembers: async (_c: unknown, team: string) => {
    const m = gh.teams[team];
    if (!m) throw new Error("not visible");
    return m;
  },
  fetchPullStates: async (_c: unknown, ids: string[]) =>
    (gh.pulls as PullRequest[])
      .filter((p) => ids.includes(p.id))
      .map((p) => ({ id: p.id, number: p.number, title: p.title, state: "OPEN", author: p.author.login, repo: p.repo, queuePosition: p.mergeQueueEntry?.position ?? null })),
}));

const grid = (): Team => ({ ...newTeam("Grid", ["sam", "alan"]), id: "grid", repos: ["encom/grid"], slackWebhookUrl: TEAM_HOOK });
vi.mock("@/lib/server/workspace", () => ({ serverWorkspace: () => null, cronWorkspace: async () => ({ ...parseConfig({ demoMode: false, repos: ["encom/grid"] }), teams: [grid()] }) }));
vi.mock("@/lib/server/registry", async (orig) => ({
  ...(await orig<typeof import("@/lib/server/registry")>()),
  registryTeams: async () => [grid()],
  registryPrimaryTeams: async () => null,
  registryIdentities: async () => null,
}));

const { POST, GET } = await import("../../app/api/mcp/route");
const { GET: actionsGet } = await import("../../app/api/v1/me/actions/route");
const { resetMcpState, scrub } = await import("../mcp/http");
const { resetMcpCooldowns, TOOLS } = await import("../mcp/tools");
const { registryBackend } = await import("../server/registry");
const { resetTeamCache } = await import("../server/teamExpansion");

let dir = "";
let posts: { url: string; raw: string }[] = [];
let nextId = 1;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "jw-mcp-"));
  vi.stubEnv("JETWALL_TEAM_STORE", "file");
  vi.stubEnv("JETWALL_DATA_DIR", dir);
  vi.stubEnv("SLACK_WEBHOOK_URL", "");
  vi.stubEnv("SLACK_BOT_TOKEN", "");
  posts = [];
  gh.verifyCalls = 0;
  gh.verify = async () => ({ ok: true, login: "alan", avatarUrl: null, scopes: ["repo", "read:org"], reason: undefined });
  gh.teams = { "encom/reviewers": ["sam", "lora", "flynn"] };
  gh.pulls = [
    pr({ id: "PR_1", number: 1, repo: "encom/grid", author: { login: "sam", avatarUrl: "" }, createdAt: iso(200), updatedAt: iso(100), lastCommitAt: iso(100), reviewRequests: [{ kind: "team", org: "encom", slug: "reviewers" }] }),
    pr({ id: "PR_2", number: 2, repo: "encom/grid", author: { login: "lora", avatarUrl: "" }, createdAt: iso(5), updatedAt: iso(1), lastCommitAt: iso(1), reviewRequests: [{ kind: "user", login: "alan" }] }),
    pr({ id: "PR_3", number: 3, repo: "encom/grid", author: { login: "sam", avatarUrl: "" }, mergeQueueEntry: { position: 1, state: "QUEUED", estimatedTimeToMerge: null, enqueuedAt: iso(0.1) } }),
  ];
  resetMcpState();
  resetMcpCooldowns();
  resetTeamCache();
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    posts.push({ url: String(url), raw: init.body });
    return new Response("ok", { status: 200 });
  });
  await registryBackend()!.addRepos({ login: "admin", token: null }, ["encom/grid"]);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function rpc(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) {
  const res = await POST(
    new Request("http://jetwall.test/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    }),
  );
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null, headers: res.headers };
}
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await rpc("tools/call", { name, arguments: args });
  const result = r.json.result as { content: { text: string }[]; isError?: boolean };
  const text = result.content[0].text;
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { isError: !!result.isError, text, data: data as Record<string, unknown> & unknown[] };
};

describe("protocol", () => {
  it("initialize negotiates the version and advertises tools", async () => {
    const { json } = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(json.result.protocolVersion).toBe("2025-06-18");
    expect(json.result.capabilities.tools).toBeDefined();
    expect(json.result.serverInfo.name).toBe("jetwall");
    expect((await rpc("initialize", { protocolVersion: "1999-01-01" })).json.result.protocolVersion).toBe(LATEST_PROTOCOL);
  });

  it("tools/list: read-only tools are marked so; the two writes aren't", async () => {
    const { json } = await rpc("tools/list");
    const tools = json.result.tools as { name: string; inputSchema: unknown; annotations: { readOnlyHint: boolean } }[];
    expect(tools.map((t) => t.name)).toEqual(["whoami", "my_action_items", "list_teams", "list_pull_requests", "get_pull_request", "get_merge_queue", "team_digest", "preview_nudge", "send_nudge", "prioritize_pr"]);
    expect(tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name)).toEqual(["send_nudge", "prioritize_pr"]);
    for (const t of tools) expect(t.inputSchema).toMatchObject({ type: "object" });
  });

  it("unknown methods and notifications", async () => {
    expect((await rpc("resources/list")).json.error.code).toBe(-32601);
    const res = await POST(new Request("http://jetwall.test/api/mcp", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }));
    expect(res.status).toBe(202);
    expect((await GET()).status).toBe(405);
  });

  it("validates arguments against the tool's schema", () => {
    const schema = TOOLS.find((t) => t.name === "get_pull_request")!.inputSchema;
    expect(validateArgs(schema, { repo: "encom/grid", number: 1 })).toBeNull();
    expect(validateArgs(schema, { repo: "encom/grid" })).toMatch(/number/);
    expect(validateArgs(schema, { repo: "nope", number: 1 })).toMatch(/repo/);
    expect(validateArgs(schema, { repo: "encom/grid", number: 1, extra: true })).toMatch(/unknown/);
  });

  it("batches answer every request", async () => {
    const out = await handleBody(
      [
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ],
      { tools: [], ctx: {}, server: { name: "x", version: "1" }, scrub: (s) => s },
    );
    expect(out).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
  });
});

describe("auth", () => {
  it("a verified GitHub token acts as that user, checked once per 10 minutes", async () => {
    const a = await call("whoami");
    const b = await call("whoami");
    expect(a.data).toMatchObject({ login: "alan", via: "bearer", teams: ["Grid"] });
    expect(b.data).toMatchObject({ login: "alan" });
    expect(gh.verifyCalls).toBe(1);
  });

  it("no token (with sign-in configured) or a bad one is a 401", async () => {
    gh.verify = async () => ({ ok: false, login: "", avatarUrl: null, scopes: null, reason: "invalid" });
    const bad = await rpc("tools/list");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toMatch(/Bearer/);
  });

  it("refuses cross-site browser requests", async () => {
    const r = await rpc("tools/list", {}, { authorization: `Bearer ${TOKEN}`, origin: "https://evil.example", "sec-fetch-site": "cross-site" });
    expect(r.status).toBe(403);
  });

  it("JETWALL_MCP=false turns it off", async () => {
    vi.stubEnv("JETWALL_MCP", "false");
    expect((await rpc("tools/list")).status).toBe(404);
  });

  it("rate-limits tool calls per login", async () => {
    for (let i = 0; i < 60; i++) await rpc("tools/call", { name: "whoami", arguments: {} });
    const r = await call("whoami");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Rate limited/);
  });
});

describe("read-only tools", () => {
  it("list_teams never includes the webhook", async () => {
    const r = await call("list_teams");
    expect(r.data[0]).toMatchObject({ name: "Grid", slack: "team webhook", repos: ["encom/grid"] });
    expect(r.text).not.toContain("hooks.slack.com");
  });

  it("list_pull_requests filters by section", async () => {
    const all = await call("list_pull_requests", { team: "grid" });
    expect((all.data as unknown as { total: number }).total).toBe(3);
    const stale = await call("list_pull_requests", { section: "stale" });
    expect((stale.data as unknown as { pulls: { number: number }[] }).pulls.map((p) => p.number)).toEqual([1]);
    const mine = await call("list_pull_requests", { section: "review_requested" });
    expect((mine.data as unknown as { pulls: { number: number }[] }).pulls.map((p) => p.number)).toEqual([2]);
    expect((await call("list_pull_requests", { team: "nope" })).isError).toBe(true);
  });

  it("get_pull_request includes the suggested nudge", async () => {
    const r = await call("get_pull_request", { repo: "encom/grid", number: 1 });
    expect(r.data).toMatchObject({ number: 1, stale: true, requestedTeams: ["encom/reviewers"], suggestedNudge: { kind: "STALE_PR" } });
    expect((await call("get_pull_request", { repo: "encom/grid", number: 99 })).isError).toBe(true);
  });

  it("team_digest is plain text with no team handle", async () => {
    const r = await call("team_digest", { team: "Grid" });
    expect(r.text).toContain("Grid");
    expect(r.text).not.toMatch(/encom\/reviewers|@reviewers/);
  });

  it("preview_nudge sends nothing and shows the people a team expands to", async () => {
    const r = await call("preview_nudge", { repo: "encom/grid", number: 1 });
    expect(posts).toHaveLength(0);
    expect(r.data).toMatchObject({ kind: "STALE_PR", tags: ["lora", "flynn"], route: { kind: "team-webhook", team: "Grid" } });
    expect(String(r.data.message)).not.toMatch(/encom\/reviewers/);
    expect(r.text).not.toContain("hooks.slack.com");
  });
});

describe("writes", () => {
  it("send_nudge needs confirm: true", async () => {
    const r = await call("send_nudge", { repo: "encom/grid", number: 1, confirm: false });
    expect(r.isError).toBe(true);
    expect(posts).toHaveLength(0);
  });

  it("send_nudge posts once to the team, tagging people, then cools down", async () => {
    const r = await call("send_nudge", { repo: "encom/grid", number: 1, confirm: true });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ sent: true, tags: ["lora", "flynn"] });
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(TEAM_HOOK);
    expect(posts[0].raw).not.toMatch(/encom\/reviewers/);
    expect(r.text).not.toContain("hooks.slack.com");
    const again = await call("send_nudge", { repo: "encom/grid", number: 1, confirm: true });
    expect(again.isError).toBe(true);
    expect(again.text).toMatch(/already nudged/);
    expect(posts).toHaveLength(1);
  });

  it("prioritize_pr moves an open PR to the top of the shared list", async () => {
    const r = await call("prioritize_pr", { repo: "encom/grid", number: 2, reason: "Unblocks the release branch cut" });
    expect(r.data).toMatchObject({ prioritized: "encom/grid#2", rank: 1 });
    const p = await registryBackend()!.readPriorities();
    expect(p.items.map((i) => [i.repo, i.number, i.by])).toEqual([["encom/grid", 2, "alan"]]);
    const above = await call("prioritize_pr", { repo: "encom/grid", number: 1, reason: "Even more urgent than the release cut", above: "encom/grid#2" });
    expect(above.data).toMatchObject({ rank: 1, of: 2 });
  });

  it("prioritize_pr refuses PRs in GitHub's merge queue and short reasons", async () => {
    const queued = await call("prioritize_pr", { repo: "encom/grid", number: 3, reason: "Unblocks the release branch cut" });
    expect(queued.isError).toBe(true);
    expect(queued.text).toMatch(/merge queue/);
    expect((await call("prioritize_pr", { repo: "encom/grid", number: 2, reason: "short" })).isError).toBe(true);
  });
});

describe("secrets", () => {
  it("scrub removes Slack tokens, webhook URLs and GitHub tokens", () => {
    const out = scrub(`xoxb-123-456-abc ${TEAM_HOOK} ${TOKEN}`);
    expect(out).not.toMatch(/xox[a-z]-\d|hooks\.slack\.com|ghp_/);
  });

  it("no tool output contains a token or webhook", async () => {
    const outs = await Promise.all(["whoami", "list_teams", "list_pull_requests", "get_merge_queue"].map((n) => call(n)));
    for (const o of outs) expect(o.text).not.toMatch(/xox[a-z]-|hooks\.slack\.com|ghp_/);
    expect(DEFAULT_SLA.nudgeCooldownHours).toBeGreaterThan(0);
  });
});

describe("my action items (MCP tool and GET /api/v1/me/actions)", () => {
  beforeEach(() => {
    gh.pulls = [
      ...gh.pulls,
      pr({ id: "PR_4", number: 4, repo: "encom/grid", author: { login: "alan", avatarUrl: "" }, mergeable: "CONFLICTING", lastCommitAt: iso(30) }),
      pr({ id: "PR_5", number: 5, repo: "encom/grid", author: { login: "alan", avatarUrl: "" }, reviewDecision: "APPROVED" }),
    ];
  });

  it("MCP: one call, four buckets", async () => {
    const r = await call("my_action_items");
    expect(r.isError).toBeFalsy();
    const out = r.data as unknown as { login: string; counts: Record<string, number>; items: Record<string, { number: number; nextStep: string }[]> };
    expect(out.login).toBe("alan");
    expect(out.counts).toEqual({ review: 1, respond: 0, update: 1, ship: 1 });
    expect(out.items.review.map((i) => i.number)).toEqual([2]);
    expect(out.items.update[0]).toMatchObject({ number: 4, nextStep: "Resolve the conflicts with main" });
    expect(out.items.ship.map((i) => i.number)).toEqual([5]);
  });

  it("MCP: a bucket filter, and an unknown team is a tool error", async () => {
    const r = await call("my_action_items", { bucket: "ship" });
    expect((r.data as unknown as { total: number }).total).toBe(1);
    const bad = await call("my_action_items", { team: "Nope" });
    expect(bad.isError).toBe(true);
    expect(String(bad.data)).toContain('No team "Nope"');
  });

  const get = (q = "", headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) =>
    actionsGet(new Request(`http://jetwall.test/api/v1/me/actions${q}`, { headers })).then(async (r) => ({ status: r.status, json: await r.json(), headers: r.headers }));

  it("API: the same list, versioned JSON", async () => {
    const { status, json } = await get("?bucket=update,ship");
    expect(status).toBe(200);
    expect(json).toMatchObject({ version: 1, login: "alan", counts: { review: 0, update: 1, ship: 1 }, total: 2 });
    expect(typeof json.generatedAt).toBe("string");
    expect(JSON.stringify(json)).not.toContain(TOKEN);
  });

  it("API: a bad token is a 401; cross-site is refused; JETWALL_API=false turns it off", async () => {
    gh.verify = async () => ({ ok: false, login: "", avatarUrl: null, scopes: null, reason: "invalid" });
    const bad = await get("", { authorization: "Bearer ghp_nopeNOPEnopeNOPEnope1234" });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toMatch(/Bearer/);
    gh.verify = async () => ({ ok: true, login: "alan", avatarUrl: null, scopes: ["repo", "read:org"], reason: undefined });
    expect((await get("", { authorization: `Bearer ${TOKEN}`, origin: "https://evil.example", "sec-fetch-site": "cross-site" })).status).toBe(403);
    vi.stubEnv("JETWALL_API", "false");
    expect((await get()).status).toBe(404);
  });

  it("API: an unknown team is a 400", async () => {
    const { status, json } = await get("?team=Nope");
    expect(status).toBe(400);
    expect(json.error).toContain("No team");
  });
});
