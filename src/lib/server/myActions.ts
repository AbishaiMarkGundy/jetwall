import "server-only";
import { actionItems, onlyBuckets, type ActionsPayload, type Bucket } from "@/lib/actions";
import { parseConfig, type Team } from "@/lib/config";
import { parseRepos } from "@/lib/github/fetchers";
import { teamPerspective, viewerPerspective } from "@/lib/sections";
import type { Viewer } from "@/lib/types";
import type { ApiCaller } from "./bearer";
import { githubState } from "./githubState";
import { cronWorkspace } from "./workspace";

/** A problem worth a 4xx (bad team, no token, no repos), with a message safe to return. */
export class ActionsError extends Error {
  constructor(
    message: string,
    public status: 400 | 401 | 409,
  ) {
    super(message);
    this.name = "ActionsError";
  }
}

export function findTeam(teams: readonly Team[], q: string): Team {
  const l = q.trim().toLowerCase();
  const t = teams.find((x) => x.id.toLowerCase() === l || x.name.toLowerCase() === l);
  if (!t) throw new ActionsError(`No team "${q}". Teams: ${teams.map((x) => x.name).join(", ") || "none yet"}`, 400);
  return t;
}

/**
 * The caller's action items (or a team's) across this Jetwall's repositories, read with
 * the caller's own GitHub token: they only see repos that token can see.
 */
export async function loadActions(caller: Pick<ApiCaller, "login" | "token">, opts: { team?: string | null; buckets?: Bucket[] | null } = {}): Promise<ActionsPayload> {
  if (!caller.token) throw new ActionsError("No GitHub token: send Authorization: Bearer $(gh auth token), or set GITHUB_TOKEN on a local instance.", 401);
  const config = (await cronWorkspace(null)) ?? parseConfig({ demoMode: false });
  const repos = parseRepos(config.repos);
  if (!repos.length) throw new ActionsError("This Jetwall has no repositories configured yet (Settings → Repositories).", 409);
  const team = opts.team ? findTeam(config.teams, opts.team) : null;
  const payload = await githubState.getPulls(caller.token, repos);
  const viewer: Viewer = payload.viewer ?? { login: caller.login, avatarUrl: "", name: null, teams: [] };
  const list = onlyBuckets(actionItems(payload.pulls, team ? teamPerspective(team) : viewerPerspective(viewer)), opts.buckets ?? null);
  const warnings = [
    ...(payload.pending ? [`${payload.pending} repos are still loading; run again shortly for the full list`] : []),
    ...(payload.hidden ? [`${payload.hidden} configured repos aren't visible to this GitHub token`] : []),
    ...payload.errors,
  ];
  return {
    version: 1,
    login: viewer.login,
    ...(team ? { team: team.name } : {}),
    generatedAt: new Date().toISOString(),
    ...list,
    ...(warnings.length ? { warnings } : {}),
  };
}
