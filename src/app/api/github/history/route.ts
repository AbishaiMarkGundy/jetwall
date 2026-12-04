import { createGitHubClient, fetchMergedHistory, parseRepos } from "@/lib/github/fetchers";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";


export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  const { token } = await resolveGitHubToken(req);
  if (!token) return unauthorized();
  const body = await req.json().catch(() => ({}));
  // { from, to } (ISO or ms) for arbitrary windows, or { days } for "past N days".
  const now = Date.now();
  const from = typeof body.from === "number" || typeof body.from === "string" ? new Date(body.from).getTime() : NaN;
  const to = typeof body.to === "number" || typeof body.to === "string" ? new Date(body.to).getTime() : now;
  const days = Number.isInteger(body.days) && body.days >= 1 && body.days <= 92 ? body.days : 21;
  const range = Number.isFinite(from) && Number.isFinite(to) && to > from ? { from, to: Math.min(to, now) } : { from: now - days * 86_400_000, to: now };
  if (range.to - range.from > 92 * 86_400_000) return Response.json({ error: "Pick a range of 92 days or less" }, { status: 400 });
  try {
    return Response.json(await fetchMergedHistory(createGitHubClient(token), parseRepos(body.repos), range));
  } catch (err) {
    return errorResponse(err);
  }
}
