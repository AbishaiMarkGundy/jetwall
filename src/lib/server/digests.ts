import "server-only";
import type { SlackSettings, Team, WorkspaceConfig } from "@/lib/config";
import { buildDigestMessage, buildTeamDigest } from "@/lib/digest";
import { createGitHubClient, fetchMergedHistory, fetchScopedPullRequests, parseRepos } from "@/lib/github/fetchers";
import type { SlackMessage } from "@/lib/slack/blocks";
import { mentionResolver, NO_DESTINATION, plainMentionResolver, postChannelMessage, resolveSlackTarget, teamDestination, type ChannelTarget, type Delivery } from "@/lib/slack/send";
import { serverBotWorkspace } from "@/lib/slack/workspace";
import { DEFAULT_WORKSPACE } from "@/lib/slackIdentity";
import { deliveryMembers } from "./slackMembers";
import { mergeTeamMembers, type Nudge } from "@/lib/nudges";
import type { TeamDigest } from "@/lib/digest";
import { directoryLookupFor } from "./slackDirectory";
import { lookupTeams } from "./teamExpansion";

/**
 * Requested GitHub teams become their people (same rules as nudges: author and bots out,
 * the digest team's own members preferred, capped). A team that can't be looked up stays
 * in `teams` and renders as "a GitHub team".
 */
export async function expandDigestTeams(digest: TeamDigest, token: string, teamMembers: readonly string[]): Promise<TeamDigest> {
  const all = [...new Set(digest.needsReview.flatMap((n) => n.teams.map((t) => t.toLowerCase())))];
  if (!all.length) return digest;
  const { members } = await lookupTeams(all, token);
  return {
    ...digest,
    needsReview: digest.needsReview.map((n) => {
      if (!n.teams.length) return n;
      const found = n.teams.filter((t) => members.has(t.toLowerCase()));
      const people = found.flatMap((t) => members.get(t.toLowerCase()) ?? []);
      const asNudge = { recipients: n.requested, teams: found, author: n.pr.author.login } satisfies Pick<Nudge, "recipients" | "teams" | "author">;
      const merged = mergeTeamMembers(asNudge, people, teamMembers);
      const more = Number(/^\+(\d+) more/.exec(merged.teamNote ?? "")?.[1] ?? 0);
      return { ...n, requested: merged.recipients, teams: n.teams.filter((t) => !members.has(t.toLowerCase())), ...(more ? { more } : {}) };
    }),
  };
}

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
      const digest = await expandDigestTeams(buildTeamDigest(team, pulls.pulls, history.merged, config.sla), token, team.members);
      const logins = [
        ...digest.needsReview.flatMap((n) => n.requested),
        ...digest.blockers.map((b) => b.card.author),
        ...digest.readyToMerge.map((p) => p.author.login),
      ];
      const botToken = channelTarget?.botToken ?? null;
      const mention = await mentionResolver(logins, members, botToken, workspaceId, await directoryLookupFor(botToken, workspaceId));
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
