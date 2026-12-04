import { parseRepos } from "@/lib/github/fetchers";
import { DAY_MS, HISTORY_MAX_DAYS } from "@/lib/github/history";
import { githubState } from "@/lib/server/githubState";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  const { token } = await resolveGitHubToken(req);
  if (!token) return unauthorized();
  const body = await req.json().catch(() => ({}));
  // { from, to } (ISO or ms) for a fixed window, or { days } for "past N days".
  const now = Date.now();
  const from = typeof body.from === "number" || typeof body.from === "string" ? new Date(body.from).getTime() : NaN;
  const to = typeof body.to === "number" || typeof body.to === "string" ? new Date(body.to).getTime() : now;
  const days = Number.isInteger(body.days) && body.days >= 1 && body.days <= HISTORY_MAX_DAYS ? body.days : 21;
  const range = Number.isFinite(from) && Number.isFinite(to) && to > from ? { from, to: Math.min(to, now) } : { from: now - days * DAY_MS, to: now };
  // A day of slack: relative ranges start at local midnight, so "Past 3 Months" can run a few hours over.
  if (range.to - range.from > (HISTORY_MAX_DAYS + 1) * DAY_MS) return Response.json({ error: `Pick a range of ${HISTORY_MAX_DAYS} days or less` }, { status: 400 });
  try {
    return Response.json(await githubState.getHistory(token, parseRepos(body.repos), range));
  } catch (err) {
    return errorResponse(err);
  }
}
