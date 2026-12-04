import { connection } from "next/server";
import { resolveActor } from "@/lib/server/actor";
import { isApprover, registryBackend, type Actor } from "@/lib/server/registry";
import { lookupPulls, notifyBump } from "@/lib/server/mergeRank";
import { crossSiteResponse, isCrossSite } from "@/lib/server/sameOrigin";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";
import { applyRankChange, EMPTY_PRIORITIES, parseRankChange, prunePriorities, RankError, type Priorities, type RankChange } from "@/lib/mergeRank";
import type { MergeRankPayload } from "@/lib/mergeRankApi";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

function payload(p: Priorities, actor: Actor, backend: MergeRankPayload["backend"]): MergeRankPayload {
  return { priorities: p.items, recent: p.recent, rev: p.rev, canManage: isApprover(actor.login), login: actor.login, backend };
}

/** The prioritized PRs. No GitHub calls: the page ranks with the PRs it already has. */
export async function GET(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  await connection();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json(payload(EMPTY_PRIORITIES, actor, "none"));
  try {
    return Response.json(payload(await backend.readPriorities(), actor, backend.kind));
  } catch (err) {
    return errorResponse(err);
  }
}

const bad = (error: string, status = 400) => Response.json({ error }, { status });

/**
 *   { action: "bump", prId, repo, number, title, reason, placement: { top: true } | { above: prId }, baseRev }
 *   { action: "move-down" | "remove", prId, reason, baseRev }
 *   { action: "prune", prIds }   (drops prioritized PRs GitHub reports merged or closed)
 * 400 bad input, 403 not allowed, 409 stale baseRev (with the current list).
 */
export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  if (isCrossSite(req)) return crossSiteResponse();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const backend = registryBackend();
  if (!backend) return bad("No shared store is configured (JETWALL_TEAM_STORE=none), so there's nowhere to keep a shared order.", 409);
  const body = await req.json().catch(() => ({}));
  const now = new Date().toISOString();

  try {
    if (body?.action === "prune") {
      const ids = Array.isArray(body.prIds) ? body.prIds.filter((x: unknown): x is string => typeof x === "string" && !!x).slice(0, 100) : [];
      const listed = new Set((await backend.readPriorities()).items.map((i) => i.prId));
      const check = ids.filter((id: string) => listed.has(id));
      if (!check.length) return Response.json(payload(await backend.readPriorities(), actor, backend.kind));
      const { token } = await resolveGitHubToken(req);
      if (!token) return unauthorized();
      const finished = (await lookupPulls(token, check)).flatMap((s) => (s.state === "OPEN" ? [] : [{ prId: s.id, state: s.state }]));
      const p = await backend.updatePriorities((cur) => prunePriorities(cur, finished, actor.login, now));
      return Response.json(payload(p, actor, backend.kind));
    }

    const parsed = parseRankChange(body);
    if ("error" in parsed) return bad(parsed.error);
    let change: RankChange = parsed;
    if (parsed.action === "bump") {
      const { repos } = await backend.read(actor);
      if (!repos.some((r) => r.toLowerCase() === parsed.repo.toLowerCase())) return bad(`${parsed.repo} isn't in the shared repo list`);
      const { token } = await resolveGitHubToken(req);
      if (!token) return unauthorized();
      // The author decides who may later move it down: take it (and the title) from GitHub.
      const [pr] = await lookupPulls(token, [parsed.prId]);
      if (!pr) return bad("GitHub doesn't know that PR, or this account can't see it");
      if (pr.repo.toLowerCase() !== parsed.repo.toLowerCase() || pr.number !== parsed.number) return bad("That PR id doesn't match the repo and number");
      if (pr.state !== "OPEN") return bad(`${pr.repo}#${pr.number} is already ${pr.state.toLowerCase()}`);
      if (pr.queuePosition !== null) return bad(`${pr.repo}#${pr.number} is already in GitHub's merge queue (#${pr.queuePosition}). GitHub decides that order.`);
      change = { ...parsed, repo: pr.repo, title: pr.title, author: pr.author };
    }

    const approver = isApprover(actor.login);
    const p = await backend.updatePriorities((cur) => applyRankChange(cur, change, { login: actor.login, approver }, now));
    if (change.action === "bump") {
      const idx = p.items.findIndex((i) => i.prId === change.prId);
      if (idx >= 0) void notifyBump(p.items[idx], idx + 1).catch((err) => console.error("[jetwall] prioritized message failed:", err));
    }
    return Response.json(payload(p, actor, backend.kind));
  } catch (err) {
    if (err instanceof RankError) {
      if (err.status !== 409) return bad(err.message, err.status);
      const current = await backend.readPriorities();
      return Response.json({ error: err.message, conflict: payload(current, actor, backend.kind) }, { status: 409 });
    }
    return errorResponse(err, 422);
  }
}
