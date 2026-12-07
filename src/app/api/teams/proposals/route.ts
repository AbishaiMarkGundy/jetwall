import { resolveActor } from "@/lib/server/actor";
import { crossSiteResponse, isCrossSite } from "@/lib/server/sameOrigin";
import { channelError, isEmptyPatch, parseIncomingTeam, parseTeamPatch } from "@/lib/teamRegistry";
import { readRegistry, redactProposal, redactTeam, registryBackend } from "@/lib/server/registry";
import { TeamConflictError, type Change } from "@/lib/server/registry/store";
import { errorResponse, unauthorized } from "@/lib/server/token";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

const revOk = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

/** A change from the browser, validated. Updates are partial (`patch`); updates and deletes name their `baseRev`. */
function parseChange(body: Record<string, unknown>): Change | { error: string } {
  const note = String(body.note ?? "").slice(0, 2000);
  const teamId = typeof body.teamId === "string" ? body.teamId.slice(0, 60) : "";
  if (body.kind === "create") {
    const team = parseIncomingTeam(body.team);
    if (!team || !team.name.trim()) return { error: "A team needs a name" };
    const bad = channelError(team.slackChannel);
    if (bad) return { error: bad };
    return { kind: "create", teamId: team.id, team, note };
  }
  if (body.kind !== "update" && body.kind !== "delete") return { error: "Expected { kind: create|update|delete }" };
  if (!teamId) return { error: "Expected a teamId" };
  if (!revOk(body.baseRev)) return { error: "Expected the team's baseRev. Reload Settings and try again." };
  if (body.kind === "delete") return { kind: "delete", teamId, baseRev: body.baseRev, note };
  const parsed = parseTeamPatch(body.patch);
  if ("error" in parsed) return parsed;
  if (isEmptyPatch(parsed.patch)) return { error: "Nothing changed" };
  return { kind: "update", teamId, baseRev: body.baseRev, patch: parsed.patch, note };
}

/**
 * Propose or save a team change:
 *   { kind: "create", team, note?, apply? }
 *   { kind: "update", teamId, baseRev, patch, note?, apply? }   (only the fields changed)
 *   { kind: "delete", teamId, baseRev, note?, apply? }
 * `apply` saves directly (approvers). A stale `baseRev` gets 409 with the current team.
 */
export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  if (isCrossSite(req)) return crossSiteResponse();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json({ error: "No shared team store is configured (JETWALL_TEAM_STORE=none)." }, { status: 409 });
  const body = await req.json().catch(() => ({}));
  const change = parseChange(body && typeof body === "object" ? body : {});
  if ("error" in change) return Response.json({ error: change.error }, { status: 400 });
  try {
    if (body.apply) {
      await backend.apply(actor, change);
      return Response.json({ applied: true, registry: await readRegistry(actor) });
    }
    const proposal = await backend.propose(actor, change);
    // Secrets (a new webhook URL or Slack app token) never go back to the browser.
    return Response.json({ proposal: redactProposal(proposal), registry: await readRegistry(actor) });
  } catch (err) {
    if (err instanceof TeamConflictError) {
      return Response.json({ error: err.message, conflict: { current: err.current ? redactTeam(err.current) : null } }, { status: 409 });
    }
    return errorResponse(err, 422);
  }
}
