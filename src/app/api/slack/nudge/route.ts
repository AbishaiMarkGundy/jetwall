import { LOGIN_RE, parseConfig } from "@/lib/config";
import type { Nudge, NudgeKind } from "@/lib/nudges";
import { resolveGitHubToken } from "@/lib/server/token";
import { sendManualNudge } from "@/lib/server/nudgeService";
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
  const github = await resolveGitHubToken(req);
  const { status, body: out } = await sendManualNudge({
    nudge,
    // Expands requested GitHub teams with the same token the app reads PRs with.
    githubToken: github.token,
    slack: config.slack,
    slackMembers: config.slackMembers,
    dryRun: !!body.dryRun,
    appUrl: process.env.JETWALL_APP_URL || new URL(req.url).origin,
    // Sending with server-held Slack credentials (the server's own, or a team's app or
    // webhook) requires a signed-in GitHub session in production, so a public
    // deployment can't be used as an open relay. User-supplied bot tokens / webhooks
    // are the caller's own.
    requireServerAuth: async (serverHeld) =>
      serverHeld && process.env.NODE_ENV === "production" && github.source !== "session" ? "Sign in with GitHub to send nudges with the server's Slack credentials" : null,
  });
  return Response.json(out, { status });
}
