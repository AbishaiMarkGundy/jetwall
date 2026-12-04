import { parseRepos } from "@/lib/github/fetchers";
import { githubState } from "@/lib/server/githubState";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  const { token } = await resolveGitHubToken(req);
  if (!token) return unauthorized();
  const body = await req.json().catch(() => ({}));
  try {
    return Response.json(await githubState.getQueues(token, parseRepos(body.repos), { force: body.force === true }));
  } catch (err) {
    return errorResponse(err);
  }
}
