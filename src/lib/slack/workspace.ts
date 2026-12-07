import "server-only";
import { createHash } from "node:crypto";
import { WebClient } from "@slack/web-api";
import type { SlackWorkspace } from "../config";

// A team's own Slack app, and the server's: which workspace a bot token belongs to,
// and what to tell people when Slack says no. Clients are created per call from the
// token they're given; no token is ever kept in memory beyond the call.

/** What "Send test message" posts. */
export const TEST_MESSAGE = "Jetwall is connected to this channel";

/** Every Slack token in `text` shown as "xoxb-…". Use on any error text that leaves the server. */
export function redactTokens(text: string): string {
  return text.replace(/xox[abporse]-[A-Za-z0-9-]+/g, (m) => `${m.slice(0, 4)}-…`);
}

/** Slack's error code from a WebClient error ("not_in_channel"), or null. */
export function slackErrorCode(err: unknown): string | null {
  const data = (err as { data?: { error?: unknown } } | null)?.data;
  if (typeof data?.error === "string") return data.error;
  const m = /An API error occurred: ([a-z_]+)/.exec(err instanceof Error ? err.message : "");
  return m ? m[1] : null;
}

/** The scope a missing_scope error needs. */
function neededScope(err: unknown): string | null {
  const needed = (err as { data?: { needed?: unknown } } | null)?.data?.needed;
  return typeof needed === "string" ? needed : null;
}

/** What to do about a Slack error, in words. Null when there's nothing specific to say. */
export function slackHint(code: string | null, opts: { botName?: string | null; scope?: string | null } = {}): string | null {
  switch (code) {
    case "not_in_channel":
    case "channel_not_found":
      return `Invite the app to the channel: /invite @${opts.botName || "your Jetwall app"}`;
    case "invalid_auth":
    case "token_revoked":
    case "account_inactive":
    case "not_authed":
      return "Reinstall the app to your workspace and paste the new Bot User OAuth Token (xoxb-…)";
    case "missing_scope":
      return `Add the ${opts.scope ? `${opts.scope} scope` : "missing scope"} under OAuth & Permissions → Bot Token Scopes, reinstall, and paste the new token`;
    case "is_archived":
      return "That channel is archived: pick another channel";
    case "ratelimited":
      return "Slack is rate limiting this app: try again in a minute";
    default:
      return null;
  }
}

export interface SlackFailure {
  ok: false;
  code: string | null;
  /** Token-free. */
  error: string;
  hint: string | null;
}

/** A Slack error as something safe to return or log. */
export function slackFailure(err: unknown, botName?: string | null): SlackFailure {
  const code = slackErrorCode(err);
  const raw = err instanceof Error ? err.message : String(err);
  return { ok: false, code, error: redactTokens(code ?? raw), hint: slackHint(code, { botName, scope: neededScope(err) }) };
}

/** auth.test: which workspace and bot user a token is. Never throws. */
export async function authTest(token: string): Promise<({ ok: true; botName: string | null } & SlackWorkspace) | SlackFailure> {
  try {
    const res = await new WebClient(token).auth.test();
    if (!res.ok || !res.team_id) return { ok: false, code: res.error ?? null, error: redactTokens(res.error ?? "auth.test failed"), hint: slackHint(res.error ?? null) };
    return { ok: true, id: res.team_id, name: res.team || res.team_id, botUserId: res.user_id ?? "", botName: res.user ?? null };
  } catch (err) {
    return slackFailure(err);
  }
}

// SLACK_BOT_TOKEN's workspace, looked up once per token value. Only the workspace is
// cached, keyed by a hash so the token itself isn't held in this map.
const serverWs = new Map<string, Promise<SlackWorkspace | null>>();

/** The server bot's (SLACK_BOT_TOKEN) workspace, or null when there's no server bot or it can't be checked. */
export function serverBotWorkspace(token: string | null | undefined = process.env.SLACK_BOT_TOKEN): Promise<SlackWorkspace | null> {
  if (!token) return Promise.resolve(null);
  const key = createHash("sha256").update(token).digest("hex");
  let p = serverWs.get(key);
  if (!p) {
    p = authTest(token).then((r) => (r.ok ? { id: r.id, name: r.name, botUserId: r.botUserId } : null));
    // A failed check (Slack down) is retried next time.
    p.then((ws) => ws || serverWs.delete(key));
    serverWs.set(key, p);
  }
  return p;
}

/** Tests: forget the cached server workspace. */
export function resetServerWorkspaceCache() {
  serverWs.clear();
}
