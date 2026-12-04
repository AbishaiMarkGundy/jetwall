import { resolveActor } from "@/lib/server/actor";
import { parseIncomingTeam } from "@/lib/teamRegistry";
import { readRegistry, registryBackend } from "@/lib/server/registry";
import { errorResponse, unauthorized } from "@/lib/server/token";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

/** Propose a team change: { kind, team, note?, apply? }. `apply` saves directly (approvers, file store). */
export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json({ error: "No shared team store is configured (JETWALL_TEAM_STORE=none)." }, { status: 409 });
  const body = await req.json().catch(() => ({}));
  const kind = body.kind;
  const team = parseIncomingTeam(body.team);
  if (!["create", "update", "delete"].includes(kind) || !team) return Response.json({ error: "Expected { kind: create|update|delete, team }" }, { status: 400 });
  if (!team.name.trim()) return Response.json({ error: "A team needs a name" }, { status: 400 });
  const p = { kind, teamId: team.id, team, note: String(body.note ?? "").slice(0, 2000) };
  try {
    if (body.apply) {
      await backend.apply(actor, p);
      return Response.json({ applied: true, registry: await readRegistry(actor) });
    }
    const proposal = await backend.propose(actor, p);
    return Response.json({ proposal, registry: await readRegistry(actor) });
  } catch (err) {
    return errorResponse(err, 422);
  }
}
