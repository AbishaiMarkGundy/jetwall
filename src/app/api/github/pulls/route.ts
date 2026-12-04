import { createGitHubClient, fetchScopedPullRequests, parseRepos } from "@/lib/github/fetchers";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";

export async function POST(req: Request) {
  const { token } = await resolveGitHubToken(req);
  if (!token) return unauthorized();
  const body = await req.json().catch(() => ({}));
  try {
    return Response.json(await fetchScopedPullRequests(createGitHubClient(token), parseRepos(body.repos)));
  } catch (err) {
    return errorResponse(err);
  }
}
