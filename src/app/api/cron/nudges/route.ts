// Stateless scheduled nudges. Called by the Kubernetes CronJob
// (deploy/k8s) or .github/workflows/jetwall-nudges.yml:
//
//   POST /api/cron/nudges            Authorization: Bearer $CRON_SECRET
//   POST /api/cron/nudges?dryRun=1   preview only, nothing is sent
//
// Optional (body or query): kinds / excludeKinds (comma-separated NudgeKinds) and
// stale=all (every currently stale PR, not just ones crossing the SLA in the window:
// the daily reminder), and cron + timeZone: run only when that schedule fired in the
// last windowMinutes, for UTC-only schedulers ("30 9 * * *" in America/Chicago).
// schedule=saved uses the one set in Settings (see /api/settings/stale-schedule).
//
// Config precedence: request body `config` > JETWALL_CONFIG > JETWALL_REPOS.
// Dedup works without storage: see dueNudges() in lib/nudges.ts. Teams can
// switch individual nudge kinds off and mirror queue blockers to their channel.
import { createGitHubClient, fetchScopedPullRequests, parseRepos } from "@/lib/github/fetchers";
import { applyTeamPreferences, dueNudges } from "@/lib/nudges";
import { buildNudgeMessage } from "@/lib/slack/blocks";
import { cronAuthorized, resolveGitHubToken, serverGitHubToken } from "@/lib/server/token";
import { cronWorkspace } from "@/lib/server/workspace";
import { deliverNudge, describeRoute, memberIdFor, postChannelMessage, resolveSlackTarget, routeDeliveryOpts, routeNudge, routeWorkspace, teamDestination, type Delivery } from "@/lib/slack/send";
import { serverBotWorkspace } from "@/lib/slack/workspace";
import { registryPrimaryTeams } from "@/lib/server/registry";
import { deliveryMembers } from "@/lib/server/slackMembers";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";
import { expandNudge } from "@/lib/server/teamExpansion";
import { directoryLookupFor } from "@/lib/server/slackDirectory";
import { checkTimeZone, CronError, firedWithin, parseCron } from "@/lib/cronExpr";
import { currentStaleSchedule } from "@/lib/server/staleSchedule";
import type { NudgeKind } from "@/lib/nudges";

const KIND_SET = new Set<NudgeKind>(["STALE_PR", "UNADDRESSED_COMMENTS", "REVIEWER_FOLLOW_UP", "QUEUE_BLOCKER"]);

/** "STALE_PR,QUEUE_BLOCKER" or ["STALE_PR"] → valid kinds; undefined when none given. */
function parseKinds(v: unknown): NudgeKind[] | undefined {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  const out = list.map((k) => String(k).trim().toUpperCase()).filter((k): k is NudgeKind => KIND_SET.has(k as NudgeKind));
  return out.length ? [...new Set(out)] : undefined;
}

async function handle(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  const url = new URL(req.url);
  const dryRun = ["1", "true"].includes(url.searchParams.get("dryRun") ?? "");
  const session = await resolveGitHubToken(req);

  // Live sends need the cron secret. Dry runs are also allowed for a signed-in
  // user (the Settings "Preview" button) and for local development.
  const devPreview = dryRun && !process.env.CRON_SECRET && process.env.NODE_ENV !== "production";
  if (!cronAuthorized(req) && !(dryRun && session.source === "session") && !devPreview) {
    return Response.json({ error: "Unauthorized. Send Authorization: Bearer $CRON_SECRET." }, { status: 401 });
  }
  const token = serverGitHubToken() ?? session.token;
  if (!token) return Response.json({ error: "No GitHub token: set GITHUB_TOKEN" }, { status: 500 });

  const body = req.method === "POST" ? await req.json().catch(() => null) : null;

  // A schedule passed in (or schedule=saved: the one set in Settings): answer "not now"
  // before touching GitHub.
  const saved = (url.searchParams.get("schedule") ?? body?.schedule) === "saved" ? (await currentStaleSchedule()).schedule : null;
  const cronExpr = saved?.cron ?? url.searchParams.get("cron") ?? (typeof body?.cron === "string" ? body.cron : null);
  if (cronExpr) {
    const tz = saved?.timeZone ?? url.searchParams.get("timeZone") ?? (typeof body?.timeZone === "string" ? body.timeZone : null) ?? process.env.JETWALL_TIME_ZONE ?? "UTC";
    const window = Number(url.searchParams.get("windowMinutes") ?? body?.windowMinutes ?? 15) || 15;
    try {
      if (!firedWithin(parseCron(cronExpr), checkTimeZone(tz), Date.now(), window)) {
        return Response.json({ dryRun, skipped: true, reason: `Not scheduled now ("${cronExpr}" in ${tz}, checked the last ${window} min)`, nudges: [] });
      }
    } catch (err) {
      if (err instanceof CronError) return Response.json({ error: `Bad schedule: ${err.message}` }, { status: 400 });
      throw err;
    }
  }
  const config = await cronWorkspace(body);
  const repos = parseRepos(config?.repos ?? []);
  if (!config || !repos.length) {
    return Response.json({ error: "No repositories configured (body.config.repos, JETWALL_CONFIG or JETWALL_REPOS)" }, { status: 400 });
  }
  const windowMinutes = Number(url.searchParams.get("windowMinutes") ?? body?.windowMinutes ?? process.env.JETWALL_CRON_WINDOW_MINUTES ?? 60) || 60;
  const repeatEveryHours = Number(body?.repeatEveryHours ?? process.env.JETWALL_REPEAT_HOURS ?? 24) || 24;

  const kinds = parseKinds(url.searchParams.get("kinds") ?? body?.kinds);
  const excludeKinds = parseKinds(url.searchParams.get("excludeKinds") ?? body?.excludeKinds);
  const staleMode = (url.searchParams.get("stale") ?? body?.stale) === "all" ? "all" : "window";

  const { pulls, errors } = await fetchScopedPullRequests(createGitHubClient(token), repos);
  const primaryTeams = await registryPrimaryTeams();
  const due = applyTeamPreferences(dueNudges(pulls, config.sla, { windowMinutes, repeatEveryHours, kinds, excludeKinds, staleMode }), config.teams, primaryTeams);
  const target = resolveSlackTarget(null); // cron always uses server-side Slack credentials
  const appUrl = process.env.JETWALL_APP_URL || url.origin;
  const serverWs = await serverBotWorkspace();
  const membersByWs = new Map<string, Promise<Awaited<ReturnType<typeof deliveryMembers>>>>();
  const membersIn = (ws: string) => {
    if (!membersByWs.has(ws)) membersByWs.set(ws, deliveryMembers(config.slackMembers, ws));
    return membersByWs.get(ws)!;
  };

  const results = await Promise.all(
    due.map(async (raw) => {
      // Same routing as manual nudges: the repo's team, else the author's, else the server default.
      const route = routeNudge(raw, config.teams, target, primaryTeams, serverWs);
      // People, never team handles: requested GitHub teams become their members.
      const { nudge: n, teamExpansion } = await expandNudge(raw, { token, routedTeamMembers: route.team?.members });
      if (route.kind === "skipped") return { nudge: n, deliveries: [], preview: undefined, mirror: null, route: describeRoute(route), teamExpansion };
      const workspaceId = routeWorkspace(route, serverWs);
      const members = await membersIn(workspaceId);
      const directory = await directoryLookupFor(route.target.botToken, workspaceId);
      const r = await deliverNudge(n, members, route.target, { dryRun, appUrl, workspaceId, directory, ...routeDeliveryOpts(route) });
      // Mirror merge-queue blockers into the team's channel, unless the nudge already went there.
      const team = n.kind === "QUEUE_BLOCKER" && route.kind === "default" ? route.team : null;
      const dest = team ? teamDestination(team, target, serverWs) : null;
      let mirror: Delivery | null = null;
      if (team && dest && team.notify.mirrorBlockersToChannel) {
        const ct = { botToken: dest.target.botToken, channel: dest.target.fallbackChannel, webhookUrl: dest.target.webhookUrl };
        mirror = dryRun
          ? { recipient: ct.channel || "team webhook", via: "channel", ok: true }
          : await postChannelMessage(
              buildNudgeMessage(n, [memberIdFor(members, n.author) ? `<@${memberIdFor(members, n.author)}>` : `@${n.author}`], { appUrl }),
              ct,
              { user: team.workflowMentions === "text-only" ? null : memberIdFor(members, n.author), mode: team.workflowMentions },
            );
      }
      return { ...r, mirror, route: describeRoute(route), teamExpansion };
    }),
  );

  return Response.json({
    dryRun,
    ranAt: new Date().toISOString(),
    windowMinutes,
    repeatEveryHours,
    ...(kinds ? { kinds } : {}),
    ...(excludeKinds ? { excludeKinds } : {}),
    stale: staleMode,
    scanned: pulls.length,
    repos,
    githubErrors: errors,
    nudges: results.map((r) => ({
      kind: r.nudge.kind,
      pr: `${r.nudge.repo}#${r.nudge.number}`,
      recipients: r.nudge.recipients,
      teams: r.nudge.teams,
      reason: r.nudge.reason,
      route: r.route,
      teamExpansion: r.teamExpansion,
      deliveries: r.mirror ? [...r.deliveries, r.mirror] : r.deliveries,
      ...(dryRun ? { preview: r.preview } : {}),
    })),
  });
}

export const GET = handle;
export const POST = handle;
