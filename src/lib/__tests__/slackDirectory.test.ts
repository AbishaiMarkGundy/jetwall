import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_IDENTITIES, recordDirectoryMatches, resolveMembers, slackUsernameFor, type SlackIdentities } from "../slackIdentity";
import { mergeTeamMembers, type Nudge } from "../nudges";

// People Jetwall has never seen are tagged from the Slack directory: GitHub logins
// "<id>_<suffix>" ↔ Slack username "<id>".

const BOT = "xoxb-test-directory-token";

type U = { id: string; name: string; deleted?: boolean; is_bot?: boolean; profile?: { display_name?: string } };
const slack = vi.hoisted(() => ({
  pages: [] as { members: U[]; next?: string }[],
  listCalls: [] as { cursor?: string; at: number }[],
  failNext: [] as unknown[],
  posts: [] as Record<string, unknown>[],
  emails: {} as Record<string, string>,
}));
vi.mock("@slack/web-api", () => ({
  WebClient: class {
    auth = { test: async () => ({ ok: true, team_id: "TDIR0001", team: "Dir WS", user_id: "UBOT", user: "jetwall" }) };
    users = {
      list: async (args: { cursor?: string }) => {
        const { directoryClock } = await import("../server/slackDirectory");
        slack.listCalls.push({ cursor: args.cursor, at: directoryClock.now() });
        const fail = slack.failNext.shift();
        if (fail) throw fail;
        const i = args.cursor ? Number(args.cursor) : 0;
        const p = slack.pages[i] ?? { members: [] };
        return { ok: true, members: p.members, response_metadata: { next_cursor: p.next ?? "" } };
      },
      lookupByEmail: async ({ email }: { email: string }) => (slack.emails[email] ? { ok: true, user: { id: slack.emails[email] } } : { ok: false }),
    };
    chat = {
      postMessage: async (args: Record<string, unknown>) => {
        slack.posts.push(args);
        return { ok: true };
      },
    };
  },
}));

let identities: SlackIdentities = EMPTY_IDENTITIES;
vi.mock("@/lib/server/registry", () => ({
  registryBackend: () => ({
    updateIdentities: async (fn: (s: SlackIdentities, t: unknown[]) => SlackIdentities) => (identities = fn(identities, [])),
  }),
  registryIdentities: async () => identities.members,
  registryTeams: async () => null,
  registryRepos: async () => null,
  registryPrimaryTeams: async () => null,
  isApprover: (l: string | null) => l === "boss",
}));

const dir = await import("../server/slackDirectory");
const { deliverNudge } = await import("../slack/send");
const { resetServerWorkspaceCache } = await import("../slack/workspace");

let clock = 0;
const sleeps: number[] = [];
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};
/** Let the background build run to completion (sleeps advance the fake clock). */
async function settle() {
  for (let i = 0; i < 20; i++) {
    await flush();
    await new Promise((r) => setImmediate(r));
  }
}

beforeEach(() => {
  dir.resetDirectoryState();
  resetServerWorkspaceCache();
  identities = EMPTY_IDENTITIES;
  clock = 1_000_000;
  sleeps.length = 0;
  dir.directoryClock.now = () => clock;
  dir.directoryClock.sleep = async (ms) => {
    sleeps.push(ms);
    clock += ms;
  };
  slack.pages = [];
  slack.listCalls = [];
  slack.failNext = [];
  slack.posts = [];
  slack.emails = {};
  vi.stubEnv("SLACK_BOT_TOKEN", BOT);
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("slackUsernameFor", () => {
  it("strips the login suffix and lowercases", () => {
    expect(slackUsernameFor("AB12CD_corp", null)).toBe("ab12cd");
    expect(slackUsernameFor("AB12CD_corp", "_corp")).toBe("ab12cd");
  });
  it("leaves a login with no suffix alone (lowercased)", () => {
    expect(slackUsernameFor("Octo-Cat", null)).toBe("octo-cat");
    expect(slackUsernameFor("octocat", "_corp")).toBe("octocat");
  });
  it("uses the login as is when the suffix is configured empty", () => {
    expect(slackUsernameFor("AB12CD_corp", "")).toBe("ab12cd_corp");
  });
  it("keeps a login that is only the suffix", () => {
    expect(slackUsernameFor("_corp", "_corp")).toBe("_corp");
    expect(slackUsernameFor("_corp", null)).toBe("_corp");
  });
  it("reads JETWALL_GITHUB_LOGIN_SUFFIX", () => {
    vi.stubEnv("JETWALL_GITHUB_LOGIN_SUFFIX", "_x1");
    expect(slackUsernameFor("ab12cd_x1")).toBe("ab12cd");
    expect(slackUsernameFor("ab12cd_corp")).toBe("ab12cd_corp");
    vi.stubEnv("JETWALL_GITHUB_LOGIN_SUFFIX", "");
    expect(slackUsernameFor("ab12cd_x1")).toBe("ab12cd_x1");
  });
});

describe("directory index", () => {
  it("pages users.list, skips deleted users and bots, and spaces pages 3s apart", async () => {
    slack.pages = [
      { members: [{ id: "U1", name: "ab12cd" }, { id: "U2", name: "gone", deleted: true }], next: "1" },
      { members: [{ id: "U3", name: "robot", is_bot: true }, { id: "U4", name: "ef34gh", profile: { display_name: "Ef" } }] },
    ];
    await dir.ensureIndex(BOT, "TDIR0001");
    expect(slack.listCalls.map((c) => c.cursor)).toEqual([undefined, "1"]);
    expect(slack.listCalls[1].at - slack.listCalls[0].at).toBeGreaterThanOrEqual(dir.PAGE_GAP_MS);
    const found = dir.lookupDirectory(BOT, "TDIR0001", ["AB12CD_corp", "gone_corp", "robot_corp", "EF34GH_corp"]);
    expect([...found.ids.keys()]).toEqual(["ab12cd_corp", "ef34gh_corp"]);
    expect(found.ids.get("ef34gh_corp")).toEqual({ id: "U4", handle: "Ef" });
    expect(dir.directoryStatus("TDIR0001")).toMatchObject({ state: "ready", scanned: 4 });
  });

  it("waits Retry-After seconds on a 429, then carries on", async () => {
    slack.pages = [{ members: [{ id: "U1", name: "ab12cd" }] }];
    slack.failNext = [Object.assign(new Error("rate limited"), { code: "slack_webapi_rate_limited_error", retryAfter: 7 })];
    await dir.ensureIndex(BOT, "TDIR0001");
    expect(sleeps).toContain(7000);
    expect(slack.listCalls).toHaveLength(2);
    expect(dir.lookupDirectory(BOT, "TDIR0001", ["ab12cd_corp"]).ids.size).toBe(1);
  });

  it("runs one build at a time: concurrent callers share it", async () => {
    slack.pages = [{ members: [{ id: "U1", name: "ab12cd" }] }];
    await Promise.all([dir.ensureIndex(BOT, "TDIR0001"), dir.ensureIndex(BOT, "TDIR0001"), dir.ensureIndex(BOT, "TDIR0001")]);
    expect(slack.listCalls).toHaveLength(1);
  });

  it("refreshes after 12 hours, not before", async () => {
    slack.pages = [{ members: [{ id: "U1", name: "ab12cd" }] }];
    await dir.ensureIndex(BOT, "TDIR0001");
    clock += dir.DIRECTORY_REFRESH_MS - 1;
    await dir.ensureIndex(BOT, "TDIR0001");
    expect(slack.listCalls).toHaveLength(1);
    clock += 1;
    await dir.ensureIndex(BOT, "TDIR0001");
    expect(slack.listCalls).toHaveLength(2);
  });

  it("missing_scope turns directory lookups off for 12h and reports it", async () => {
    slack.failNext = [Object.assign(new Error("An API error occurred: missing_scope"), { data: { error: "missing_scope" } })];
    await dir.ensureIndex(BOT, "TDIR0001");
    const st = dir.directoryStatus("TDIR0001");
    expect(st.state).toBe("disabled");
    expect(st.error).toBe("missing_scope");
    expect(dir.lookupDirectory(BOT, "TDIR0001", ["ab12cd_corp"])).toEqual({ ids: new Map(), pending: false });
    expect(slack.listCalls).toHaveLength(1);
    clock += dir.DIRECTORY_DISABLE_MS;
    expect(dir.directoryStatus("TDIR0001").state).not.toBe("disabled");
  });

  it("never logs the token", async () => {
    slack.failNext = [new Error(`boom ${BOT}`)];
    await dir.ensureIndex(BOT, "TDIR0001");
    const logged = JSON.stringify([...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.info).mock.calls]);
    expect(logged).not.toContain(BOT);
    expect(dir.directoryStatus("TDIR0001").error).not.toContain(BOT);
  });
});

describe("saving matches", () => {
  it("records matches with source directory, never replacing a saved ID", () => {
    const now = "2026-12-08T00:00:00Z";
    const saved = recordDirectoryMatches(EMPTY_IDENTITIES, [{ login: "keep_corp", slackId: "UKEEP01" }], "TDIR0001", now);
    const manual: SlackIdentities = { ...saved, members: { ...saved.members, keep_corp: { TDIR0001: { slackId: "UMANUAL1", updatedBy: "x", updatedAt: now } } } };
    const next = recordDirectoryMatches(manual, [{ login: "keep_corp", slackId: "UOTHER1" }, { login: "New_corp", slackId: "UNEW001", handle: "new" }], "TDIR0001", now);
    expect(next.members.keep_corp.TDIR0001.slackId).toBe("UMANUAL1");
    expect(next.members.new_corp.TDIR0001).toMatchObject({ slackId: "UNEW001", handle: "new", source: "directory" });
    expect(next.rev).toBe(manual.rev + 1);
    expect(next.audit.at(-1)).toMatchObject({ login: "new_corp", field: "slackId (directory)" });
    expect(recordDirectoryMatches(next, [{ login: "new_corp", slackId: "UNEW001" }], "TDIR0001", now)).toBe(next);
  });
});

const nudge = (recipients: string[], extra: Partial<Nudge> = {}): Nudge => ({
  kind: "STALE_PR",
  prId: "PR_1",
  repo: "org/app",
  number: 7,
  title: "Add retries",
  url: "https://github.com/org/app/pull/7",
  author: "author_corp",
  recipients,
  teams: [],
  reason: "Waiting on review",
  ...extra,
});
const target = { botToken: BOT, webhookUrl: null, fallbackChannel: "#eng" };

describe("resolution order and delivery", () => {
  it("saved beats email beats directory beats plain", async () => {
    slack.pages = [{ members: [{ id: "UDIRSAV", name: "saved1" }, { id: "UDIREML", name: "email1" }, { id: "UDIR001", name: "dir1" }] }];
    await dir.ensureIndex(BOT, "TDIR0001");
    slack.emails = { "e@x.dev": "UEMAIL1" };
    const members = resolveMembers({ saved1_corp: { TDIR0001: { slackId: "USAVED1", updatedBy: "x", updatedAt: "" } } }, { email1_corp: { email: "e@x.dev" } }, null, "TDIR0001", "TDIR0001");
    const directory = await dir.directoryLookupFor(BOT, "TDIR0001");
    const r = await deliverNudge(nudge(["saved1_corp", "email1_corp", "dir1_corp", "nobody_corp"]), members, target, { workspaceId: "TDIR0001", directory });
    expect(r.deliveries.map((d) => [d.recipient, d.slackUserId ?? null])).toEqual([
      ["saved1_corp", "USAVED1"],
      ["email1_corp", "UEMAIL1"],
      ["dir1_corp", "UDIR001"],
      ["nobody_corp", null],
    ]);
    expect(String(slack.posts[0].text)).toContain("@nobody_corp");
    expect(r.pendingDirectory).toBeUndefined();
    await settle();
    expect(identities.members.dir1_corp.TDIR0001).toMatchObject({ slackId: "UDIR001", source: "directory" });
    expect(identities.members.saved1_corp).toBeUndefined();
  });

  it("before the index is ready: plain mentions now, pendingDirectory; once ready, everyone is tagged", async () => {
    slack.pages = [{ members: [{ id: "UA00001", name: "aa11" }, { id: "UB00001", name: "bb22" }] }];
    const directory = await dir.directoryLookupFor(BOT, "TDIR0001");
    const first = await deliverNudge(nudge(["aa11_corp", "bb22_corp"]), {}, target, { workspaceId: "TDIR0001", directory });
    expect(first.pendingDirectory).toBe(true);
    expect(String(slack.posts[0].text)).not.toContain("<@");
    await settle();
    const again = await deliverNudge(nudge(["aa11_corp", "bb22_corp"]), {}, target, { workspaceId: "TDIR0001", directory });
    expect(again.pendingDirectory).toBeUndefined();
    expect(String(slack.posts[1].text)).toContain("<@UA00001>");
    expect(String(slack.posts[1].text)).toContain("<@UB00001>");
  });

  it("a 65-person team with no saved IDs: the first 15 tagged from the directory, then +50 more", async () => {
    const people = Array.from({ length: 65 }, (_, i) => `p${String(i).padStart(2, "0")}_corp`);
    slack.pages = [{ members: people.map((p, i) => ({ id: `UP${String(i).padStart(5, "0")}`, name: p.replace(/_corp$/, "") })) }];
    await dir.ensureIndex(BOT, "TDIR0001");
    const n = nudge([], { teams: ["org/big"] });
    const merged = mergeTeamMembers(n, people, null);
    const expanded = { ...n, recipients: merged.recipients, teamNote: merged.teamNote };
    const r = await deliverNudge(expanded, {}, target, { workspaceId: "TDIR0001", directory: await dir.directoryLookupFor(BOT, "TDIR0001") });
    const text = String(slack.posts[0].text);
    expect(text.match(/<@UP\d{5}>/g)).toHaveLength(15);
    expect(text).toContain("+50 more");
    expect(r.deliveries.every((d) => d.slackUserId)).toBe(true);
  });

  it("does nothing without a bot for the workspace", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", "");
    expect(await dir.directoryLookupFor(null, "TDIR0001")).toBeNull();
  });
});

describe("refresh API", () => {
  const req = (method: string, headers: Record<string, string> = {}) => new Request("http://localhost/api/slack/directory", { method, headers });
  it("approvers only, same-origin, once per 10 minutes", async () => {
    vi.doMock("@/lib/server/actor", () => ({ resolveActor: async (r: Request) => ({ login: r.headers.get("x-who") ?? "dev", token: null }) }));
    const api = await import("../server/directoryApi");
    api.resetDirectoryRefreshes();
    slack.pages = [{ members: [{ id: "U1", name: "ab12cd" }] }];
    expect((await api.directoryPost(req("POST", { "x-who": "dev" }))).status).toBe(403);
    expect((await api.directoryPost(req("POST", { "x-who": "boss", origin: "https://evil.example", "sec-fetch-site": "cross-site" }))).status).toBe(403);
    const ok = await api.directoryPost(req("POST", { "x-who": "boss" }));
    expect(ok.status).toBe(202);
    const body = await ok.json();
    expect(JSON.stringify(body)).not.toContain(BOT);
    expect(body.workspace).toEqual({ id: "TDIR0001", name: "Dir WS" });
    const again = await api.directoryPost(req("POST", { "x-who": "boss" }));
    expect(again.status).toBe(429);
    await settle();
    const status = await (await api.directoryGet(req("GET", { "x-who": "dev" }))).json();
    expect(status).toMatchObject({ state: "ready", scanned: 1, canRefresh: false });
    clock += api.REFRESH_COOLDOWN_MS;
    expect((await api.directoryPost(req("POST", { "x-who": "boss" }))).status).toBe(202);
  });
});
