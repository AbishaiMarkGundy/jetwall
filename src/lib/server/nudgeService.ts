import "server-only";
import type { SlackMember, SlackSettings } from "@/lib/config";
import type { Nudge } from "@/lib/nudges";
import { deliverNudge, describeRoute, NO_DESTINATION, resolveSlackTarget, routeDeliveryOpts, routeNudge, routeWorkspace, type NudgeResult } from "@/lib/slack/send";
import { serverBotWorkspace } from "@/lib/slack/workspace";
import { registryPrimaryTeams, registryTeams } from "./registry";
import { deliveryMembers } from "./slackMembers";
import { directoryLookupFor } from "./slackDirectory";
import { expandNudge, type TeamExpansion } from "./teamExpansion";

export type NudgeOutcome = (NudgeResult & { route: ReturnType<typeof describeRoute>; teamExpansion: TeamExpansion[] }) | {
  dryRun: boolean;
  nudge: Nudge;
  skipped: true;
  reason: string;
  route: ReturnType<typeof describeRoute>;
  deliveries: [];
  teamExpansion: TeamExpansion[];
};

/**
 * A manual nudge, end to end (the nudge API and the MCP `send_nudge` tool): route it to
 * a team, expand requested GitHub teams into people with `githubToken`, and deliver.
 * `requireServerAuth(serverHeld)` may refuse before anything is sent (returns an error
 * message): sending with server-held Slack credentials needs a verified GitHub identity.
 * Never returns tokens or webhook URLs.
 */
export async function sendManualNudge(opts: {
  nudge: Nudge;
  githubToken: string | null;
  slack: SlackSettings;
  slackMembers?: Record<string, SlackMember> | null;
  dryRun: boolean;
  appUrl: string;
  requireServerAuth?: (serverHeld: boolean) => Promise<string | null>;
}): Promise<{ status: number; body: NudgeOutcome | { error: string } }> {
  const { dryRun, appUrl } = opts;
  // Like digests and queue-blocker mirrors: the PR's team (from the shared registry,
  // which holds its Slack secrets server-side) first, else the server's or the user's own settings.
  const [teams, primaryTeams, serverWs] = await Promise.all([registryTeams(), registryPrimaryTeams(), serverBotWorkspace()]);
  const route = routeNudge(opts.nudge, teams, resolveSlackTarget(opts.slack), primaryTeams, serverWs);
  // People, never team handles: requested teams become their members (preferring the routed team's).
  const { nudge, teamExpansion } = await expandNudge(opts.nudge, { token: opts.githubToken, routedTeamMembers: route.team?.members });
  if (route.kind === "skipped") {
    return { status: 200, body: { dryRun, nudge, skipped: true, route: describeRoute(route), deliveries: [], reason: `${route.team.name} has this kind of nudge turned off`, teamExpansion } };
  }
  const serverHeld = opts.slack.mode === "server" || route.kind === "team-webhook" || route.kind === "team-bot";
  const refused = !dryRun && opts.requireServerAuth ? await opts.requireServerAuth(serverHeld) : null;
  if (refused) return { status: 401, body: { error: refused } };

  // Shared identities (for the workspace the post goes to) first, then the server's config, then the caller's own map.
  const workspaceId = routeWorkspace(route, serverWs);
  const members = await deliveryMembers(opts.slackMembers ?? null, workspaceId);
  const directory = await directoryLookupFor(route.target.botToken, workspaceId);
  const result = await deliverNudge(nudge, members, route.target, { dryRun, appUrl, workspaceId, directory, ...routeDeliveryOpts(route) });
  if (result.skipped) {
    // Slack is optional: no destination is a result, not an error.
    const reason = result.skipped === NO_DESTINATION && route.team ? `${route.team.name} has no Slack destination` : result.skipped;
    return { status: 200, body: { ...result, skipped: true, reason, route: describeRoute(route), deliveries: [], teamExpansion } };
  }
  const ok = result.dryRun || result.deliveries.every((d) => d.ok);
  // `route.target` holds tokens / webhook URLs: only its description goes back.
  return { status: ok ? 200 : 207, body: { ...result, route: describeRoute(route), teamExpansion } };
}
