import { createGitHubClient, fetchMergedHistory, parseRepos } from "@/lib/github/fetchers";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";


export async function POST(req: Request) {
  const { token } = await resolveGitHubToken(req);
  if (!token) return unauthorized();
  const body = await req.json().catch(() => ({}));
  const days = Number.isInteger(body.days) && body.days >= 1 && body.days <= 60 ? body.days : 14;
  try {
    return Response.json(await fetchMergedHistory(createGitHubClient(token), parseRepos(body.repos), days));
  } catch (err) {
    return errorResponse(err);
  }
}
