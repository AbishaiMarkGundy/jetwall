import { connection } from "next/server";
import { createGitHubClient, fetchMyRepos } from "@/lib/github/fetchers";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

/** Repos the *signed-in user* is involved in. Only meaningful for a personal
 * session token, so the shared server token is never used here. */
export async function GET(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  await connection();
  const { token, source } = await resolveGitHubToken(req);
  if (!token || source !== "session") return unauthorized();
  try {
    return Response.json({ repos: await fetchMyRepos(createGitHubClient(token)) });
  } catch (err) {
    return errorResponse(err);
  }
}
