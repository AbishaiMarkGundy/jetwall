import "server-only";
import type { StaleSchedule } from "@/lib/staleSchedule";
import { parseTeam, type SlackWorkspace, type Team } from "@/lib/config";
import { REDACTED_BOT_TOKEN, REDACTED_WEBHOOK, type AuditEntry, type RegistryBackend, type TeamProposal, type TeamRegistryPayload } from "@/lib/teamRegistry";
import { fileStorage } from "./file";
import { canUseInCluster, inClusterNamespace, inClusterRequest, kubernetesStorage } from "./kubernetes";
import { docBackend, type Change } from "./store";
import type { Priorities } from "@/lib/mergeRank";
import type { SlackIdentities } from "@/lib/slackIdentity";

export interface Actor {
  login: string;
  /** The user's own GitHub token (session), if any. */
  token: string | null;
}

export interface Backend {
  kind: RegistryBackend;
  location: string;
  read(actor: Actor | null): Promise<{ teams: Team[]; proposals: TeamProposal[]; repos: string[]; audit: AuditEntry[] }>;
  /**
   * Any signed-in user may add shared repos. Approvers may give them to `teamId` in the
   * same write; repos another team already owns are left there (`skipped`).
   */
  addRepos(actor: Actor, repos: string[], teamId?: string | null): Promise<{ repos: string[]; teams: Team[]; skipped: string[] }>;
  /**
   * Give one repo to a team (null: no team), taking it from its current owner in the
   * same write. Approvers only. Throws TeamConflictError when either team's rev isn't
   * the one in `baseRevs`.
   */
  assignRepo(actor: Actor, repo: string, teamId: string | null, baseRevs: Record<string, number>): Promise<Team[]>;
  /** Approvers only (JETWALL_ADMINS). Returns the full list. */
  removeRepos(actor: Actor, repos: string[]): Promise<string[]>;
  /** Throws TeamConflictError when an update/delete's baseRev isn't the team's current rev. */
  propose(actor: Actor, c: Change): Promise<TeamProposal>;
  /** Save immediately (approvers only). Throws TeamConflictError on a stale baseRev. */
  apply(actor: Actor, c: Change): Promise<void>;
  decide(actor: Actor, id: string, decision: "approve" | "reject"): Promise<void>;
  /** When the daily stale-PR reminder goes out (null: never set, use the default). */
  readStaleSchedule(): Promise<StaleSchedule | null>;
  /** Approvers only (throws TeamForbiddenError). Returns what was saved. */
  setStaleSchedule(actor: Actor, schedule: Pick<StaleSchedule, "cron" | "timeZone">): Promise<StaleSchedule>;
  /** The Merge Queue's prioritized PRs. */
  readPriorities(): Promise<Priorities>;
  /** Atomic read-modify-write of the priorities only. `fn` may run more than once (retries) and may throw. */
  updatePriorities(fn: (p: Priorities) => Priorities): Promise<Priorities>;
  /** Shared Slack identities, with the teams that decide who may edit whom. */
  readIdentities(): Promise<{ identities: SlackIdentities; teams: Team[] }>;
  /** Atomic read-modify-write of the identities only. `fn` may run more than once and may throw. */
  updateIdentities(fn: (s: SlackIdentities, teams: Team[]) => SlackIdentities): Promise<SlackIdentities>;
  /** Record the verified workspace of a team's Slack app (team members and approvers). No rev bump. */
  setSlackWorkspace(actor: Actor, teamId: string, workspace: SlackWorkspace): Promise<void>;
  /** Server-side only: a team and its stored Slack app token. Never send `token` anywhere but Slack. */
  teamSlackBot(teamId: string): Promise<{ team: Team; token: string | null } | null>;
}

let cached: { key: string; backend: Backend | null } | null = null;

/**
 * Where shared teams live: inside each organization's own deployment.
 *  - Kubernetes: a Secret in the app's namespace, read/written via the API
 *    (JETWALL_TEAM_SECRET, default "jetwall-teams"). Chosen automatically in-cluster.
 *  - Everywhere else: a JSON file in JETWALL_DATA_DIR (default ./.jetwall).
 *  JETWALL_TEAM_STORE=kubernetes|file|none forces a choice.
 */
export function registryBackend(): Backend | null {
  const forced = process.env.JETWALL_TEAM_STORE?.trim().toLowerCase();
  const key = `${forced}|${process.env.JETWALL_DATA_DIR}|${process.env.JETWALL_TEAM_SECRET}`;
  if (cached?.key === key) return cached.backend;
  let backend: Backend | null = null;
  if (forced === "none") backend = null;
  else if (forced === "kubernetes" || (!forced && canUseInCluster())) {
    backend = docBackend(kubernetesStorage({
      namespace: inClusterNamespace(),
      name: process.env.JETWALL_TEAM_SECRET?.trim() || "jetwall-teams",
      request: inClusterRequest(),
    }));
  } else {
    backend = docBackend(fileStorage(process.env.JETWALL_DATA_DIR?.trim() || ".jetwall"));
  }
  cached = { key, backend };
  return backend;
}

/** JETWALL_ADMINS: comma-separated GitHub logins. Empty = everyone may approve. */
export function isApprover(login: string | null): boolean {
  const admins = (process.env.JETWALL_ADMINS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return admins.length === 0 || (!!login && admins.includes(login.toLowerCase()));
}

/** Team webhooks are secrets: never sent to browsers or committed to a repo. */
export function redactTeam(t: Team): Team {
  return { ...t, slackWebhookUrl: t.slackWebhookUrl ? REDACTED_WEBHOOK : "", slackBotToken: t.slackBotToken ? REDACTED_BOT_TOKEN : "" };
}

/** A proposal as browsers see it: the team and any new webhook in the patch redacted. */
export function redactProposal(p: TeamProposal): TeamProposal {
  let patch = p.patch?.slackWebhookUrl ? { ...p.patch, slackWebhookUrl: REDACTED_WEBHOOK } : p.patch;
  if (patch?.slackBotToken) patch = { ...patch, slackBotToken: REDACTED_BOT_TOKEN };
  return { ...p, team: redactTeam(p.team), ...(patch ? { patch } : {}) };
}

export function cleanTeams(v: unknown): Team[] {
  return Array.isArray(v) ? v.map((t, i) => parseTeam(t, i)).filter((t): t is Team => t !== null) : [];
}

export async function readRegistry(actor: Actor | null): Promise<TeamRegistryPayload> {
  const b = registryBackend();
  if (!b) return { backend: "none", teams: [], proposals: [], canApprove: false, location: null };
  try {
    const { teams, proposals, audit } = await b.read(actor);
    return {
      backend: b.kind,
      teams: teams.map(redactTeam),
      proposals: proposals.map(redactProposal),
      audit: [...audit].reverse(),
      canApprove: isApprover(actor?.login ?? null),
      location: b.location,
    };
  } catch (err) {
    return { backend: b.kind, teams: [], proposals: [], canApprove: false, location: b.location, error: err instanceof Error ? err.message : String(err) };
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

/** The shared repo list for scheduled jobs; null when there's no shared store. */
export async function registryRepos(): Promise<string[] | null> {
  const b = registryBackend();
  if (!b) return null;
  try {
    return (await b.read(null)).repos;
  } catch (err) {
    console.error("[jetwall] shared repo list read failed:", err);
    return null;
  }
}

/** Shared Slack identities for delivery (unredacted); null when there's no shared store. */
export async function registryIdentities(): Promise<SlackIdentities["members"] | null> {
  const b = registryBackend();
  if (!b) return null;
  try {
    return (await b.readIdentities()).identities.members;
  } catch (err) {
    console.error("[jetwall] Slack identity read failed:", err);
    return null;
  }
}

/** Lowercase login → primary team id (for routing); null when there's no shared store. */
export async function registryPrimaryTeams(): Promise<Record<string, string> | null> {
  const b = registryBackend();
  if (!b) return null;
  try {
    return (await b.readIdentities()).identities.primaryTeams;
  } catch (err) {
    console.error("[jetwall] primary team read failed:", err);
    return null;
  }
}
