import "server-only";
import { parseTeam, type Team } from "@/lib/config";
import type { ProposalKind, RegistryBackend, TeamProposal, TeamRegistryPayload } from "@/lib/teamRegistry";
import { fileBackend } from "./file";
import { githubBackend } from "./github";

export interface Actor {
  login: string;
  /** The user's own GitHub token (session), if any. */
  token: string | null;
}

export interface Backend {
  kind: RegistryBackend;
  location: string;
  url: string | null;
  read(actor: Actor | null): Promise<{ teams: Team[]; proposals: TeamProposal[] }>;
  propose(actor: Actor, p: { kind: ProposalKind; teamId: string; team: Team; note: string }): Promise<TeamProposal>;
  /** Save immediately (file backend, approvers only). */
  apply?(actor: Actor, p: { kind: ProposalKind; teamId: string; team: Team; note: string }): Promise<void>;
  decide(actor: Actor, id: string, decision: "approve" | "reject"): Promise<void>;
}

/**
 * Where shared teams live, in priority order:
 *  1. JETWALL_CONFIG_REPO=owner/repo  → a JSON file in a GitHub repo; proposals are PRs.
 *     Survives restarts, works with any number of replicas, full review history.
 *  2. JETWALL_DATA_DIR=/data          → a JSON file on disk (a PVC in Kubernetes).
 *  3. Local runs (not in Kubernetes)  → ./.jetwall/teams.json
 *  Otherwise teams stay in each browser (and JETWALL_CONFIG seeds them, read-only).
 */
export function registryBackend(): Backend | null {
  const repo = process.env.JETWALL_CONFIG_REPO?.trim();
  if (repo) return githubBackend(repo, process.env.JETWALL_CONFIG_PATH?.trim() || "jetwall/teams.json", process.env.JETWALL_CONFIG_BRANCH?.trim() || null);
  const dir = process.env.JETWALL_DATA_DIR?.trim() || (process.env.KUBERNETES_SERVICE_HOST ? "" : ".jetwall");
  return dir ? fileBackend(dir) : null;
}

/** JETWALL_ADMINS: comma-separated GitHub logins. Empty = everyone may approve. */
export function isApprover(login: string | null): boolean {
  const admins = (process.env.JETWALL_ADMINS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return admins.length === 0 || (!!login && admins.includes(login.toLowerCase()));
}

/** Team webhooks are secrets: never sent to browsers or committed to a repo. */
export function redactTeam(t: Team): Team {
  return { ...t, slackWebhookUrl: t.slackWebhookUrl ? "(set on server)" : "" };
}

export function cleanTeams(v: unknown): Team[] {
  return Array.isArray(v) ? v.map((t, i) => parseTeam(t, i)).filter((t): t is Team => t !== null) : [];
}

export async function readRegistry(actor: Actor | null): Promise<TeamRegistryPayload> {
  const b = registryBackend();
  if (!b) return { backend: "none", teams: [], proposals: [], canApprove: false, location: null, url: null };
  try {
    const { teams, proposals } = await b.read(actor);
    return {
      backend: b.kind,
      teams: teams.map(redactTeam),
      proposals: proposals.map((p) => ({ ...p, team: redactTeam(p.team) })),
      canApprove: b.kind === "file" && isApprover(actor?.login ?? null),
      location: b.location,
      url: b.url,
    };
  } catch (err) {
    return { backend: b.kind, teams: [], proposals: [], canApprove: false, location: b.location, url: b.url, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Teams for scheduled jobs (unredacted: they need webhook URLs). */
export async function registryTeams(): Promise<Team[] | null> {
  const b = registryBackend();
  if (!b) return null;
  try {
    return (await b.read(null)).teams;
  } catch (err) {
    console.error("[jetwall] team registry read failed:", err);
    return null;
  }
}
