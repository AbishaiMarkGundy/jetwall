import "server-only";
import type { SlackSettings, Team, WorkspaceConfig } from "@/lib/config";
import { buildDigestMessage, buildTeamDigest } from "@/lib/digest";
import { createGitHubClient, fetchMergedHistory, fetchScopedPullRequests, parseRepos } from "@/lib/github/fetchers";
import type { SlackMessage } from "@/lib/slack/blocks";
import { mentionResolver, plainMentionResolver, postChannelMessage, resolveSlackTarget, type Delivery } from "@/lib/slack/send";
import { deliveryMembers } from "./slackMembers";

export interface DigestRun {
  team: string;
  teamId: string;
  channel: string | null;
  summary: string;
  delivery: Delivery | null;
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
  // Shared identities, then the server's config, then the caller's (browser) map.
  const members = await deliveryMembers(config.slackMembers);
  const plain = plainMentionResolver(members);

  const runs = await Promise.all(
    teams.map(async (team): Promise<DigestRun> => {
      const digest = buildTeamDigest(team, pulls.pulls, history.merged, config.sla);
      const logins = [
        ...digest.needsReview.flatMap((n) => n.requested),
        ...digest.blockers.map((b) => b.card.author),
        ...digest.readyToMerge.map((p) => p.author.login),
      ].filter((l) => !l.startsWith("@"));
      const mention = await mentionResolver(logins, members, target.botToken);
      // Digests are for the whole team: no `user` variable, "@handle"s in the text.
      const msg = buildDigestMessage(digest, mention, appUrl, plain);
      const channelTarget = {
        botToken: target.botToken,
        channel: team.slackChannel || target.fallbackChannel,
        webhookUrl: team.slackWebhookUrl || fallbackWebhook,
      };
      return {
        team: team.name,
        teamId: team.id,
        channel: team.slackWebhookUrl ? "team webhook" : channelTarget.channel ?? (fallbackWebhook ? "default webhook" : null),
        summary: msg.text,
        delivery: dryRun ? null : await postChannelMessage(msg, channelTarget),
        ...(dryRun ? { preview: msg } : {}),
      };
    }),
  );
  return { runs, githubErrors: [...pulls.errors, ...history.errors] };
}
