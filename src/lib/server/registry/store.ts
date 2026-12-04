import "server-only";
import { randomUUID } from "node:crypto";
import type { Team } from "@/lib/config";
import { applyProposal, REDACTED_WEBHOOK, type ProposalKind, type TeamProposal } from "@/lib/teamRegistry";
import { cleanTeams, isApprover, type Actor, type Backend } from "./index";

export interface RegistryDoc {
  version: 1;
  teams: Team[];
  proposals: TeamProposal[];
  /** The instance's shared repo list: onboarded once, visible to everyone who can see each repo. */
  repos: string[];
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

export const EMPTY_DOC: RegistryDoc = { version: 1, teams: [], proposals: [], repos: [] };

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
  };
}

/** Keep a stored webhook when the browser sends back the redacted placeholder. */
export function mergeSecrets(incoming: Team, existing: Team | undefined): Team {
  return incoming.slackWebhookUrl === REDACTED_WEBHOOK ? { ...incoming, slackWebhookUrl: existing?.slackWebhookUrl ?? "" } : incoming;
}

type Change = { kind: ProposalKind; teamId: string; team: Team; note: string };

/** Proposal / approval rules, independent of where the document is stored. */
export function docBackend(storage: DocStorage): Backend {
  return {
    kind: storage.kind,
    location: storage.location,
    read: async () => {
      const d = await storage.read();
      return { teams: d.teams, proposals: d.proposals, repos: d.repos };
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
    async propose(actor: Actor, p: Change) {
      let created: TeamProposal | null = null;
      await storage.update((d) => {
        applyProposal(d.teams, p); // validate against the current teams
        created = {
          id: randomUUID(),
          kind: p.kind,
          teamId: p.teamId,
          team: mergeSecrets(p.team, d.teams.find((t) => t.id === p.teamId)),
          note: p.note,
          proposedBy: actor.login,
          proposedAt: new Date().toISOString(),
        };
        return { ...d, proposals: [...d.proposals, created] };
      });
      return created!;
    },
    async apply(actor: Actor, p: Change) {
      if (!isApprover(actor.login)) throw new Error("Only approvers (JETWALL_ADMINS) can save directly. Propose the change instead.");
      await storage.update((d) => ({ ...d, teams: applyProposal(d.teams, { ...p, team: mergeSecrets(p.team, d.teams.find((t) => t.id === p.teamId)) }) }));
    },
    async decide(actor: Actor, id: string, decision: "approve" | "reject") {
      if (!isApprover(actor.login)) throw new Error("Only approvers (JETWALL_ADMINS) can approve or reject proposals.");
      await storage.update((d) => {
        const p = d.proposals.find((x) => x.id === id);
        if (!p) throw new Error("Proposal not found (already decided?)");
        return {
          ...d,
          teams: decision === "approve" ? applyProposal(d.teams, p) : d.teams,
          proposals: d.proposals.filter((x) => x.id !== id),
        };
      });
    },
  };
}
