import "server-only";
import type { Team } from "@/lib/config";
import { applyProposal, type ProposalKind, type TeamProposal } from "@/lib/teamRegistry";
import { cleanTeams, type Actor, type Backend } from "./index";

const API = "https://api.github.com";
const BRANCH_PREFIX = "jetwall/team-";
const MARK = "jetwall-proposal";

async function gh<T>(token: string, method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  if (res.status === 204) return undefined as T;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`GitHub ${method} ${url.split("?")[0]}: ${json.message ?? res.status}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return json as T;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const unb64 = (s: string) => Buffer.from(s, "base64").toString("utf8");

/** Secrets never go into the repo; team webhooks belong in the server env. */
const forRepo = (teams: Team[]) => teams.map((t) => ({ ...t, slackWebhookUrl: "" }));
const fileBody = (teams: Team[]) => JSON.stringify({ version: 1, teams: forRepo(teams) }, null, 2) + "\n";

function encodeProposal(p: Omit<TeamProposal, "url" | "number" | "id">) {
  return [
    `Proposed by @${p.proposedBy} via jetwall.`,
    p.note ? `\n> ${p.note.replace(/\n/g, "\n> ")}` : "",
    `\nMerging this PR applies the change. Close it to reject.`,
    `\n<!-- ${MARK}\n${JSON.stringify({ kind: p.kind, teamId: p.teamId, team: { ...p.team, slackWebhookUrl: "" }, note: p.note, proposedBy: p.proposedBy, proposedAt: p.proposedAt })}\n-->`,
  ].join("\n");
}

interface GhPull {
  number: number;
  html_url: string;
  body: string | null;
  created_at: string;
  state: string;
  user: { login: string } | null;
  head: { ref: string; sha: string };
}

function decodeProposal(pr: GhPull): TeamProposal | null {
  const m = pr.body?.match(new RegExp(`<!-- ${MARK}\\n([\\s\\S]*?)\\n-->`));
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    const [team] = cleanTeams([j.team]);
    if (!team || !["create", "update", "delete"].includes(j.kind)) return null;
    return {
      id: String(pr.number), number: pr.number, url: pr.html_url,
      kind: j.kind as ProposalKind, teamId: String(j.teamId), team, note: String(j.note ?? ""),
      proposedBy: String(j.proposedBy ?? pr.user?.login ?? "unknown"), proposedAt: String(j.proposedAt ?? pr.created_at),
    };
  } catch {
    return null;
  }
}

export function githubBackend(repo: string, filePath: string, branchEnv: string | null): Backend {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`JETWALL_CONFIG_REPO must be owner/repo, got "${repo}"`);
  const serverToken = () => process.env.GITHUB_TOKEN || null;
  const readToken = (a: Actor | null) => serverToken() ?? a?.token ?? null;

  let branch: string | null = branchEnv;
  async function baseBranch(token: string) {
    if (!branch) branch = (await gh<{ default_branch: string }>(token, "GET", `/repos/${repo}`)).default_branch;
    return branch;
  }
  async function readFileAt(token: string, ref: string): Promise<{ teams: Team[]; sha: string | null }> {
    try {
      const f = await gh<{ content: string; sha: string }>(token, "GET", `/repos/${repo}/contents/${filePath}?ref=${encodeURIComponent(ref)}`);
      return { teams: cleanTeams(JSON.parse(unb64(f.content)).teams), sha: f.sha };
    } catch (err) {
      if ((err as { status?: number }).status === 404) return { teams: [], sha: null };
      throw err;
    }
  }

  // Shared cache only for reads made with the server's own token.
  let cache: { at: number; teams: Team[]; proposals: TeamProposal[] } | null = null;
  const TTL = 20_000;

  return {
    kind: "github",
    location: `${repo}:${filePath}`,
    url: `https://github.com/${repo}/blob/${branchEnv ?? "HEAD"}/${filePath}`,

    async read(actor) {
      const token = readToken(actor);
      if (!token) throw new Error("No GitHub token to read the team registry (set GITHUB_TOKEN or sign in)");
      const shared = token === serverToken();
      if (shared && cache && Date.now() - cache.at < TTL) return cache;
      const ref = await baseBranch(token);
      const [{ teams }, prs] = await Promise.all([
        readFileAt(token, ref),
        gh<GhPull[]>(token, "GET", `/repos/${repo}/pulls?state=open&per_page=100`),
      ]);
      const proposals = prs
        .filter((p) => p.head.ref.startsWith(BRANCH_PREFIX))
        .map(decodeProposal)
        .filter((p): p is TeamProposal => p !== null);
      const out = { at: Date.now(), teams, proposals };
      if (shared) cache = out;
      return out;
    },

    async propose(actor, p) {
      // Prefer the server token (a bot) so proposers don't need write access to the config repo.
      const token = serverToken() ?? actor.token;
      if (!token) throw new Error("No GitHub token to open a proposal PR");
      const base = await baseBranch(token);
      const current = await readFileAt(token, base);
      const next = applyProposal(current.teams, p);
      const ref = await gh<{ object: { sha: string } }>(token, "GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(base)}`);
      const head = `${BRANCH_PREFIX}${p.teamId}-${Date.now().toString(36)}`;
      await gh(token, "POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${head}`, sha: ref.object.sha });
      const verb = { create: "Add", update: "Update", delete: "Remove" }[p.kind];
      await gh(token, "PUT", `/repos/${repo}/contents/${filePath}`, {
        message: `jetwall: ${verb.toLowerCase()} team ${p.team.name}\n\nProposed by @${actor.login}`,
        content: b64(fileBody(next)),
        branch: head,
        ...(current.sha ? { sha: current.sha } : {}),
      });
      const proposedAt = new Date().toISOString();
      const pr = await gh<{ number: number; html_url: string }>(token, "POST", `/repos/${repo}/pulls`, {
        title: `jetwall: ${verb} team "${p.team.name}"`,
        head,
        base,
        body: encodeProposal({ ...p, proposedBy: actor.login, proposedAt }),
      });
      cache = null;
      return { ...p, id: String(pr.number), number: pr.number, url: pr.html_url, proposedBy: actor.login, proposedAt };
    },

    async decide(actor, id, decision) {
      // Approve/reject act with the *user's* token, so GitHub enforces who may merge
      // (repo permissions, branch protection, CODEOWNERS).
      const token = actor.token ?? serverToken();
      if (!token) throw new Error("Sign in with GitHub to review proposals");
      const pr = await gh<GhPull>(token, "GET", `/repos/${repo}/pulls/${encodeURIComponent(id)}`);
      if (pr.state !== "open") throw new Error("This proposal is already closed");
      if (decision === "approve") {
        const proposal = decodeProposal(pr);
        if (!proposal) throw new Error("PR is not a jetwall proposal");
        // Re-apply onto the latest base so concurrent proposals never conflict.
        const base = await baseBranch(token);
        const latest = await readFileAt(token, base);
        const onHead = await readFileAt(token, pr.head.ref);
        const next = applyProposal(latest.teams, proposal);
        if (fileBody(next) !== fileBody(onHead.teams)) {
          await gh(token, "PUT", `/repos/${repo}/pulls/${pr.number}/update-branch`, {}).catch(() => {});
          const refreshed = await readFileAt(token, pr.head.ref);
          await gh(token, "PUT", `/repos/${repo}/contents/${filePath}`, {
            message: `jetwall: rebase team change onto ${base}`,
            content: b64(fileBody(next)),
            branch: pr.head.ref,
            ...(refreshed.sha ? { sha: refreshed.sha } : {}),
          });
        }
        await gh(token, "PUT", `/repos/${repo}/pulls/${pr.number}/merge`, { merge_method: "squash" });
      } else {
        await gh(token, "PATCH", `/repos/${repo}/pulls/${pr.number}`, { state: "closed" });
      }
      await gh(token, "DELETE", `/repos/${repo}/git/refs/heads/${encodeURIComponent(pr.head.ref)}`).catch(() => {});
      cache = null;
    },
  };
}
