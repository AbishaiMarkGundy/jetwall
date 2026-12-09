import "server-only";
import { createHash } from "node:crypto";
import { withBase } from "@/lib/basePath";
import { verifyGitHubToken } from "./githubToken";
import { authConfigured } from "./session";
import { resolveGitHubToken } from "./token";

// Who's calling the agent / API endpoints (/api/mcp, /api/v1/*): a GitHub token as a
// bearer (`gh auth token`), else the browser session, else "local" when this instance
// has no sign-in. Verified tokens are cached by their sha256, never by value.

export interface ApiCaller {
  login: string;
  /** The caller's GitHub token (null in a local run without GITHUB_TOKEN). */
  token: string | null;
  source: "bearer" | "session" | "local";
  /** This instance's base URL, for links. */
  appUrl: string;
}

const VERIFY_TTL_MS = 10 * 60_000;
const verified = new Map<string, { at: number; login: string }>();
const RATE_PER_MIN = 60;
const calls = new Map<string, number[]>();

/** Tests: forget verified tokens and rate-limit windows. */
export function resetBearerState() {
  verified.clear();
  calls.clear();
}

/** The caller, or why not (a message safe to return). */
export async function identifyCaller(req: Request): Promise<{ ok: true; caller: ApiCaller } | { ok: false; message: string }> {
  const appUrl = new URL(withBase("/"), req.url).toString().replace(/\/$/, "");
  const auth = req.headers.get("authorization");
  if (auth && /^bearer\s+/i.test(auth)) {
    const raw = auth.replace(/^bearer\s+/i, "").trim();
    const key = createHash("sha256").update(raw).digest("hex");
    const hit = verified.get(key);
    if (hit && Date.now() - hit.at < VERIFY_TTL_MS) return { ok: true, caller: { login: hit.login, token: raw, source: "bearer", appUrl } };
    const check = await verifyGitHubToken(raw);
    if (!check.ok) {
      const message = {
        malformed: "That isn't a GitHub token. Use Authorization: Bearer $(gh auth token).",
        invalid: "GitHub didn't accept that token.",
        missing_scopes: `The GitHub token is missing scopes: ${check.missing?.join(", ")}.`,
        unavailable: "Couldn't reach GitHub to check the token. Try again.",
      }[check.reason];
      return { ok: false, message };
    }
    if (verified.size > 1000) verified.clear();
    verified.set(key, { at: Date.now(), login: check.login });
    return { ok: true, caller: { login: check.login, token: raw, source: "bearer", appUrl } };
  }
  const session = await resolveGitHubToken(req);
  if (session.source === "session" && session.login) return { ok: true, caller: { login: session.login, token: session.token, source: "session", appUrl } };
  if (!authConfigured) return { ok: true, caller: { login: process.env.JETWALL_LOCAL_LOGIN || "local", token: session.token, source: "local", appUrl } };
  return { ok: false, message: "Connect with a GitHub token: Authorization: Bearer $(gh auth token)." };
}

/** At most 60 calls a minute per login, across MCP and the API. Null: go ahead. */
export function rateLimited(login: string): string | null {
  const key = login.toLowerCase();
  const now = Date.now();
  const recent = (calls.get(key) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= RATE_PER_MIN) {
    calls.set(key, recent);
    return `Rate limited: at most ${RATE_PER_MIN} calls a minute. Try again shortly.`;
  }
  recent.push(now);
  calls.set(key, recent);
  return null;
}
