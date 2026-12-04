import { resolveActor } from "@/lib/server/actor";
import { isApprover, readRegistry, redactTeam, registryBackend } from "@/lib/server/registry";
import { TeamConflictError } from "@/lib/server/registry/store";
import { crossSiteResponse, isCrossSite } from "@/lib/server/sameOrigin";
import { errorResponse, unauthorized } from "@/lib/server/token";
import { ownerOf, repoKey } from "@/lib/teamRepos";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Give one repo to a team, or take it off its team:
 *   { repo: "owner/name", teamId: string | null, baseRevs: { [teamId]: rev } }
 * One write: the repo leaves its current team and joins the new one, both revs bump,
 * one audit entry each. `baseRevs` names the rev of every team involved (the current
 * owner and the new one); either being stale gets 409 with that team.
 * Approvers save directly; everyone else's change is proposed, like other team edits.
 */
export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  if (isCrossSite(req)) return crossSiteResponse();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json({ error: "No shared team store is configured (JETWALL_TEAM_STORE=none)." }, { status: 409 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const repo = typeof body?.repo === "string" ? body.repo.trim() : "";
  if (!REPO_RE.test(repo)) return Response.json({ error: "Expected repo: owner/name" }, { status: 400 });
  const teamId = body?.teamId === null ? null : typeof body?.teamId === "string" && body.teamId ? body.teamId.slice(0, 60) : undefined;
  if (teamId === undefined) return Response.json({ error: "Expected teamId (a team id, or null for no team)" }, { status: 400 });
  const raw = body?.baseRevs && typeof body.baseRevs === "object" ? (body.baseRevs as Record<string, unknown>) : {};
  const baseRevs = Object.fromEntries(Object.entries(raw).filter(([, v]) => Number.isInteger(v) && (v as number) >= 0)) as Record<string, number>;
  try {
    if (isApprover(actor.login)) {
      await backend.assignRepo(actor, repo, teamId, baseRevs);
      return Response.json({ applied: true, registry: await readRegistry(actor) });
    }
    // Propose it as an edit of the team that gains the repo (or, unassigning, the one that loses it).
    const { teams } = await backend.read(actor);
    const k = repoKey(repo);
    const owner = ownerOf(teams, k);
    if ((owner?.id ?? null) === teamId) return Response.json({ applied: false, unchanged: true, registry: await readRegistry(actor) });
    const target = teamId ? teams.find((t) => t.id === teamId) : owner;
    if (!target) return Response.json({ error: `Team "${teamId}" no longer exists`, conflict: { current: null } }, { status: 409 });
    for (const t of [owner, teamId ? target : undefined]) {
      if (t && baseRevs[t.id] !== (t.rev ?? 0)) return Response.json({ error: "This team changed since you opened it", conflict: { current: redactTeam(t) } }, { status: 409 });
    }
    const repos = teamId ? [...target.repos, k] : target.repos.filter((r) => r !== k);
    const proposal = await backend.propose(actor, {
      kind: "update",
      teamId: target.id,
      baseRev: target.rev ?? 0,
      patch: { repos },
      note: teamId ? `${target.name} owns ${k}${owner ? ` (from ${owner.name})` : ""}` : `${k} belongs to no team`,
    });
    return Response.json({ proposal, registry: await readRegistry(actor) });
  } catch (err) {
    if (err instanceof TeamConflictError) {
      return Response.json({ error: err.message, conflict: { current: err.current ? redactTeam(err.current) : null } }, { status: 409 });
    }
    return errorResponse(err, 422);
  }
}
