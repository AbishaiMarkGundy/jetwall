import { connection } from "next/server";
import { parseRepos } from "@/lib/github/fetchers";
import { resolveActor } from "@/lib/server/actor";
import { githubState } from "@/lib/server/githubState";
import { isApprover, registryBackend } from "@/lib/server/registry";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";
import type { RepoSlug, SharedReposPayload } from "@/lib/types";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";
import type { Team } from "@/lib/config";
import { crossSiteResponse, isCrossSite } from "@/lib/server/sameOrigin";
import { ownerIndex } from "@/lib/teamRepos";

// The instance's shared repo list: onboarded once by anyone, there for every user
// (now and later). Each user only sees the repos their own GitHub token can see.
// Any signed-in user can add; only admins (JETWALL_ADMINS) can remove.

async function listFor(token: string, repos: string[], teams: Team[], login: string | null, backend: NonNullable<ReturnType<typeof registryBackend>>): Promise<SharedReposPayload> {
  const { visible, hidden, unknown } = await githubState.visibleRepos(token, parseRepos(repos));
  const owner = ownerIndex(teams);
  const owners = visible.map((repo) => {
    const t = owner.get(repo.toLowerCase());
    return { repo, ownerTeamId: t?.id ?? null, ownerTeamName: t?.name ?? null };
  });
  return { backend: backend.kind, repos: visible, owners, hidden, unchecked: unknown, canRemove: isApprover(login), location: backend.location };
}

export async function GET(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  await connection();
  const actor = await resolveActor(req);
  const { token } = await resolveGitHubToken(req);
  if (!actor || !token) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json({ backend: "none", repos: [], hidden: 0, unchecked: 0, canRemove: false, location: null } satisfies SharedReposPayload);
  try {
    const { repos, teams } = await backend.read(actor);
    return Response.json(await listFor(token, repos, teams, actor.login, backend));
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * `{ add?: string[], remove?: string[], teamId?: string }`. Added repos must be visible
 * to the caller's token. With `teamId`, added repos no team owns yet go to that team:
 * saved directly for approvers, proposed for everyone else. Removing a repo also
 * takes it off its team.
 */
export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  if (isCrossSite(req)) return crossSiteResponse();
  const actor = await resolveActor(req);
  const { token } = await resolveGitHubToken(req);
  if (!actor || !token) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json({ error: "No shared store is configured (JETWALL_TEAM_STORE=none): repos are saved in this browser only." }, { status: 409 });
  const body = await req.json().catch(() => ({}));
  const add = parseRepos(body.add);
  const remove = parseRepos(body.remove);
  const teamId = typeof body.teamId === "string" && body.teamId ? body.teamId.slice(0, 60) : null;
  try {
    let rejected: RepoSlug[] = [];
    let assigned: { teamId: string; skipped: string[]; proposed: boolean } | null = null;
    if (remove.length) {
      if (!isApprover(actor.login)) return Response.json({ error: "Only admins (JETWALL_ADMINS) can remove shared repos. Hide them for yourself in the repo picker instead." }, { status: 403 });
      await backend.removeRepos(actor, remove);
    }
    if (add.length) {
      // Only repos the adder can actually see, under GitHub's canonical names.
      const { visible } = await githubState.visibleRepos(token, add);
      const ok = new Set(visible.map((r) => r.toLowerCase()));
      rejected = add.filter((r) => !ok.has(r.toLowerCase()));
      if (visible.length) {
        const res = await backend.addRepos(actor, visible, teamId);
        if (teamId) assigned = { teamId, skipped: res.skipped, proposed: false };
        if (teamId && !isApprover(actor.login)) {
          // Not an approver: the repos are shared now; owning them is a team change to propose.
          const team = res.teams.find((t) => t.id === teamId);
          if (!team) return Response.json({ error: `Team "${teamId}" no longer exists` }, { status: 409 });
          const owners = ownerIndex(res.teams);
          const claim = visible.map((r) => r.toLowerCase()).filter((r) => !owners.has(r));
          const skipped = visible.map((r) => r.toLowerCase()).filter((r) => owners.has(r) && owners.get(r)!.id !== teamId);
          if (claim.length) {
            await backend.propose(actor, { kind: "update", teamId, baseRev: team.rev ?? 0, patch: { repos: [...team.repos, ...claim] }, note: `Added ${claim.join(", ")} to the shared repo list` });
          }
          assigned = { teamId, skipped, proposed: claim.length > 0 };
        }
      }
    }
    const { repos, teams } = await backend.read(actor);
    return Response.json({ ...(await listFor(token, repos, teams, actor.login, backend)), rejected, ...(assigned ? { assigned } : {}) });
  } catch (err) {
    return errorResponse(err);
  }
}
