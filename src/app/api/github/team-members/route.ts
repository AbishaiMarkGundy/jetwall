import { createGitHubClient, fetchTeamMembers } from "@/lib/github/fetchers";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  const { token } = await resolveGitHubToken(req);
  if (!token) return unauthorized();
  const body = await req.json().catch(() => ({}));
  if (typeof body.githubTeam !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(body.githubTeam)) {
    return Response.json({ error: "Expected { githubTeam: 'org/team-slug' }" }, { status: 400 });
  }
  try {
    return Response.json({ members: await fetchTeamMembers(createGitHubClient(token), body.githubTeam) });
  } catch (err) {
    return errorResponse(err, 422);
  }
}
