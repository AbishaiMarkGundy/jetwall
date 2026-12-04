import { NextResponse, type NextRequest } from "next/server";
import { allowAnonymous, authConfigured, hasGitHubSession } from "@/lib/server/session";

/**
 * Hosted (multi-user) mode: when GitHub OAuth is configured, every page visit
 * without a personal GitHub session goes straight to GitHub sign-in. Each user
 * then works with their own token, held in their own encrypted cookie; nothing
 * is shared between users on the server. API routes enforce the same rule and
 * answer 401 instead of redirecting.
 */
export async function proxy(req: NextRequest) {
  if (!authConfigured || allowAnonymous()) return NextResponse.next();
  if (await hasGitHubSession(req)) return NextResponse.next();
  const url = new URL("/signin", req.url);
  url.searchParams.set("callbackUrl", req.nextUrl.pathname + req.nextUrl.search);
  return NextResponse.redirect(url);
}

export const config = {
  // Pages only: skip API routes, the sign-in hop, Next internals and static files.
  matcher: ["/((?!api|signin|signed-out|_next|favicon\\.ico|.*\\.[\\w]+$).*)"],
};
