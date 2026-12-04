import { NextResponse, type NextRequest } from "next/server";
import { allowAnonymous, authConfigured, hasGitHubSession } from "@/lib/server/session";
import { DEMO_ONLY, demoOnlyMe, demoOnlyResponse } from "@/lib/demoOnly";

/** Paths the sign-in redirect below never applies to (API routes answer 401 themselves). */
const OPEN = /^\/(?:api|signin|signed-out|connect)/;

/** Demo-only deployments: no API except health and a fixed /api/me; no sign-in pages. */
function demoOnlyGate(req: NextRequest) {
  const path = req.nextUrl.pathname;
  if (path === "/api/healthz") return NextResponse.next();
  if (path === "/api/me") return NextResponse.json(demoOnlyMe(), { headers: { "cache-control": "no-store" } });
  if (path.startsWith("/api/")) return demoOnlyResponse();
  if (/^\/(?:signin|signed-out|connect)(?:\/|$)/.test(path)) {
    const url = req.nextUrl.clone();
    url.pathname = "/";
    url.search = "";
    url.hash = "";
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

/**
 * Hosted (multi-user) mode: when per-user sign-in is configured (GitHub OAuth
 * or "Connect with gh"), every page visit without a personal GitHub session
 * goes to sign-in. Each user
 * then works with their own token, held in their own encrypted cookie; nothing
 * is shared between users on the server. API routes enforce the same rule and
 * answer 401 instead of redirecting.
 */
export async function proxy(req: NextRequest) {
  if (DEMO_ONLY) return demoOnlyGate(req);
  if (OPEN.test(req.nextUrl.pathname)) return NextResponse.next();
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
  // Skip Next internals and static files. API routes and the sign-in pages are matched
  // only so a demo-only deployment can refuse them; otherwise OPEN lets them through.
  matcher: ["/((?!_next|favicon\\.ico|.*\\.[\\w]+$).*)", "/api/:path*"],
};
