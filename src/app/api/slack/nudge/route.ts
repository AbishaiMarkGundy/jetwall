import { LOGIN_RE, parseConfig } from "@/lib/config";
import type { Nudge, NudgeKind } from "@/lib/nudges";
import { registryPrimaryTeams, registryTeams } from "@/lib/server/registry";
import { deliveryMembers } from "@/lib/server/slackMembers";
import { resolveGitHubToken } from "@/lib/server/token";
import { deliverNudge, describeRoute, NO_DESTINATION, resolveSlackTarget, routeDeliveryOpts, routeNudge, routeWorkspace } from "@/lib/slack/send";
import { serverBotWorkspace } from "@/lib/slack/workspace";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

const KINDS = new Set<NudgeKind>(["STALE_PR", "UNADDRESSED_COMMENTS", "REVIEWER_FOLLOW_UP", "QUEUE_BLOCKER"]);
// A GitHub login (see LOGIN_RE), optionally an app's "[bot]" account.
const LOGIN = new RegExp(`^(?:${LOGIN_RE.source.slice(1, -1)})(\\[bot\\])?$`);
const isHttps = (s: unknown): s is string => typeof s === "string" && /^https:\/\//.test(s);

/** Validate a client-built nudge: only well-formed fields reach Slack. */
function parseNudge(raw: unknown): Nudge | null {
  if (!raw || typeof raw !== "object") return null;
  const n = raw as Record<string, unknown>;
  if (!KINDS.has(n.kind as NudgeKind) || !isHttps(n.url) || typeof n.title !== "string") return null;
  const logins = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && LOGIN.test(x)) : []);
  const teams = Array.isArray(n.teams) ? n.teams.filter((t): t is string => typeof t === "string" && /^[\w.-]+\/[\w.-]+$/.test(t)) : [];
  const threads = Array.isArray(n.threads)
    ? (n.threads as Record<string, unknown>[])
        .filter((t) => t && isHttps(t.url))
        .slice(0, 5)
        .map((t) => ({
          url: t.url as string,
          path: typeof t.path === "string" ? t.path : null,
          excerpt: String(t.excerpt ?? "").slice(0, 200),
          author: String(t.author ?? ""),
        }))
    : undefined;
  const q = n.queue as Record<string, unknown> | undefined;
  return {
    kind: n.kind as NudgeKind,
    prId: String(n.prId ?? ""),
    repo: String(n.repo ?? ""),
    number: Number(n.number) || 0,
    title: n.title.slice(0, 300),
    url: n.url,
    author: String(n.author ?? ""),
    recipients: logins(n.recipients).slice(0, 20),
    teams: teams.slice(0, 10),
    reason: String(n.reason ?? "").slice(0, 300),
    idleHours: typeof n.idleHours === "number" ? n.idleHours : undefined,
    threads,
    queue: q
      ? { position: typeof q.position === "number" ? q.position : null, state: String(q.state ?? ""), reason: q.reason ? String(q.reason) : null }
      : undefined,
  };
}

export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  const body = await req.json().catch(() => null);
  const nudge = parseNudge(body?.nudge);
  if (!nudge) return Response.json({ error: "Invalid nudge payload" }, { status: 400 });
  if (!nudge.recipients.length && !nudge.teams.length) {
    return Response.json({ error: "Nudge has no recipients" }, { status: 400 });
  }
  const config = parseConfig({ slackMembers: body.slackMembers, slack: body.slack });
  const dryRun = !!body.dryRun;
  // Like digests and queue-blocker mirrors: the PR author's team (from the shared
  // registry, which holds its webhook server-side) first, else the server's or the
  // user's own Slack settings.
  const [teams, primaryTeams, serverWs] = await Promise.all([registryTeams(), registryPrimaryTeams(), serverBotWorkspace()]);
  const route = routeNudge(nudge, teams, resolveSlackTarget(config.slack), primaryTeams, serverWs);
  if (route.kind === "skipped") {
    return Response.json({ dryRun, nudge, skipped: true, route: describeRoute(route), deliveries: [], reason: `${route.team.name} has this kind of nudge turned off` });
  }

  // Sending with server-held Slack credentials (the server's own, or a team's
  // webhook) requires a signed-in GitHub session in production, so a public
  // deployment can't be used as an open relay. User-supplied bot tokens /
  // webhooks are the caller's own.
  const serverHeld = config.slack.mode === "server" || route.kind === "team-webhook" || route.kind === "team-bot";
  if (!dryRun && serverHeld && process.env.NODE_ENV === "production") {
    const { source } = await resolveGitHubToken(req);
    if (source !== "session") {
      return Response.json({ error: "Sign in with GitHub to send nudges with the server's Slack credentials" }, { status: 401 });
    }
  }
  const appUrl = process.env.JETWALL_APP_URL || new URL(req.url).origin;
  // Shared identities (for the workspace the post goes to) first, then the server's config, then this browser's own map.
  const workspaceId = routeWorkspace(route, serverWs);
  const members = await deliveryMembers(config.slackMembers, workspaceId);
  const result = await deliverNudge(nudge, members, route.target, { dryRun, appUrl, workspaceId, ...routeDeliveryOpts(route) });
  if (result.skipped) {
    // Slack is optional: no destination is a result, not an error.
    const reason = result.skipped === NO_DESTINATION && route.team ? `${route.team.name} has no Slack destination` : result.skipped;
    return Response.json({ ...result, skipped: true, reason, route: describeRoute(route) });
  }
  const ok = result.dryRun || result.deliveries.every((d) => d.ok);
  // `route.target` holds the webhook URL: only its description goes back to the browser.
  return Response.json({ ...result, route: describeRoute(route) }, { status: ok ? 200 : 207 });
}
