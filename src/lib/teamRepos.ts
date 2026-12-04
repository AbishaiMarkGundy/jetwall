// Teams own repos. A repo belongs to at most one team; that team gets its PRs'
// Slack posts, its digest counts them, and the team filter shows them.
//
// Pure: used by the server (routing, the registry store), Demo Mode and the browser.
import type { Team } from "./config";

const lc = (s: string) => s.toLowerCase();
export const repoKey = (repo: string) => repo.trim().toLowerCase();

/** The team that owns `repo`, if any. */
export function ownerOf(teams: readonly Team[], repo: string | null | undefined): Team | undefined {
  if (!repo) return undefined;
  const k = repoKey(repo);
  return teams.find((t) => t.repos.includes(k));
}

/** Whether a team has somewhere to post: its own webhook or channel. */
export const hasDestination = (t: Team) => !!(t.slackWebhookUrl || t.slackChannel);

/** Why a PR's Slack posts go to the team they do. */
export type RouteRule = "repo-owner" | "primary-team" | "author-team" | "default";

export interface TeamChoice {
  team: Team | null;
  rule: RouteRule;
}

/**
 * Which team a PR's Slack posts (nudges, mirrors, "prioritized" posts, digests'
 * routing) go to:
 *   1. the team that owns the PR's repo;
 *   2. the author's primary team, if set and the author is on it;
 *   3. the author's team: the only one, or the first with a Slack destination
 *      (else the first: the old behaviour);
 *   4. none (the default Slack settings).
 * `primaryTeams`: lowercase login → team id.
 */
export function pickTeam(pr: { repo?: string | null; author: string }, teams: readonly Team[] | null | undefined, primaryTeams?: Record<string, string> | null): TeamChoice {
  if (!teams?.length) return { team: null, rule: "default" };
  const owner = ownerOf(teams, pr.repo);
  if (owner) return { team: owner, rule: "repo-owner" };
  const author = lc(pr.author);
  const mine = teams.filter((t) => t.members.some((m) => lc(m) === author));
  const primaryId = primaryTeams?.[author];
  const primary = primaryId ? mine.find((t) => t.id === primaryId) : undefined;
  if (primary) return { team: primary, rule: "primary-team" };
  if (mine.length) return { team: mine.length === 1 ? mine[0] : (mine.find(hasDestination) ?? mine[0]), rule: "author-team" };
  return { team: null, rule: "default" };
}

/** "Goes to Platform because it owns acme/api", for the nudge dialog. */
export function explainRoute(c: TeamChoice, pr: { repo?: string | null; author: string }): string {
  if (!c.team) return `No team owns ${pr.repo ?? "this repo"} or has ${pr.author} as a member: default Slack settings`;
  switch (c.rule) {
    case "repo-owner":
      return `Goes to ${c.team.name} because it owns ${pr.repo}`;
    case "primary-team":
      return `Goes to ${c.team.name} because it's ${pr.author}'s primary team`;
    default:
      return `Goes to ${c.team.name} because ${pr.author} is on it`;
  }
}

/** The fields of a PR the team filter looks at. Merged PRs have no review requests. */
export interface ScopedPull {
  repo: string;
  author: string | { login: string };
  reviewRequests?: readonly ({ kind: "user"; login: string } | { kind: "team"; org: string; slug: string })[];
}

const authorOf = (p: ScopedPull) => (typeof p.author === "string" ? p.author : p.author.login);

/**
 * The team filter (Inbox, Board, Insights, Merge Queue): PRs in the team's repos,
 * or authored by, or waiting on a review from, its members (or its GitHub team).
 * A team with no repos and no members matches everything.
 */
export function teamFilter(team: Team | null | undefined): (p: ScopedPull) => boolean {
  if (!team || (!team.members.length && !team.repos.length)) return () => true;
  const repos = new Set(team.repos);
  const members = new Set(team.members.map(lc));
  const gh = lc(team.githubTeam);
  return (p) =>
    repos.has(repoKey(p.repo)) ||
    members.has(lc(authorOf(p))) ||
    !!p.reviewRequests?.some((r) => (r.kind === "user" ? members.has(lc(r.login)) : !!gh && lc(`${r.org}/${r.slug}`) === gh));
}

/** The digest's scope: the team's repos, or (owning none) its members' PRs. */
export function digestFilter(team: Team): { kind: "repos" | "members"; count: number; test: (p: ScopedPull) => boolean } {
  if (team.repos.length) {
    const repos = new Set(team.repos);
    return { kind: "repos", count: team.repos.length, test: (p) => repos.has(repoKey(p.repo)) };
  }
  const members = new Set(team.members.map(lc));
  return { kind: "members", count: team.members.length, test: (p) => !members.size || members.has(lc(authorOf(p))) };
}

export interface RepoMove {
  teamId: string;
  added: string[];
  removed: string[];
}

/**
 * Give `repo` to `teamId` (null: no team). Removes it from whichever team had it.
 * Returns the new teams and which teams changed (none when it already belonged there).
 */
export function assignRepo(teams: readonly Team[], repo: string, teamId: string | null): { teams: Team[]; moves: RepoMove[] } {
  const k = repoKey(repo);
  const owner = ownerOf(teams, k);
  if ((owner?.id ?? null) === teamId) return { teams: [...teams], moves: [] };
  if (teamId && !teams.some((t) => t.id === teamId)) throw new Error(`Team "${teamId}" no longer exists`);
  const moves: RepoMove[] = [];
  const next = teams.map((t) => {
    if (t.id === teamId) {
      moves.push({ teamId: t.id, added: [k], removed: [] });
      return { ...t, repos: [...t.repos, k] };
    }
    if (t.repos.includes(k)) {
      moves.push({ teamId: t.id, added: [], removed: [k] });
      return { ...t, repos: t.repos.filter((r) => r !== k) };
    }
    return t;
  });
  return { teams: next, moves };
}

/**
 * Make `changed`'s repos exclusive: any repo it newly holds leaves the other teams.
 * Returns the new teams and the other teams that lost repos.
 */
export function claimRepos(teams: readonly Team[], changed: Team, before: Team | undefined): { teams: Team[]; losers: RepoMove[] } {
  const prev = new Set(before?.repos ?? []);
  const gained = new Set(changed.repos.filter((r) => !prev.has(r)));
  const losers: RepoMove[] = [];
  const next = teams.map((t) => {
    if (t.id === changed.id || !gained.size) return t;
    const removed = t.repos.filter((r) => gained.has(r));
    if (!removed.length) return t;
    losers.push({ teamId: t.id, added: [], removed });
    return { ...t, repos: t.repos.filter((r) => !gained.has(r)) };
  });
  return { teams: next, losers };
}

/** Audit label: "repos (+2 −1)". */
export const reposField = (added: number, removed: number) => `repos (+${added} −${removed})`;

export function repoDiff(before: readonly string[], after: readonly string[]): { added: string[]; removed: string[] } {
  const b = new Set(before);
  const a = new Set(after);
  return { added: after.filter((r) => !b.has(r)), removed: before.filter((r) => !a.has(r)) };
}

/** Lowercase repo → owning team, for lists. */
export function ownerIndex(teams: readonly Team[]): Map<string, Team> {
  const out = new Map<string, Team>();
  for (const t of teams) for (const r of t.repos) if (!out.has(r)) out.set(r, t);
  return out;
}
