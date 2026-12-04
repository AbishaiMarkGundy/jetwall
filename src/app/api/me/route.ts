import { connection } from "next/server";
import { authConfigured, oauthConfigured } from "@/auth";
import { resolveGitHubToken } from "@/lib/server/token";

export async function GET(req: Request) {
  await connection(); // per-request: session + env, never prerendered
  const { source, login } = await resolveGitHubToken(req);
  return Response.json({
    authConfigured,
    oauthConfigured,
    signedIn: source === "session",
    login,
    tokenSource: source,
    serverConfig: Boolean(process.env.JETWALL_CONFIG || process.env.JETWALL_REPOS),
    slackServer: {
      bot: Boolean(process.env.SLACK_BOT_TOKEN),
      webhook: Boolean(process.env.SLACK_WEBHOOK_URL),
    },
  });
}
