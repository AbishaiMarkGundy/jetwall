// Session helpers shared by route handlers and the proxy (so no "server-only").
import { getToken } from "next-auth/jwt";

export const authConfigured = Boolean(
  process.env.AUTH_SECRET && process.env.AUTH_GITHUB_ID && process.env.AUTH_GITHUB_SECRET,
);

/**
 * When GitHub OAuth is configured (team hosting), every user-facing route
 * requires a signed-in session: the shared GITHUB_TOKEN is reserved for the
 * scheduled cron routes, so anonymous visitors can't read through it.
 * Set JETWALL_ALLOW_ANONYMOUS=true to opt out.
 */
export const allowAnonymous = () => process.env.JETWALL_ALLOW_ANONYMOUS === "true";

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

/** A session that actually carries this user's GitHub token. */
export async function hasGitHubSession(req: Request) {
  const jwt = await readSession(req);
  return typeof jwt?.githubToken === "string" && jwt.githubToken.length > 0;
}
