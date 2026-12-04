import "server-only";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Team } from "@/lib/config";
import { applyProposal, type TeamProposal } from "@/lib/teamRegistry";
import { cleanTeams, isApprover, type Backend } from "./index";

interface Store {
  version: 1;
  teams: Team[];
  proposals: TeamProposal[];
}

/** Keep a stored webhook when the browser sends back the redacted placeholder. */
export function mergeSecrets(incoming: Team, existing: Team | undefined): Team {
  return incoming.slackWebhookUrl === "(set on server)" ? { ...incoming, slackWebhookUrl: existing?.slackWebhookUrl ?? "" } : incoming;
}

let chain: Promise<unknown> = Promise.resolve();
/** Serialize writes within this process (run one replica with a file store). */
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

export function fileBackend(dir: string): Backend {
  const file = path.resolve(dir, "teams.json");

  async function load(): Promise<Store> {
    try {
      const raw = JSON.parse(await readFile(file, "utf8"));
      return { version: 1, teams: cleanTeams(raw.teams), proposals: Array.isArray(raw.proposals) ? raw.proposals : [] };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, teams: [], proposals: [] };
      throw err;
    }
  }
  async function save(s: Store) {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(s, null, 2) + "\n", "utf8");
    await rename(tmp, file); // atomic replace: a crash never leaves a half-written file
  }

  return {
    kind: "file",
    location: file,
    url: null,
    read: async () => {
      const s = await load();
      return { teams: s.teams, proposals: s.proposals };
    },
    propose: (actor, p) =>
      locked(async () => {
        const s = await load();
        applyProposal(s.teams, p); // validate now, so bad proposals fail fast
        const proposal: TeamProposal = {
          id: randomUUID(),
          kind: p.kind,
          teamId: p.teamId,
          team: mergeSecrets(p.team, s.teams.find((t) => t.id === p.teamId)),
          note: p.note,
          proposedBy: actor.login,
          proposedAt: new Date().toISOString(),
        };
        s.proposals.push(proposal);
        await save(s);
        return proposal;
      }),
    apply: (actor, p) =>
      locked(async () => {
        if (!isApprover(actor.login)) throw new Error("Only approvers (JETWALL_ADMINS) can save directly. Propose the change instead.");
        const s = await load();
        s.teams = applyProposal(s.teams, { ...p, team: mergeSecrets(p.team, s.teams.find((t) => t.id === p.teamId)) });
        await save(s);
      }),
    decide: (actor, id, decision) =>
      locked(async () => {
        if (!isApprover(actor.login)) throw new Error("Only approvers (JETWALL_ADMINS) can approve or reject proposals.");
        const s = await load();
        const p = s.proposals.find((x) => x.id === id);
        if (!p) throw new Error("Proposal not found (already decided?)");
        if (decision === "approve") s.teams = applyProposal(s.teams, p);
        s.proposals = s.proposals.filter((x) => x.id !== id);
        await save(s);
      }),
  };
}
