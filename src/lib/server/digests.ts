import "server-only";
import type { SlackSettings, Team, WorkspaceConfig } from "@/lib/config";
import { buildDigestMessage, buildTeamDigest } from "@/lib/digest";
import { createGitHubClient, fetchMergedHistory, fetchScopedPullRequests, parseRepos } from "@/lib/github/fetchers";
import type { SlackMessage } from "@/lib/slack/blocks";
import { mentionResolver, NO_DESTINATION, plainMentionResolver, postChannelMessage, resolveSlackTarget, teamDestination, type ChannelTarget, type Delivery } from "@/lib/slack/send";
import { serverBotWorkspace } from "@/lib/slack/workspace";
import { DEFAULT_WORKSPACE } from "@/lib/slackIdentity";
import { deliveryMembers } from "./slackMembers";

export interface DigestRun {
  team: string;
  teamId: string;
  channel: string | null;
  summary: string;
  delivery: Delivery | null;
  /** Set when nothing was sent on purpose (e.g. "no Slack destination"). */
  reason?: string;
  preview?: SlackMessage;
}

/**
 * Fetch live data once and build (and optionally send) one digest per team.
 * `slack` = the caller's Slack settings (manual sends); omitted = server env (cron).
 */
export async function runDigests(opts: {
  config: WorkspaceConfig;
  token: string;
  teams: Team[];
  dryRun: boolean;
  appUrl: string;
  slack?: SlackSettings;
}): Promise<{ runs: DigestRun[]; githubErrors: string[] }> {
  const { config, token, teams, dryRun, appUrl } = opts;
  const repos = parseRepos(config.repos);
  if (!repos.length) throw new Error("No repositories configured");
  const client = createGitHubClient(token);
  const longest = Math.min(30, Math.max(...teams.map((t) => t.sprint.lengthDays), 7));
  const [pulls, history] = await Promise.all([fetchScopedPullRequests(client, repos), fetchMergedHistory(client, repos, longest)]);
  const target = resolveSlackTarget(opts.slack ?? null);
  const fallbackWebhook = opts.slack ? null : target.webhookUrl;
  const serverWs = await serverBotWorkspace();

  const runs = await Promise.all(
    teams.map(async (team): Promise<DigestRun> => {
      // Same tiers as nudges: the team's own Slack app, the server bot + its channel,
      // its webhook; else the default channel / webhook.
      const dest = teamDestination(team, target, serverWs);
      const channelTarget: ChannelTarget | null = dest
        ? { botToken: dest.target.botToken, channel: dest.target.fallbackChannel, webhookUrl: dest.target.webhookUrl }
        : (target.botToken && target.fallbackChannel) || fallbackWebhook
          ? { botToken: target.botToken, channel: target.fallbackChannel, webhookUrl: fallbackWebhook }
          : null;
      const workspaceId =
        dest?.kind === "team-bot" ? (team.slackWorkspace?.id ?? DEFAULT_WORKSPACE) : (team.slackWorkspace?.id ?? serverWs?.id ?? DEFAULT_WORKSPACE);
      // Shared identities (for that workspace), then the server's config, then the caller's (browser) map.
      const members = await deliveryMembers(config.slackMembers, workspaceId);
      const plain = plainMentionResolver(members);
      const digest = buildTeamDigest(team, pulls.pulls, history.merged, config.sla);
      const logins = [
        ...digest.needsReview.flatMap((n) => n.requested),
        ...digest.blockers.map((b) => b.card.author),
        ...digest.readyToMerge.map((p) => p.author.login),
      ].filter((l) => !l.startsWith("@"));
      const mention = await mentionResolver(logins, members, channelTarget?.botToken ?? null, workspaceId);
      // Digests are for the whole team: no `user` variable, "@handle"s in the text.
      const msg = buildDigestMessage(digest, mention, appUrl, plain);
      const channel = dest?.kind === "team-webhook" ? "team webhook" : channelTarget?.channel && channelTarget.botToken ? channelTarget.channel : channelTarget?.webhookUrl ? "default webhook" : null;
      if (!channelTarget) {
        return { team: team.name, teamId: team.id, channel: null, summary: msg.text, delivery: null, reason: NO_DESTINATION, ...(dryRun ? { preview: msg } : {}) };
      }
      return {
        team: team.name,
        teamId: team.id,
        channel,
        summary: msg.text,
        delivery: dryRun ? null : await postChannelMessage(msg, channelTarget),
        ...(dryRun ? { preview: msg } : {}),
      };
    }),
  );
  return { runs, githubErrors: [...pulls.errors, ...history.errors] };
}
