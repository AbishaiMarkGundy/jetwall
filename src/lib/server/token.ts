import "server-only";
import { getToken } from "next-auth/jwt";
import { authConfigured } from "@/auth";

export type TokenSource = "session" | "env" | null;

/**
 * When GitHub OAuth is configured (team hosting), every user-facing route
 * requires a signed-in session: the shared GITHUB_TOKEN is reserved for the
 * scheduled cron routes, so anonymous visitors can't read through it.
 * Set JETWALL_ALLOW_ANONYMOUS=true to opt out.
 */
const allowAnonymous = () => process.env.JETWALL_ALLOW_ANONYMOUS === "true";

/** Read the session JWT. Behind a TLS-terminating ingress the request URL is
 * http while the cookie is the __Secure- variant, so try both names. */
export async function readSession(req: Request) {
  if (!authConfigured) return null;
  for (const secureCookie of [true, false]) {
    try {
      const jwt = await getToken({ req, secret: process.env.AUTH_SECRET, secureCookie });
      if (jwt) return jwt;
    } catch {
      // try the other cookie name
    }
  }
  return null;
}

export async function resolveGitHubToken(req: Request): Promise<{ token: string | null; source: TokenSource; login: string | null }> {
  const jwt = await readSession(req);
  const t = jwt?.githubToken;
  if (typeof t === "string" && t) return { token: t, source: "session", login: typeof jwt?.login === "string" ? jwt.login : null };
  const env = process.env.GITHUB_TOKEN;
  if (env && (!authConfigured || allowAnonymous())) return { token: env, source: "env", login: null };
  return { token: null, source: null, login: null };
}

/** Token for scheduled jobs: always the server's own GITHUB_TOKEN. */
export function serverGitHubToken(): string | null {
  return process.env.GITHUB_TOKEN || null;
}

export function cronAuthorized(req: Request) {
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
