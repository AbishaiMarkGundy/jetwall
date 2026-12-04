// Session helpers shared by route handlers and the proxy (so no "server-only").
import { getToken } from "next-auth/jwt";

/** Encrypts session cookies; every replica must share it. AUTH_SECRET is the legacy name. */
export const authSecret = process.env.JETWALL_AUTH_SECRET || process.env.AUTH_SECRET || undefined;

/** "Sign in with GitHub" through a registered OAuth app. */
export const oauthConfigured = Boolean(authSecret && process.env.AUTH_GITHUB_ID && process.env.AUTH_GITHUB_SECRET);

/** "Connect with gh": users bring their own `gh auth token` (see /connect). Opt-in. */
export const tokenLoginEnabled = Boolean(authSecret) && process.env.JETWALL_TOKEN_LOGIN === "true";

/** Any per-user sign-in is available, so user-facing routes require a session. */
export const authConfigured = oauthConfigured || tokenLoginEnabled;

/**
 * When per-user sign-in is configured (team hosting), every user-facing route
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
      const jwt = await getToken({ req, secret: authSecret, secureCookie });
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
