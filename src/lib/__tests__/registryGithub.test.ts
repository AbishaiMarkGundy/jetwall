import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newTeam } from "../config";
import { githubBackend } from "../server/registry/github";

/** A tiny in-memory GitHub: branches hold one file; PRs carry a body. */
function fakeGitHub() {
  const branches = new Map<string, string | null>([["main", null]]);
  const prs: { number: number; head: string; body: string; state: string }[] = [];
  const calls: string[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const u = new URL(url);
    const path = u.pathname.replace("/repos/acme/cfg", "");
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push(`${method} ${path}`);
    if (method === "GET" && path === "") return json(200, { default_branch: "main" });
    if (method === "GET" && path.startsWith("/contents/")) {
      const c = branches.get(u.searchParams.get("ref")!);
      return c == null ? json(404, { message: "Not Found" }) : json(200, { content: Buffer.from(c).toString("base64"), sha: `sha-${c.length}` });
    }
    if (method === "GET" && path.startsWith("/git/ref/heads/")) return json(200, { object: { sha: "abc" } });
    if (method === "POST" && path === "/git/refs") {
      branches.set(body.ref.replace("refs/heads/", ""), branches.get("main") ?? null);
      return json(201, {});
    }
    if (method === "PUT" && path.startsWith("/contents/")) {
      branches.set(body.branch, Buffer.from(body.content, "base64").toString());
      return json(200, {});
    }
    if (method === "POST" && path === "/pulls") {
      const pr = { number: prs.length + 1, head: body.head, body: body.body, state: "open" };
      prs.push(pr);
      return json(201, { number: pr.number, html_url: `https://github.com/acme/cfg/pull/${pr.number}` });
    }
    const view = (p: (typeof prs)[number]) => ({ number: p.number, html_url: `https://github.com/acme/cfg/pull/${p.number}`, body: p.body, created_at: "2026-12-01T00:00:00Z", state: p.state, user: { login: "jetwall-bot" }, head: { ref: p.head, sha: "x" } });
    if (method === "GET" && path === "/pulls") return json(200, prs.filter((p) => p.state === "open").map(view));
    const m = path.match(/^\/pulls\/(\d+)(\/merge|\/update-branch)?$/);
    if (m) {
      const pr = prs[Number(m[1]) - 1];
      if (method === "GET") return json(200, view(pr));
      if (m[2] === "/update-branch") return json(202, {});
      if (m[2] === "/merge") {
        branches.set("main", branches.get(pr.head) ?? null);
        pr.state = "merged";
        return json(200, {});
      }
      if (method === "PATCH") {
        pr.state = "closed";
        return json(200, {});
      }
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    return json(500, { message: `unhandled ${method} ${path}` });
  });
  return { branches, prs, calls, fetchMock };
}

describe("GitHub-backed team registry", () => {
  let gh: ReturnType<typeof fakeGitHub>;
  beforeEach(() => {
    gh = fakeGitHub();
    vi.stubGlobal("fetch", gh.fetchMock);
    vi.stubEnv("GITHUB_TOKEN", "server-token");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("proposes as a PR, lists it, and applies it on approve", async () => {
    const b = githubBackend("acme/cfg", "jetwall/teams.json", null);
    const actor = { login: "mira", token: "user-token" };
    const team = { ...newTeam("Platform", ["mira"]), id: "platform", slackWebhookUrl: "https://hooks.slack.com/secret" };

    const p = await b.propose(actor, { kind: "create", teamId: "platform", team, note: "new team" });
    expect(p.url).toBe("https://github.com/acme/cfg/pull/1");
    expect(gh.branches.get("main")).toBeNull(); // nothing applied yet

    const pending = await b.read(actor);
    expect(pending.teams).toEqual([]);
    expect(pending.proposals).toHaveLength(1);
    expect(pending.proposals[0]).toMatchObject({ kind: "create", teamId: "platform", proposedBy: "mira", note: "new team" });

    await b.decide(actor, p.id, "approve");
    const file = JSON.parse(gh.branches.get("main")!);
    expect(file.teams.map((t: { id: string }) => t.id)).toEqual(["platform"]);
    expect(file.teams[0].slackWebhookUrl).toBe(""); // secrets never reach the repo
    const after = await b.read(actor);
    expect(after.proposals).toHaveLength(0);
    expect(after.teams[0].name).toBe("Platform");
  });

  it("re-applies onto the latest base when proposals race", async () => {
    const b = githubBackend("acme/cfg", "jetwall/teams.json", "main");
    const actor = { login: "dex", token: null };
    const a = await b.propose(actor, { kind: "create", teamId: "a", team: { ...newTeam("A"), id: "a" }, note: "" });
    const c = await b.propose(actor, { kind: "create", teamId: "c", team: { ...newTeam("C"), id: "c" }, note: "" });
    await b.decide(actor, a.id, "approve");
    await b.decide(actor, c.id, "approve");
    const ids = JSON.parse(gh.branches.get("main")!).teams.map((t: { id: string }) => t.id);
    expect(ids).toEqual(["a", "c"]); // the second merge didn't drop the first team
  });

  it("reject closes the PR without touching the file", async () => {
    const b = githubBackend("acme/cfg", "jetwall/teams.json", "main");
    const actor = { login: "kai", token: "t" };
    const p = await b.propose(actor, { kind: "create", teamId: "x", team: { ...newTeam("X"), id: "x" }, note: "" });
    await b.decide(actor, p.id, "reject");
    expect(gh.prs[0].state).toBe("closed");
    expect(gh.branches.get("main")).toBeNull();
  });
});
