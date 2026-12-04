import { verifyGitHubToken } from "@/lib/server/githubToken";
import { tokenLoginEnabled } from "@/lib/server/session";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

/**
 * "Connect with gh", step 1: checks a token with GitHub and says whose it is,
 * so /connect can ask "Continue as @login?" before signing in. Stores nothing,
 * so a link carrying someone else's token can't silently sign you in as them.
 */
export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  if (!tokenLoginEnabled) return new Response(null, { status: 404 });

  // Same-origin only: the browser always sends Origin on a cross-site POST.
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  let originHost: string | null = null;
  try {
    originHost = new URL(req.headers.get("origin") ?? "").host;
  } catch {
    originHost = null; // missing, or the literal "null"
  }
  if (!host || originHost !== host) return Response.json({ ok: false, reason: "forbidden" }, { status: 403 });

  const body = (await req.json().catch(() => null)) as { token?: unknown } | null;
  const check = await verifyGitHubToken(body?.token);
  if (check.ok) {
    return Response.json({ ok: true, login: check.login, avatarUrl: check.avatarUrl }, { headers: { "cache-control": "no-store" } });
  }
  return Response.json(check, { status: check.reason === "unavailable" ? 502 : 400, headers: { "cache-control": "no-store" } });
}
