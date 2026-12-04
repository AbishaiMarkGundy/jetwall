import type { Team } from "./config";

export type RegistryBackend = "github" | "file" | "none";
export type ProposalKind = "create" | "update" | "delete";

export interface TeamProposal {
  id: string;
  kind: ProposalKind;
  teamId: string;
  /** The proposed team (for delete: the team being removed). */
  team: Team;
  note: string;
  proposedBy: string;
  proposedAt: string;
  /** GitHub backend: the pull request that carries this proposal. */
  url?: string;
  number?: number;
}

export interface TeamRegistryPayload {
  backend: RegistryBackend;
  teams: Team[];
  proposals: TeamProposal[];
  /** May save directly and approve/reject others' proposals (file backend). */
  canApprove: boolean;
  /** Human-readable location: "acme/jetwall-config:jetwall/teams.json" or a path. */
  location: string | null;
  url: string | null;
  error?: string;
}

/** Apply a proposal to a team list (pure; used by both backends and tests). */
export function applyProposal(teams: Team[], p: Pick<TeamProposal, "kind" | "teamId" | "team">): Team[] {
  if (p.kind === "delete") return teams.filter((t) => t.id !== p.teamId);
  const exists = teams.some((t) => t.id === p.teamId);
  if (p.kind === "create" && exists) throw new Error(`A team with id "${p.teamId}" already exists`);
  if (p.kind === "update" && !exists) throw new Error(`Team "${p.teamId}" no longer exists`);
  const team = { ...p.team, id: p.teamId };
  return exists ? teams.map((t) => (t.id === p.teamId ? team : t)) : [...teams, team];
}

/** What changed, for proposal review. */
export function describeChange(before: Team | undefined, after: Team, kind: ProposalKind): string[] {
  if (kind === "create") return [`New team with ${after.members.length} member(s): ${after.members.join(", ") || "none"}`];
  if (kind === "delete") return [`Remove team ${after.name}`];
  if (!before) return ["Team no longer exists"];
  const out: string[] = [];
  if (before.name !== after.name) out.push(`Rename ${before.name} → ${after.name}`);
  const added = after.members.filter((m) => !before.members.includes(m));
  const removed = before.members.filter((m) => !after.members.includes(m));
  if (added.length) out.push(`Add ${added.join(", ")}`);
  if (removed.length) out.push(`Remove ${removed.join(", ")}`);
  if (before.githubTeam !== after.githubTeam) out.push(`GitHub team → ${after.githubTeam || "none"}`);
  if (JSON.stringify(before.sprint) !== JSON.stringify(after.sprint)) out.push(`Sprint: ${after.sprint.lengthDays} days from ${after.sprint.anchor}, "${after.sprint.namePrefix}"`);
  if (JSON.stringify(before.wipLimits) !== JSON.stringify(after.wipLimits)) out.push("WIP limits changed");
  if (before.slackChannel !== after.slackChannel) out.push(`Slack channel → ${after.slackChannel || "none"}`);
  if (JSON.stringify(before.notify) !== JSON.stringify(after.notify)) out.push("Notification settings changed");
  return out.length ? out : ["No visible changes"];
}
