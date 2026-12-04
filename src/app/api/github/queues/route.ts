import { parseRepos } from "@/lib/github/fetchers";
import { githubState } from "@/lib/server/githubState";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";

export async function POST(req: Request) {
  const { token } = await resolveGitHubToken(req);
  if (!token) return unauthorized();
  const body = await req.json().catch(() => ({}));
  try {
    return Response.json(await githubState.getQueues(token, parseRepos(body.repos), { force: body.force === true }));
  } catch (err) {
    return errorResponse(err);
  }
}
