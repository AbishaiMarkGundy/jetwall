import "server-only";
import { parseBuckets } from "@/lib/actions";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";
import { scrub } from "@/lib/mcp/http";
import { identifyCaller, rateLimited } from "./bearer";
import { ActionsError, loadActions } from "./myActions";
import { crossSiteResponse, isCrossSite } from "./sameOrigin";

// The public, versioned HTTP API (/api/v1/*). Same identity and limits as /api/mcp:
// Authorization: Bearer <GitHub token>, or the browser session. Responses never carry
// Slack tokens, webhook URLs or GitHub tokens. JETWALL_API=false turns it off.

const disabled = () => process.env.JETWALL_API?.trim().toLowerCase() === "false";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(scrub(JSON.stringify(body)), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

/** GET /api/v1/me/actions?team=&bucket=review,update */
export async function meActions(req: Request): Promise<Response> {
  if (DEMO_ONLY) return demoOnlyResponse();
  if (disabled()) return json({ error: "The API is turned off on this instance (JETWALL_API=false)." }, 404);
  if (isCrossSite(req)) return crossSiteResponse();
  const who = await identifyCaller(req);
  if (!who.ok) return json({ error: who.message }, 401, { "www-authenticate": 'Bearer realm="jetwall"' });
  const limited = rateLimited(who.caller.login);
  if (limited) return json({ error: limited }, 429, { "retry-after": "60" });
  const url = new URL(req.url);
  try {
    return json(await loadActions(who.caller, { team: url.searchParams.get("team"), buckets: parseBuckets(url.searchParams.get("bucket")) }));
  } catch (err) {
    if (err instanceof ActionsError) return json({ error: err.message }, err.status);
    return json({ error: err instanceof Error ? err.message : String(err) }, 502);
  }
}
