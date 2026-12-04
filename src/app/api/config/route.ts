import { connection } from "next/server";
import { authConfigured } from "@/auth";
import { redactConfig } from "@/lib/config";
import { resolveGitHubToken } from "@/lib/server/token";
import { serverWorkspace } from "@/lib/server/workspace";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

// Team defaults: a browser with no saved workspace starts from the server's
// JETWALL_CONFIG, so everyone on a hosted instance shares repos, teams and
// sections without a database. Secrets are always redacted.
export async function GET(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  await connection();
  if (authConfigured) {
    const { source } = await resolveGitHubToken(req);
    if (source !== "session") return Response.json({ config: null, reason: "signin" });
  }
  const ws = serverWorkspace();
  return Response.json({ config: ws ? redactConfig(ws) : null });
}
