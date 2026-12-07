import { WebClient } from "@slack/web-api";
import { BOT_TOKEN_RE } from "@/lib/config";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";
import { resolveActor } from "@/lib/server/actor";
import { registryBackend } from "@/lib/server/registry";
import { checkBotPermission, TeamForbiddenError } from "@/lib/server/registry/store";
import { crossSiteResponse, isCrossSite } from "@/lib/server/sameOrigin";
import { errorResponse, unauthorized } from "@/lib/server/token";
import { authTest, serverBotWorkspace, slackFailure, TEST_MESSAGE } from "@/lib/slack/workspace";
import { channelError } from "@/lib/teamRegistry";

/**
 * Check a team's Slack app, or post a test message with it.
 *   { teamId, token?, channel?, action: "verify" | "test" }
 * `token`: one just typed (not yet saved); otherwise the team's stored token. With no
 * team token, "test" uses the server's shared app (SLACK_BOT_TOKEN), only when the team
 * isn't in another workspace.
 * → { ok, workspace?: { id, name }, botUserId?, shared?, error?, hint? }. Never the token:
 * Slack's errors come back as codes, with what to do about them.
 * Team members and approvers only.
 */
export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  if (isCrossSite(req)) return crossSiteResponse();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json({ error: "No shared team store is configured (JETWALL_TEAM_STORE=none): a team's Slack app needs one." }, { status: 409 });
  const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const teamId = typeof body.teamId === "string" ? body.teamId.slice(0, 60) : "";
  const action = body.action === "test" ? "test" : "verify";
  const typed = typeof body.token === "string" ? body.token.trim() : "";
  if (typed && !BOT_TOKEN_RE.test(typed)) return Response.json({ ok: false, error: "invalid_token_format", hint: "Paste the Bot User OAuth Token: it starts with xoxb-" }, { status: 400 });

  try {
    const found = await backend.teamSlackBot(teamId);
    if (!found) return Response.json({ error: "Unknown team" }, { status: 404 });
    checkBotPermission(actor, found.team);
    const channel = typeof body.channel === "string" && body.channel.trim() ? body.channel.trim() : found.team.slackChannel;

    let token = typed || found.token;
    let shared = false;
    if (!token) {
      // No team app: the shared one, for a test post, when it's in the team's workspace.
      const serverToken = process.env.SLACK_BOT_TOKEN || null;
      const ws = await serverBotWorkspace(serverToken);
      if (action !== "test" || !serverToken || (found.team.slackWorkspace && found.team.slackWorkspace.id !== ws?.id)) {
        return Response.json({ ok: false, error: "no_token", hint: "Paste the team's Slack app token (xoxb-…) first" }, { status: 400 });
      }
      token = serverToken;
      shared = true;
    }

    const who = await authTest(token);
    if (!who.ok) return Response.json({ ok: false, error: who.error, hint: who.hint });
    const workspace = { id: who.id, name: who.name, botUserId: who.botUserId };
    // A stored token we just checked: remember its workspace (no rev bump).
    if (!typed && !shared) await backend.setSlackWorkspace(actor, teamId, workspace);

    if (action === "test") {
      const bad = channel ? channelError(channel) : "Set the team's Slack channel first";
      if (bad) return Response.json({ ok: false, error: "no_channel", hint: bad, workspace: { id: who.id, name: who.name }, botUserId: who.botUserId }, { status: 400 });
      try {
        await new WebClient(token).chat.postMessage({ channel: channel!, text: TEST_MESSAGE });
      } catch (err) {
        const f = slackFailure(err, who.botName);
        return Response.json({ ok: false, error: f.error, hint: f.hint, workspace: { id: who.id, name: who.name }, botUserId: who.botUserId, shared });
      }
    }
    return Response.json({ ok: true, workspace: { id: who.id, name: who.name }, botUserId: who.botUserId, shared });
  } catch (err) {
    if (err instanceof TeamForbiddenError) return Response.json({ error: err.message }, { status: 403 });
    return errorResponse(err, 422);
  }
}
