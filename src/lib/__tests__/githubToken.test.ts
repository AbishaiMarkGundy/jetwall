import { describe, expect, it, vi } from "vitest";
import { verifyGitHubToken } from "@/lib/server/githubToken";

const TOKEN = "gho_" + "a".repeat(36);

function mockFetch(status: number, body: unknown, scopes: string | null) {
  return vi.fn(async () => {
    const headers = new Headers();
    if (scopes !== null) headers.set("x-oauth-scopes", scopes);
    return new Response(JSON.stringify(body), { status, headers });
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("verifyGitHubToken", () => {
  it("accepts a valid token and returns login, avatar and scopes", async () => {
    const f = mockFetch(200, { login: "mira", avatar_url: "https://avatars.example/mira" }, "gist, read:org, repo, workflow");
    expect(await verifyGitHubToken(TOKEN, f)).toEqual({
      ok: true, login: "mira", avatarUrl: "https://avatars.example/mira", scopes: ["gist", "read:org", "repo", "workflow"],
    });
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/user");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("counts admin:org as read:org", async () => {
    const r = await verifyGitHubToken(TOKEN, mockFetch(200, { login: "dex" }, "repo, admin:org"));
    expect(r).toMatchObject({ ok: true, login: "dex", avatarUrl: null });
  });

  it("reports missing scopes", async () => {
    const r = await verifyGitHubToken(TOKEN, mockFetch(200, { login: "noor" }, "gist"));
    expect(r).toEqual({ ok: false, reason: "missing_scopes", missing: ["repo", "read:org"] });
  });

  it("accepts a fine-grained token with no scopes header", async () => {
    const r = await verifyGitHubToken("github_pat_" + "b".repeat(40), mockFetch(200, { login: "fg" }, null));
    expect(r).toEqual({ ok: true, login: "fg", avatarUrl: null, scopes: null });
  });

  it("treats 401 as invalid", async () => {
    expect(await verifyGitHubToken(TOKEN, mockFetch(401, { message: "Bad credentials" }, null))).toEqual({ ok: false, reason: "invalid" });
  });

  it("treats a network failure as unavailable", async () => {
    const f = vi.fn(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    expect(await verifyGitHubToken(TOKEN, f)).toEqual({ ok: false, reason: "unavailable" });
  });

  it.each([
    ["undefined", undefined],
    ["a number", 42],
    ["empty", ""],
    ["not a token", "not-a-token"],
    ["too short", "gho_abc"],
    ["too long", "gho_" + "a".repeat(256)],
    ["embedded newline", "gho_" + "a".repeat(18) + "\n" + "a".repeat(18)],
  ])("rejects %s as malformed without calling GitHub", async (_, input) => {
    const f = mockFetch(200, { login: "x" }, "repo, read:org");
    expect(await verifyGitHubToken(input, f)).toEqual({ ok: false, reason: "malformed" });
    expect(f).not.toHaveBeenCalled();
  });
});
