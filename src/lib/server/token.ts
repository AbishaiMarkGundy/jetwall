import "server-only";
import { allowAnonymous, authConfigured, readSession } from "./session";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

export { DEMO_ONLY, demoOnlyResponse };

export { readSession };

export type TokenSource = "session" | "env" | null;

export async function resolveGitHubToken(req: Request): Promise<{ token: string | null; source: TokenSource; login: string | null }> {
  if (DEMO_ONLY) return { token: null, source: null, login: null };
  const jwt = await readSession(req);
  const t = jwt?.githubToken;
  if (typeof t === "string" && t) return { token: t, source: "session", login: typeof jwt?.login === "string" ? jwt.login : null };
  const env = process.env.GITHUB_TOKEN;
  if (env && (!authConfigured || allowAnonymous())) return { token: env, source: "env", login: null };
  return { token: null, source: null, login: null };
}

/** Token for scheduled jobs: always the server's own GITHUB_TOKEN. */
export function serverGitHubToken(): string | null {
  if (DEMO_ONLY) return null;
  return process.env.GITHUB_TOKEN || null;
}

export function cronAuthorized(req: Request) {
  if (DEMO_ONLY) return false;
  const secret = process.env.CRON_SECRET;
  return !!secret && req.headers.get("authorization") === `Bearer ${secret}`;
}

export function unauthorized() {
  return Response.json(
    { error: authConfigured ? "Sign in with GitHub to continue." : "Not connected to GitHub. Sign in with GitHub or set GITHUB_TOKEN, or switch on Demo Mode." },
    { status: 401 },
  );
}

export function errorResponse(err: unknown, status = 502) {
  const message = err instanceof Error ? err.message : String(err);
  return Response.json({ error: message }, { status });
}
