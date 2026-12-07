// Stateless scheduled nudges. Called by the Kubernetes CronJob
// (deploy/k8s) or .github/workflows/jetwall-nudges.yml:
//
//   POST /api/cron/nudges            Authorization: Bearer $CRON_SECRET
//   POST /api/cron/nudges?dryRun=1   preview only, nothing is sent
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
  const config = await cronWorkspace(body);
  const repos = parseRepos(config?.repos ?? []);
  if (!config || !repos.length) {
    return Response.json({ error: "No repositories configured (body.config.repos, JETWALL_CONFIG or JETWALL_REPOS)" }, { status: 400 });
  }
  const windowMinutes = Number(url.searchParams.get("windowMinutes") ?? body?.windowMinutes ?? process.env.JETWALL_CRON_WINDOW_MINUTES ?? 60) || 60;
  const repeatEveryHours = Number(body?.repeatEveryHours ?? process.env.JETWALL_REPEAT_HOURS ?? 24) || 24;

  const { pulls, errors } = await fetchScopedPullRequests(createGitHubClient(token), repos);
  const primaryTeams = await registryPrimaryTeams();
  const due = applyTeamPreferences(dueNudges(pulls, config.sla, { windowMinutes, repeatEveryHours }), config.teams, primaryTeams);
  const target = resolveSlackTarget(null); // cron always uses server-side Slack credentials
  const appUrl = process.env.JETWALL_APP_URL || url.origin;
  const serverWs = await serverBotWorkspace();
  const membersByWs = new Map<string, Promise<Awaited<ReturnType<typeof deliveryMembers>>>>();
  const membersIn = (ws: string) => {
    if (!membersByWs.has(ws)) membersByWs.set(ws, deliveryMembers(config.slackMembers, ws));
    return membersByWs.get(ws)!;
  };

  const results = await Promise.all(
    due.map(async (n) => {
      // Same routing as manual nudges: the repo's team, else the author's, else the server default.
      const route = routeNudge(n, config.teams, target, primaryTeams, serverWs);
      if (route.kind === "skipped") return { nudge: n, deliveries: [], preview: undefined, mirror: null, route: describeRoute(route) };
      const workspaceId = routeWorkspace(route, serverWs);
      const members = await membersIn(workspaceId);
      const r = await deliverNudge(n, members, route.target, { dryRun, appUrl, workspaceId, ...routeDeliveryOpts(route) });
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
      return { ...r, mirror, route: describeRoute(route) };
    }),
  );

  return Response.json({
    dryRun,
    ranAt: new Date().toISOString(),
    windowMinutes,
    repeatEveryHours,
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
      deliveries: r.mirror ? [...r.deliveries, r.mirror] : r.deliveries,
      ...(dryRun ? { preview: r.preview } : {}),
    })),
  });
}

export const GET = handle;
export const POST = handle;
