import { signIn } from "@/auth";
import { authConfigured } from "@/lib/server/session";

/** Only same-origin relative paths, so this can't be used as an open redirect. */
function safePath(p: string | null) {
  return p && p.startsWith("/") && !p.startsWith("//") && !p.startsWith("/\\") ? p : "/inbox";
}

/**
 * One-hop sign-in: straight to GitHub's "Authorize jetwall" screen (no provider
 * picker). After a user has approved the app once, GitHub returns immediately,
 * so returning visitors are signed in without a click.
 */
export async function GET(req: Request) {
  const to = safePath(new URL(req.url).searchParams.get("callbackUrl"));
  if (!authConfigured) return Response.redirect(new URL(to, req.url));
  return signIn("github", { redirectTo: to });
}
