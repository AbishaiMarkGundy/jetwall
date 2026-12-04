import { connection } from "next/server";
import { parseRepos } from "@/lib/github/fetchers";
import { resolveActor } from "@/lib/server/actor";
import { githubState } from "@/lib/server/githubState";
import { isApprover, registryBackend } from "@/lib/server/registry";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";
import type { RepoSlug, SharedReposPayload } from "@/lib/types";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

// The instance's shared repo list: onboarded once by anyone, there for every user
// (now and later). Each user only sees the repos their own GitHub token can see.
// Any signed-in user can add; only admins (JETWALL_ADMINS) can remove.

async function listFor(token: string, repos: string[], login: string | null, backend: NonNullable<ReturnType<typeof registryBackend>>): Promise<SharedReposPayload> {
  const { visible, hidden, unknown } = await githubState.visibleRepos(token, parseRepos(repos));
  return { backend: backend.kind, repos: visible, hidden, unchecked: unknown, canRemove: isApprover(login), location: backend.location };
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
    const { repos } = await backend.read(actor);
    return Response.json(await listFor(token, repos, actor.login, backend));
  } catch (err) {
    return errorResponse(err);
  }
}

/** `{ add?: string[], remove?: string[] }`. Added repos must be visible to the caller's token. */
export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  const actor = await resolveActor(req);
  const { token } = await resolveGitHubToken(req);
  if (!actor || !token) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json({ error: "No shared store is configured (JETWALL_TEAM_STORE=none): repos are saved in this browser only." }, { status: 409 });
  const body = await req.json().catch(() => ({}));
  const add = parseRepos(body.add);
  const remove = parseRepos(body.remove);
  try {
    let rejected: RepoSlug[] = [];
    if (remove.length) {
      if (!isApprover(actor.login)) return Response.json({ error: "Only admins (JETWALL_ADMINS) can remove shared repos. Hide them for yourself in the repo picker instead." }, { status: 403 });
      await backend.removeRepos(actor, remove);
    }
    if (add.length) {
      // Only repos the adder can actually see, under GitHub's canonical names.
      const { visible } = await githubState.visibleRepos(token, add);
      const ok = new Set(visible.map((r) => r.toLowerCase()));
      rejected = add.filter((r) => !ok.has(r.toLowerCase()));
      if (visible.length) await backend.addRepos(actor, visible);
    }
    const { repos } = await backend.read(actor);
    return Response.json({ ...(await listFor(token, repos, actor.login, backend)), rejected });
  } catch (err) {
    return errorResponse(err);
  }
}
