// Manual "Send digest now" from the Teams settings. Recomputes the digest
// server-side from live GitHub data with the caller's workspace config.
import { parseConfig } from "@/lib/config";
import { runDigests } from "@/lib/server/digests";
import { registryTeams } from "@/lib/server/registry";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";
import { teamBotToken } from "@/lib/slack/send";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  const { token, source } = await resolveGitHubToken(req);
  if (!token) return unauthorized();
  const body = await req.json().catch(() => null);
  const config = parseConfig({ ...(body?.config ?? {}), demoMode: false });
  // Shared teams (with their server-held webhooks) win over the browser copy.
  const team = ((await registryTeams()) ?? config.teams).find((t) => t.id === body?.teamId) ?? config.teams.find((t) => t.id === body?.teamId);
  if (!team) return Response.json({ error: "Unknown team" }, { status: 400 });
  const dryRun = !!body?.dryRun;
  // The team's own Slack app token is server-held too.
  const serverHeld = (config.slack.mode === "server" && !team.slackWebhookUrl) || !!teamBotToken(team);
  if (!dryRun && serverHeld && process.env.NODE_ENV === "production" && source !== "session") {
    return Response.json({ error: "Sign in with GitHub to post with the server's Slack credentials" }, { status: 401 });
  }
  try {
    const { runs, githubErrors } = await runDigests({
      config,
      token,
      teams: [team],
      dryRun,
      appUrl: process.env.JETWALL_APP_URL || new URL(req.url).origin,
      slack: config.slack,
    });
    const run = runs[0];
    // No Slack destination is a result, not an error: Slack is optional.
    return Response.json({ ...run, githubErrors }, { status: dryRun || run.reason || run.delivery?.ok ? 200 : 207 });
  } catch (err) {
    return errorResponse(err, 502);
  }
}
