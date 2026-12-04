import "server-only";
import type { SlackMember } from "@/lib/config";
import { resolveMembers, type ResolvedMember } from "@/lib/slackIdentity";
import { registryIdentities } from "./registry";
import { serverWorkspace } from "./workspace";

/**
 * Everyone's Slack identity for delivery, in priority order: the shared identities
 * (Settings → Teams), the server's JETWALL_CONFIG slackMembers, then `browser`
 * (a user's own legacy map, sent with manual nudges).
 */
export async function deliveryMembers(browser?: Record<string, SlackMember> | null): Promise<Record<string, ResolvedMember>> {
  return resolveMembers(await registryIdentities(), serverWorkspace()?.slackMembers ?? null, browser ?? null);
}
