import { NextResponse, type NextRequest } from "next/server";
import { allowAnonymous, authConfigured, hasGitHubSession } from "@/lib/server/session";

/**
 * Hosted (multi-user) mode: when per-user sign-in is configured (GitHub OAuth
 * or "Connect with gh"), every page visit without a personal GitHub session
 * goes to sign-in. Each user
 * then works with their own token, held in their own encrypted cookie; nothing
 * is shared between users on the server. API routes enforce the same rule and
 * answer 401 instead of redirecting.
 */
export async function proxy(req: NextRequest) {
  if (!authConfigured || allowAnonymous()) return NextResponse.next();
  if (await hasGitHubSession(req)) return NextResponse.next();
  // nextUrl keeps the basePath; `new URL("/signin", req.url)` would drop it.
  const url = req.nextUrl.clone();
  url.pathname = "/signin";
  url.search = "";
  url.searchParams.set("callbackUrl", req.nextUrl.pathname + req.nextUrl.search);
  return NextResponse.redirect(url);
}

export const config = {
  // Pages only: skip API routes, the sign-in pages, Next internals and static files.
  matcher: ["/((?!api|signin|signed-out|connect|_next|favicon\\.ico|.*\\.[\\w]+$).*)"],
};
