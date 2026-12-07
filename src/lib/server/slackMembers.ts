import "server-only";
import type { SlackMember } from "@/lib/config";
import { DEFAULT_WORKSPACE, resolveMembers, type ResolvedMember } from "@/lib/slackIdentity";
import { serverBotWorkspace } from "@/lib/slack/workspace";
import { registryIdentities } from "./registry";
import { serverWorkspace } from "./workspace";

/**
 * Everyone's Slack identity for delivery into one Slack workspace, in priority order:
 * the shared identity saved for that workspace (Settings → Teams), the server's
 * JETWALL_CONFIG slackMembers, then `browser` (a user's own legacy map, sent with
 * manual nudges). Default: the server bot's workspace.
 */
export async function deliveryMembers(browser?: Record<string, SlackMember> | null, workspaceId?: string): Promise<Record<string, ResolvedMember>> {
  const [shared, ws] = await Promise.all([registryIdentities(), serverBotWorkspace()]);
  return resolveMembers(shared, serverWorkspace()?.slackMembers ?? null, browser ?? null, workspaceId ?? ws?.id ?? DEFAULT_WORKSPACE, ws?.id);
}
