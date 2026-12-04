// Scheduled daily team digests (see deploy/k8s CronJob and
// .github/workflows/jetwall-nudges.yml). Posts one digest per team whose
// notify.digest is on, to its Slack channel / webhook.
import { runDigests } from "@/lib/server/digests";
import { cronAuthorized, resolveGitHubToken, serverGitHubToken } from "@/lib/server/token";
import { cronWorkspace } from "@/lib/server/workspace";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

async function handle(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  const url = new URL(req.url);
  const dryRun = ["1", "true"].includes(url.searchParams.get("dryRun") ?? "");
  const session = await resolveGitHubToken(req);
  const devPreview = dryRun && !process.env.CRON_SECRET && process.env.NODE_ENV !== "production";
  if (!cronAuthorized(req) && !(dryRun && session.source === "session") && !devPreview) {
    return Response.json({ error: "Unauthorized. Send Authorization: Bearer $CRON_SECRET." }, { status: 401 });
  }
  const token = serverGitHubToken() ?? session.token;
  if (!token) return Response.json({ error: "No GitHub token: set GITHUB_TOKEN" }, { status: 500 });

  const body = req.method === "POST" ? await req.json().catch(() => null) : null;
  const config = await cronWorkspace(body);
  if (!config) return Response.json({ error: "No workspace configured (body.config, JETWALL_CONFIG or JETWALL_REPOS)" }, { status: 400 });
  const teams = config.teams.filter((t) => t.notify.digest);
  if (!teams.length) return Response.json({ dryRun, runs: [], note: "No teams with digests enabled" });

  try {
    const result = await runDigests({ config, token, teams, dryRun, appUrl: process.env.JETWALL_APP_URL || url.origin });
    return Response.json({ dryRun, ranAt: new Date().toISOString(), ...result });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}

export const GET = handle;
export const POST = handle;
