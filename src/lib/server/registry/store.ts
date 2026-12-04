import "server-only";
import { randomUUID } from "node:crypto";
import type { Team } from "@/lib/config";
import {
  applyProposal,
  applyTeamPatch,
  AUDIT_MAX,
  PATCH_FIELDS,
  patchFields,
  REDACTED_WEBHOOK,
  type AuditEntry,
  type TeamPatch,
  type TeamProposal,
} from "@/lib/teamRegistry";
import { EMPTY_PRIORITIES, parsePriorities, type Priorities } from "@/lib/mergeRank";
import { EMPTY_IDENTITIES, parseIdentities, type SlackIdentities } from "@/lib/slackIdentity";
import { cleanTeams, isApprover, type Actor, type Backend } from "./index";

export interface RegistryDoc {
  version: 1;
  teams: Team[];
  proposals: TeamProposal[];
  /** The instance's shared repo list: onboarded once, visible to everyone who can see each repo. */
  repos: string[];
  /** The last AUDIT_MAX changes to teams, oldest first. */
  audit: AuditEntry[];
  /** The Merge Queue page's prioritized PRs (with their own rev and audit log). */
  priorities: Priorities;
  /** GitHub login → Slack member ID (and handle), shared across teams. */
  slackIdentities: SlackIdentities;
}

/**
 * Where the registry document physically lives. `update` must be atomic with
 * respect to concurrent writers (other requests, other replicas): it re-reads,
 * re-applies `fn` and retries on conflict.
 */
export interface DocStorage {
  kind: "kubernetes" | "file";
  location: string;
  read(): Promise<RegistryDoc>;
  update(fn: (doc: RegistryDoc) => RegistryDoc): Promise<RegistryDoc>;
}

export const EMPTY_DOC: RegistryDoc = { version: 1, teams: [], proposals: [], repos: [], audit: [], priorities: EMPTY_PRIORITIES, slackIdentities: EMPTY_IDENTITIES };

const isAudit = (e: unknown): e is AuditEntry => {
  const a = e as AuditEntry | null;
  return !!a && typeof a.at === "string" && typeof a.by === "string" && typeof a.teamId === "string" && typeof a.team === "string" && Array.isArray(a.fields);
};

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Valid `owner/name` slugs, de-duplicated case-insensitively (GitHub names are). */
export function cleanRepos(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of v) {
    if (typeof r !== "string" || !REPO_RE.test(r.trim())) continue;
    const k = r.trim().toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r.trim());
  }
  return out;
}

export function parseDoc(raw: unknown): RegistryDoc {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    version: 1,
    teams: cleanTeams(o.teams),
    proposals: Array.isArray(o.proposals) ? (o.proposals as TeamProposal[]).filter((p) => p && typeof p.id === "string" && cleanTeams([p.team]).length === 1) : [],
    repos: cleanRepos(o.repos),
    audit: Array.isArray(o.audit) ? o.audit.filter(isAudit).slice(-AUDIT_MAX) : [],
    // Older docs have none.
    priorities: parsePriorities(o.priorities),
    slackIdentities: parseIdentities(o.slackIdentities),
  };
}

/** Keep a stored webhook when the browser sends back the redacted placeholder. */
export function mergeSecrets(incoming: Team, existing: Team | undefined): Team {
  return incoming.slackWebhookUrl === REDACTED_WEBHOOK ? { ...incoming, slackWebhookUrl: existing?.slackWebhookUrl ?? "" } : incoming;
}

/** The team changed since the edit (or proposal) was based on it. Carries the current team. */
export class TeamConflictError extends Error {
  constructor(
    message: string,
    public current: Team | null,
  ) {
    super(message);
    this.name = "TeamConflictError";
  }
}

/**
 * A team change. `create` carries the whole new team; `update` only the changed
 * fields; `update` and `delete` name the team rev they were based on.
 */
export type Change =
  | { kind: "create"; teamId: string; team: Team; note: string }
  | { kind: "update"; teamId: string; baseRev: number; patch: TeamPatch; note: string }
  | { kind: "delete"; teamId: string; baseRev: number; note: string };

const revOf = (t: Team | undefined) => t?.rev ?? 0;

/** The stored team `c` applies to, refusing if it moved past the rev the change was based on. */
function currentFor(teams: Team[], teamId: string, baseRev: number, stale: string): Team {
  const cur = teams.find((t) => t.id === teamId);
  if (!cur) throw new TeamConflictError(`Team "${teamId}" no longer exists`, null);
  if (revOf(cur) !== baseRev) throw new TeamConflictError(stale, cur);
  return cur;
}

const STALE_EDIT = "This team changed since you opened it";

/** Applies `c` to the doc: rev check, merge, rev bump and an audit entry. */
function applyChange(d: RegistryDoc, c: Change | { kind: "legacy-update"; teamId: string; team: Team }, by: string, proposedBy?: string): RegistryDoc {
  let teams: Team[];
  let entry: Omit<AuditEntry, "at" | "by" | "proposedBy">;
  if (c.kind === "create") {
    const team: Team = { ...c.team, id: c.teamId, slackWebhookUrl: c.team.slackWebhookUrl === REDACTED_WEBHOOK ? "" : c.team.slackWebhookUrl, rev: 1 };
    teams = applyProposal(d.teams, { kind: "create", teamId: c.teamId, team });
    entry = { teamId: c.teamId, team: team.name, action: "create", fields: team.slackWebhookUrl ? ["created", "slackWebhookUrl (set)"] : ["created"] };
  } else if (c.kind === "delete") {
    const cur = currentFor(d.teams, c.teamId, c.baseRev, STALE_EDIT);
    teams = d.teams.filter((t) => t.id !== c.teamId);
    entry = { teamId: c.teamId, team: cur.name, action: "delete", fields: ["deleted"] };
  } else {
    let cur: Team;
    let patch: TeamPatch;
    if (c.kind === "update") {
      cur = currentFor(d.teams, c.teamId, c.baseRev, STALE_EDIT);
      patch = c.patch;
    } else {
      // A proposal saved before patches existed: take its fields, never blank the webhook.
      const found = d.teams.find((t) => t.id === c.teamId);
      if (!found) throw new TeamConflictError(`Team "${c.teamId}" no longer exists`, null);
      cur = found;
      patch = Object.fromEntries(PATCH_FIELDS.map((f) => [f, c.team[f]])) as TeamPatch;
      if (c.team.slackWebhookUrl && c.team.slackWebhookUrl !== REDACTED_WEBHOOK) patch.slackWebhookUrl = c.team.slackWebhookUrl;
    }
    const next = { ...applyTeamPatch(cur, patch), rev: revOf(cur) + 1 };
    teams = d.teams.map((t) => (t.id === c.teamId ? next : t));
    entry = { teamId: c.teamId, team: next.name, action: "update", fields: c.kind === "update" ? patchFields(patch) : ["all fields (older proposal)"] };
  }
  const audit = [...d.audit, { at: new Date().toISOString(), by, ...(proposedBy ? { proposedBy } : {}), ...entry }].slice(-AUDIT_MAX);
  return { ...d, teams, audit };
}

/** Proposal / approval rules, independent of where the document is stored. */
export function docBackend(storage: DocStorage): Backend {
  return {
    kind: storage.kind,
    location: storage.location,
    read: async () => {
      const d = await storage.read();
      return { teams: d.teams, proposals: d.proposals, repos: d.repos, audit: d.audit };
    },
    readPriorities: async () => (await storage.read()).priorities,
    async updatePriorities(fn) {
      // Only `priorities` changes: teams, repos, proposals and the team audit pass through.
      const d = await storage.update((doc) => ({ ...doc, priorities: fn(doc.priorities) }));
      return d.priorities;
    },
    readIdentities: async () => {
      const d = await storage.read();
      return { identities: d.slackIdentities, teams: d.teams };
    },
    async updateIdentities(fn) {
      // Only `slackIdentities` changes. `fn` sees the current teams (for permissions).
      const d = await storage.update((doc) => ({ ...doc, slackIdentities: fn(doc.slackIdentities, doc.teams) }));
      return d.slackIdentities;
    },
    async addRepos(_actor: Actor, repos: string[]) {
      const d = await storage.update((doc) => ({ ...doc, repos: cleanRepos([...doc.repos, ...repos]) }));
      return d.repos;
    },
    async removeRepos(actor: Actor, repos: string[]) {
      if (!isApprover(actor.login)) throw new Error("Only admins (JETWALL_ADMINS) can remove shared repos. Hide them for yourself with the repo picker instead.");
      const drop = new Set(repos.map((r) => r.toLowerCase()));
      const d = await storage.update((doc) => ({ ...doc, repos: doc.repos.filter((r) => !drop.has(r.toLowerCase())) }));
      return d.repos;
    },
    async propose(actor: Actor, c: Change) {
      if (c.kind === "update" && c.patch.removeWebhook) throw new Error("Only approvers (JETWALL_ADMINS) can remove a team's webhook.");
      let created: TeamProposal | null = null;
      await storage.update((d) => {
        // Validate against the current teams; the proposal shows what the team would become.
        let team: Team;
        if (c.kind === "create") {
          applyProposal(d.teams, { kind: "create", teamId: c.teamId, team: c.team });
          team = { ...c.team, slackWebhookUrl: c.team.slackWebhookUrl === REDACTED_WEBHOOK ? "" : c.team.slackWebhookUrl };
        } else {
          const cur = currentFor(d.teams, c.teamId, c.baseRev, STALE_EDIT);
          team = c.kind === "update" ? applyTeamPatch(cur, c.patch) : cur;
        }
        created = {
          id: randomUUID(),
          kind: c.kind,
          teamId: c.teamId,
          team,
          ...(c.kind === "update" ? { patch: c.patch } : {}),
          ...(c.kind !== "create" ? { baseRev: c.baseRev } : {}),
          note: c.note,
          proposedBy: actor.login,
          proposedAt: new Date().toISOString(),
        };
        return { ...d, proposals: [...d.proposals, created] };
      });
      return created!;
    },
    async apply(actor: Actor, c: Change) {
      if (!isApprover(actor.login)) throw new Error("Only approvers (JETWALL_ADMINS) can save directly. Propose the change instead.");
      await storage.update((d) => applyChange(d, c, actor.login));
    },
    async decide(actor: Actor, id: string, decision: "approve" | "reject") {
      if (!isApprover(actor.login)) throw new Error("Only approvers (JETWALL_ADMINS) can approve or reject proposals.");
      await storage.update((d) => {
        const p = d.proposals.find((x) => x.id === id);
        if (!p) throw new Error("Proposal not found (already decided?)");
        const rest = { ...d, proposals: d.proposals.filter((x) => x.id !== id) };
        if (decision === "reject") return rest;
        const stale = "This team changed since the proposal was made: reject it and propose again";
        const change =
          p.kind === "create"
            ? ({ kind: "create", teamId: p.teamId, team: p.team, note: p.note } as const)
            : p.baseRev === undefined
              ? p.kind === "delete"
                ? ({ kind: "delete", teamId: p.teamId, baseRev: revOf(d.teams.find((t) => t.id === p.teamId)), note: p.note } as const)
                : ({ kind: "legacy-update", teamId: p.teamId, team: p.team } as const)
              : p.kind === "delete"
                ? ({ kind: "delete", teamId: p.teamId, baseRev: p.baseRev, note: p.note } as const)
                : ({ kind: "update", teamId: p.teamId, baseRev: p.baseRev, patch: p.patch ?? {}, note: p.note } as const);
        try {
          return applyChange(rest, change, actor.login, p.proposedBy);
        } catch (err) {
          if (err instanceof TeamConflictError && err.current && err.message === STALE_EDIT) throw new TeamConflictError(stale, err.current);
          throw err;
        }
      });
    },
  };
}
