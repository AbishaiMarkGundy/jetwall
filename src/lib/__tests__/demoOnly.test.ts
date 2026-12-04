import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

async function load(demoOnly: boolean) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_JETWALL_DEMO_ONLY", demoOnly ? "true" : "");
  vi.stubEnv("GITHUB_TOKEN", "ghp_should_never_be_used");
  vi.stubEnv("CRON_SECRET", "s3cret");
  const proxy = await import("@/proxy");
  const token = await import("@/lib/server/token");
  const config = await import("@/lib/config");
  return { ...proxy, ...token, ...config };
}

const req = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) => new NextRequest(`https://demo.example${path}`, init);

afterEach(() => vi.unstubAllEnvs());

describe("demo-only deployment", () => {
  it("refuses every API route except health and a fixed /api/me", async () => {
    const { proxy } = await load(true);
    for (const path of ["/api/github/pulls", "/api/github/actions", "/api/slack/nudge", "/api/connect/preview", "/api/auth/signin/github", "/api/teams/proposals", "/api/cron/nudges", "/api/config", "/api/repos"]) {
      const res = await proxy(req(path, { method: "POST" }));
      expect(res.status, path).toBe(404);
    }
    expect((await proxy(req("/api/healthz"))).headers.get("x-middleware-next")).toBe("1");
    const me = await (await proxy(req("/api/me"))).json();
    expect(me).toMatchObject({ signedIn: false, tokenSource: null, demoOnly: true });
  });

  it("sends sign-in and connect pages home", async () => {
    const { proxy } = await load(true);
    for (const path of ["/connect", "/signin", "/signed-out"]) {
      const res = await proxy(req(path));
      expect(res.status, path).toBeGreaterThanOrEqual(300);
      expect(new URL(res.headers.get("location")!).pathname).toBe("/");
    }
    expect((await proxy(req("/inbox"))).headers.get("x-middleware-next")).toBe("1");
  });

  it("never resolves a token and keeps Demo Mode on", async () => {
    const { resolveGitHubToken, serverGitHubToken, cronAuthorized, parseConfig } = await load(true);
    expect(await resolveGitHubToken(new Request("https://demo.example/api/github/pulls"))).toEqual({ token: null, source: null, login: null });
    expect(serverGitHubToken()).toBeNull();
    expect(cronAuthorized(new Request("https://demo.example", { headers: { authorization: "Bearer s3cret" } }))).toBe(false);
    expect(parseConfig({ demoMode: false }).demoMode).toBe(true);
  });

  it("changes nothing when the flag is off", async () => {
    const { proxy, resolveGitHubToken, parseConfig } = await load(false);
    expect((await proxy(req("/api/github/pulls", { method: "POST" }))).headers.get("x-middleware-next")).toBe("1");
    expect((await proxy(req("/connect"))).headers.get("x-middleware-next")).toBe("1");
    expect((await resolveGitHubToken(new Request("https://x.example"))).source).toBe("env");
    expect(parseConfig({ demoMode: false }).demoMode).toBe(false);
  });
});
