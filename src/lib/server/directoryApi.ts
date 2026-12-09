import "server-only";
import { teamBotToken } from "@/lib/slack/send";
import { serverBotWorkspace } from "@/lib/slack/workspace";
import { resolveActor } from "./actor";
import { isApprover, registryBackend } from "./registry";
import { crossSiteResponse, isCrossSite } from "./sameOrigin";
import type { DirectoryPayload } from "@/lib/slackDirectoryApi";
import { directoryClock, directoryStatus, ensureIndex } from "./slackDirectory";
import { unauthorized } from "./token";

// GET/POST /api/slack/directory: the Slack directory index's status, and an approver's
// "Refresh Slack directory" (once per 10 minutes per workspace). Never returns tokens.

export const REFRESH_COOLDOWN_MS = 10 * 60_000;
const lastRefresh = new Map<string, number>();

/** Tests: forget refresh times. */
export function resetDirectoryRefreshes() {
  lastRefresh.clear();
}

/** The bot to read the directory with: a team's own Slack app (?teamId=), else the server's. */
async function botFor(url: URL): Promise<{ token: string; workspace: { id: string; name: string } } | null> {
  const teamId = url.searchParams.get("teamId");
  let token: string | null = process.env.SLACK_BOT_TOKEN || null;
  if (teamId) {
    const found = await registryBackend()?.teamSlackBot(teamId);
    token = found ? teamBotToken({ ...found.team, slackBotToken: found.token ?? "" }) : null;
  }
  if (!token) return null;
  const ws = await serverBotWorkspace(token);
  return ws ? { token, workspace: { id: ws.id, name: ws.name } } : null;
}

export async function directoryGet(req: Request): Promise<Response> {
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const bot = await botFor(new URL(req.url));
  if (!bot) return Response.json({ state: "idle", scanned: 0, matched: 0, workspace: null, canRefresh: false } satisfies DirectoryPayload);
  return Response.json({ ...directoryStatus(bot.workspace.id), workspace: bot.workspace, canRefresh: isApprover(actor.login) } satisfies DirectoryPayload);
}

export async function directoryPost(req: Request): Promise<Response> {
  if (isCrossSite(req)) return crossSiteResponse();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  if (!isApprover(actor.login)) return Response.json({ error: "Only approvers can refresh the Slack directory" }, { status: 403 });
  const bot = await botFor(new URL(req.url));
  if (!bot) return Response.json({ error: "No Slack bot is connected for this workspace" }, { status: 409 });
  const ws = bot.workspace.id;
  const now = directoryClock.now();
  const last = lastRefresh.get(ws) ?? 0;
  if (now - last < REFRESH_COOLDOWN_MS) {
    const wait = Math.ceil((REFRESH_COOLDOWN_MS - (now - last)) / 1000);
    return Response.json({ error: `Refreshed recently. Try again in ${Math.ceil(wait / 60)} min.`, retryAfter: wait }, { status: 429, headers: { "retry-after": String(wait) } });
  }
  lastRefresh.set(ws, now);
  void ensureIndex(bot.token, ws, { force: true });
  return Response.json({ ...directoryStatus(ws), workspace: bot.workspace, canRefresh: true } satisfies DirectoryPayload, { status: 202 });
}
