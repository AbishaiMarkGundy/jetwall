import "server-only";
import { applyRankChange, RankError, type Priorities, type RankChange } from "@/lib/mergeRank";
import { lookupPulls, notifyBump } from "./mergeRank";
import { isApprover, registryBackend, type Actor } from "./registry";

/**
 * Move a PR up the shared priority list (the merge-rank API and the MCP `prioritize_pr`
 * tool): the repo must be in the shared list, and GitHub must say the PR is open and
 * not already in its merge queue. Author and title come from GitHub. Throws RankError
 * (400 bad input, 403 not allowed, 409 stale baseRev); announces the bump in Slack.
 */
export async function bumpPriority(actor: Actor, token: string, change: Extract<RankChange, { action: "bump" }>, now = new Date().toISOString()): Promise<Priorities> {
  const backend = registryBackend();
  if (!backend) throw new RankError("No shared store is configured (JETWALL_TEAM_STORE=none), so there's nowhere to keep a shared order.", 409);
  const { repos } = await backend.read(actor);
  if (!repos.some((r) => r.toLowerCase() === change.repo.toLowerCase())) throw new RankError(`${change.repo} isn't in the shared repo list`, 400);
  // The author decides who may later move it down: take it (and the title) from GitHub.
  const [pr] = await lookupPulls(token, [change.prId]);
  if (!pr) throw new RankError("GitHub doesn't know that PR, or this account can't see it", 400);
  if (pr.repo.toLowerCase() !== change.repo.toLowerCase() || pr.number !== change.number) throw new RankError("That PR id doesn't match the repo and number", 400);
  if (pr.state !== "OPEN") throw new RankError(`${pr.repo}#${pr.number} is already ${pr.state.toLowerCase()}`, 400);
  if (pr.queuePosition !== null) throw new RankError(`${pr.repo}#${pr.number} is already in GitHub's merge queue (#${pr.queuePosition}). GitHub decides that order.`, 400);
  const full: RankChange = { ...change, repo: pr.repo, title: pr.title, author: pr.author };
  const p = await backend.updatePriorities((cur) => applyRankChange(cur, full, { login: actor.login, approver: isApprover(actor.login) }, now));
  const idx = p.items.findIndex((i) => i.prId === change.prId);
  if (idx >= 0) void notifyBump(p.items[idx], idx + 1).catch((err) => console.error("[jetwall] prioritized message failed:", err));
  return p;
}
