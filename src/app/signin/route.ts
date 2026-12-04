import { signIn } from "@/auth";
import { authConfigured, oauthConfigured } from "@/lib/server/session";

/** Only same-origin relative paths, so this can't be used as an open redirect. */
function safePath(p: string | null) {
  return p && p.startsWith("/") && !p.startsWith("//") && !p.startsWith("/\\") ? p : "/inbox";
}

const redirect = (location: string) => new Response(null, { status: 307, headers: { location } });

/**
 * One-hop sign-in. With an OAuth app: straight to GitHub's "Authorize jetwall"
 * screen (no provider picker); returning visitors come straight back. With only
 * "Connect with gh": the /connect page.
 */
export async function GET(req: Request) {
  const to = safePath(new URL(req.url).searchParams.get("callbackUrl"));
  if (!authConfigured) return redirect(to);
  if (!oauthConfigured) return redirect(`/connect?callbackUrl=${encodeURIComponent(to)}`);
  return signIn("github", { redirectTo: to });
}
