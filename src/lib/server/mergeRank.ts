import "server-only";
import { createGitHubClient, fetchPullStates, type PullStatus } from "@/lib/github/fetchers";
import { bumpMessage, type PriorityItem } from "@/lib/mergeRank";
import type { SlackMessage } from "@/lib/slack/blocks";
import { channelTargetFor, memberIdFor, postChannelMessage, resolveSlackTarget, routeNudge, routeWorkspace } from "@/lib/slack/send";
import { serverBotWorkspace } from "@/lib/slack/workspace";
import { deliveryMembers } from "./slackMembers";
import { registryPrimaryTeams, registryTeams } from "./registry";


/** PR states from GitHub, with the caller's token (only on writes: reads never call GitHub). */
export function lookupPulls(token: string, ids: readonly string[]): Promise<PullStatus[]> {
  return fetchPullStates(createGitHubClient(token), ids);
}

/**
 * Tells the PR author's team that it was prioritized, when that team switched
 * "prioritized" on (off by default). Same routing as nudges: the team's webhook,
 * else its channel through the bot. Plain text: Slack workflows don't render markdown.
 */
export async function notifyBump(item: PriorityItem, rank: number): Promise<void> {
  const [teams, primaryTeams, serverWs] = await Promise.all([registryTeams(), registryPrimaryTeams(), serverBotWorkspace()]);
  const route = routeNudge({ author: item.author, repo: item.repo, kind: "PRIORITIZED" }, teams, resolveSlackTarget(null), primaryTeams, serverWs);
  if (route.kind === "skipped" || !route.team) return;
  const target = channelTargetFor(route);
  if (!target) return; // the team has no Slack destination: nothing to post
  const text = bumpMessage(item.by, item, rank, item.reason);
  // Tag the PR's author through the workflow's `user` variable when the team uses it.
  const user = route.team.workflowMentions === "text-only" ? null : memberIdFor(await deliveryMembers(null, routeWorkspace(route, serverWs)), item.author);
  const res = await postChannelMessage({ text, plainText: text } as SlackMessage, target, { user, mode: route.team.workflowMentions });
  if (!res.ok) console.error(`[jetwall] prioritized message for ${item.repo}#${item.number} not sent: ${res.error}`);
}
