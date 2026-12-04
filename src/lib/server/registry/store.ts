import "server-only";
import { randomUUID } from "node:crypto";
import { parseConfig, type Team } from "@/lib/config";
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
import { assignRepo, claimRepos, ownerOf, repoDiff, repoKey, reposField, type RepoMove } from "@/lib/teamRepos";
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

/** Repos teams may own: the shared list, plus any the server's own config names (read-only). */
function assignable(d: RegistryDoc): Set<string> {
  const out = new Set(d.repos.map(repoKey));
  let configured: string[] = [];
  try {
    if (process.env.JETWALL_CONFIG) configured = parseConfig(JSON.parse(process.env.JETWALL_CONFIG)).repos;
  } catch {
    // Invalid JSON: serverWorkspace() logs it.
  }
  for (const r of [...configured, ...(process.env.JETWALL_REPOS ?? "").split(",")]) if (r.trim()) out.add(repoKey(r));
  return out;
}

/** A team may only take repos on the instance's repo list. Repos it already had are fine. */
function checkAssignable(d: RegistryDoc, repos: readonly string[], had: readonly string[] = []) {
  const ok = assignable(d);
  const bad = repos.filter((r) => !had.includes(r) && !ok.has(r));
  if (bad.length) throw new Error(`${bad.join(", ")} ${bad.length === 1 ? "isn't" : "aren't"} in the shared repo list. Add ${bad.length === 1 ? "it" : "them"} in Settings → Repositories first.`);
}

/** Bump the revs of teams that lost repos to another team, with an audit entry each. */
function settleLosers(teams: Team[], losers: RepoMove[], at: string, by: string, proposedBy?: string): { teams: Team[]; audit: AuditEntry[] } {
  const lost = new Map(losers.map((l) => [l.teamId, l]));
  const audit: AuditEntry[] = [];
  const next = teams.map((t) => {
    const l = lost.get(t.id);
    if (!l) return t;
    audit.push({ at, by, ...(proposedBy ? { proposedBy } : {}), teamId: t.id, team: t.name, action: "update", fields: [reposField(l.added.length, l.removed.length)] });
    return { ...t, rev: revOf(t) + 1 };
  });
  return { teams: next, audit };
}

/** Applies `c` to the doc: rev check, merge, rev bump and an audit entry. */
function applyChange(d: RegistryDoc, c: Change | { kind: "legacy-update"; teamId: string; team: Team }, by: string, proposedBy?: string): RegistryDoc {
  let teams: Team[];
  let entry: Omit<AuditEntry, "at" | "by" | "proposedBy">;
  let losers: RepoMove[] = [];
  if (c.kind === "create") {
    const team: Team = { ...c.team, id: c.teamId, slackWebhookUrl: c.team.slackWebhookUrl === REDACTED_WEBHOOK ? "" : c.team.slackWebhookUrl, rev: 1 };
    checkAssignable(d, team.repos);
    ({ teams, losers } = claimRepos(applyProposal(d.teams, { kind: "create", teamId: c.teamId, team }), team, undefined));
    const fields = team.slackWebhookUrl ? ["created", "slackWebhookUrl (set)"] : ["created"];
    if (team.repos.length) fields.push(reposField(team.repos.length, 0));
    entry = { teamId: c.teamId, team: team.name, action: "create", fields };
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
      // Not repos: older proposals predate them and would clear the team's.
      patch = Object.fromEntries(PATCH_FIELDS.filter((f) => f !== "repos").map((f) => [f, c.team[f]])) as TeamPatch;
      if (c.team.slackWebhookUrl && c.team.slackWebhookUrl !== REDACTED_WEBHOOK) patch.slackWebhookUrl = c.team.slackWebhookUrl;
    }
    const next = { ...applyTeamPatch(cur, patch), rev: revOf(cur) + 1 };
    checkAssignable(d, next.repos, cur.repos);
    ({ teams, losers } = claimRepos(d.teams.map((t) => (t.id === c.teamId ? next : t)), next, cur));
    const { added, removed } = repoDiff(cur.repos, next.repos);
    const fields = c.kind === "update" ? patchFields(patch).map((f) => (f === "repos" ? reposField(added.length, removed.length) : f)) : ["all fields (older proposal)"];
    entry = { teamId: c.teamId, team: next.name, action: "update", fields };
  }
  const at = new Date().toISOString();
  const settled = settleLosers(teams, losers, at, by, proposedBy);
  const audit = [...d.audit, { at, by, ...(proposedBy ? { proposedBy } : {}), ...entry }, ...settled.audit].slice(-AUDIT_MAX);
  return { ...d, teams: settled.teams, audit };
}

/** Move one repo to `teamId` (null: no team): both teams' revs bump, one audit entry each. */
function moveRepo(d: RegistryDoc, repo: string, teamId: string | null, by: string): RegistryDoc {
  const { teams, moves } = assignRepo(d.teams, repo, teamId);
  if (!moves.length) return d;
  const at = new Date().toISOString();
  const changed = new Map(moves.map((m) => [m.teamId, m]));
  const audit: AuditEntry[] = [];
  const next = teams.map((t) => {
    const m = changed.get(t.id);
    if (!m) return t;
    audit.push({ at, by, teamId: t.id, team: t.name, action: "update", fields: [reposField(m.added.length, m.removed.length)] });
    return { ...t, rev: revOf(t) + 1 };
  });
  return { ...d, teams: next, audit: [...d.audit, ...audit].slice(-AUDIT_MAX) };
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
    async addRepos(actor: Actor, repos: string[], teamId?: string | null) {
      // Approvers can give the new repos to a team in the same write. Repos another
      // team already owns stay where they are (moving one is an explicit change).
      const assign = !!teamId && isApprover(actor.login);
      const skipped: string[] = [];
      const d = await storage.update((doc) => {
        let next: RegistryDoc = { ...doc, repos: cleanRepos([...doc.repos, ...repos]) };
        if (!assign) return next;
        if (!next.teams.some((t) => t.id === teamId)) throw new TeamConflictError(`Team "${teamId}" no longer exists`, null);
        skipped.length = 0;
        for (const r of repos) {
          const owner = ownerOf(next.teams, r);
          if (owner) {
            if (owner.id !== teamId) skipped.push(repoKey(r));
            continue;
          }
          next = moveRepo(next, r, teamId!, actor.login);
        }
        return next;
      });
      return { repos: d.repos, teams: d.teams, skipped };
    },
    async removeRepos(actor: Actor, repos: string[]) {
      if (!isApprover(actor.login)) throw new Error("Only admins (JETWALL_ADMINS) can remove shared repos. Hide them for yourself with the repo picker instead.");
      const drop = new Set(repos.map((r) => r.toLowerCase()));
      const d = await storage.update((doc) => {
        // A repo that leaves the shared list leaves its team too.
        let next: RegistryDoc = { ...doc, repos: doc.repos.filter((r) => !drop.has(r.toLowerCase())) };
        for (const r of drop) if (ownerOf(next.teams, r)) next = moveRepo(next, r, null, actor.login);
        return next;
      });
      return d.repos;
    },
    async assignRepo(actor: Actor, repo: string, teamId: string | null, baseRevs: Record<string, number>) {
      if (!isApprover(actor.login)) throw new Error("Only approvers (JETWALL_ADMINS) can save directly. Propose the change instead.");
      const d = await storage.update((doc) => {
        const k = repoKey(repo);
        if (teamId) checkAssignable(doc, [k]);
        const owner = ownerOf(doc.teams, k);
        if ((owner?.id ?? null) === teamId) return doc;
        // Both teams must be as the browser last saw them.
        for (const id of [owner?.id, teamId]) {
          if (!id) continue;
          const t = doc.teams.find((x) => x.id === id);
          if (!t) throw new TeamConflictError(`Team "${id}" no longer exists`, null);
          if (baseRevs[id] !== revOf(t)) throw new TeamConflictError(STALE_EDIT, t);
        }
        return moveRepo(doc, k, teamId, actor.login);
      });
      return d.teams;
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
