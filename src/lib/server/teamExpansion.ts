import "server-only";
import { createGitHubClient, fetchTeamMembers } from "@/lib/github/fetchers";
import { mergeTeamMembers, type Nudge } from "@/lib/nudges";
import { redactTokens } from "@/lib/slack/workspace";

// Requested GitHub teams → their people, so Slack tags people and never a team.
// Membership is cached per org/slug for an hour (in-process; nothing depends on it
// being there). Failures aren't cached: a fixed token or new read:org works next time.

export const TEAM_CACHE_MS = 60 * 60_000;
const CACHE_MAX = 500;
const cache = new Map<string, { at: number; members: string[] }>();

/** Tests: forget cached team memberships. */
export function resetTeamCache() {
  cache.clear();
}

/** A team's members (GitHub logins), cached for an hour. Throws when GitHub won't say. */
export async function teamMembersCached(token: string, team: string, now = Date.now()): Promise<string[]> {
  const key = team.toLowerCase();
  const hit = cache.get(key);
  if (hit && now - hit.at < TEAM_CACHE_MS) return hit.members;
  const members = await fetchTeamMembers(createGitHubClient(token), team);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, { at: now, members });
  return members;
}

export interface TeamExpansion {
  team: string;
  members: number;
  error?: string;
}

const errText = (err: unknown) => redactTokens(err instanceof Error ? err.message : String(err)).replace(/gh[opsu]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+/g, "…");

/**
 * Each requested team's members, or why not. A team GitHub won't describe (403/404,
 * no read:org, no token) is skipped with one warning; it never fails the nudge.
 */
export async function lookupTeams(teams: readonly string[], token: string | null): Promise<{ members: Map<string, string[]>; report: TeamExpansion[] }> {
  const members = new Map<string, string[]>();
  const report: TeamExpansion[] = [];
  for (const team of teams) {
    if (!token) {
      report.push({ team, members: 0, error: "No GitHub token to look the team up with" });
      continue;
    }
    try {
      const m = await teamMembersCached(token, team);
      members.set(team, m);
      report.push({ team, members: m.length });
    } catch (err) {
      const error = errText(err);
      console.warn(`[jetwall] couldn't expand GitHub team ${team}: ${error}`);
      report.push({ team, members: 0, error });
    }
  }
  return { members, report };
}

/**
 * The nudge with its requested teams expanded into people (see mergeTeamMembers):
 * `routedTeamMembers` is the Jetwall team the post goes to. `teams` is kept for the UI.
 */
export async function expandNudge(
  nudge: Nudge,
  opts: { token: string | null; routedTeamMembers?: readonly string[] | null },
): Promise<{ nudge: Nudge; teamExpansion: TeamExpansion[] }> {
  if (!nudge.teams.length) return { nudge, teamExpansion: [] };
  const { members, report } = await lookupTeams(nudge.teams, opts.token);
  const all = nudge.teams.flatMap((t) => members.get(t) ?? []);
  const merged = mergeTeamMembers(nudge, all, opts.routedTeamMembers);
  const { teamNote: _old, ...rest } = nudge;
  void _old;
  return { nudge: { ...rest, recipients: merged.recipients, ...(merged.teamNote ? { teamNote: merged.teamNote } : {}) }, teamExpansion: report };
}
