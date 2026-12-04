import { parseTeam } from "@/lib/config";
import { resolveActor } from "@/lib/server/actor";
import { readRegistry, registryBackend } from "@/lib/server/registry";
import { errorResponse, unauthorized } from "@/lib/server/token";

/** Propose a team change: { kind, team, note?, apply? }. `apply` saves directly (approvers, file store). */
export async function POST(req: Request) {
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json({ error: "No shared team store is configured (JETWALL_CONFIG_REPO or JETWALL_DATA_DIR)." }, { status: 409 });
  const body = await req.json().catch(() => ({}));
  const kind = body.kind;
  const team = parseTeam(body.team);
  if (!["create", "update", "delete"].includes(kind) || !team) return Response.json({ error: "Expected { kind: create|update|delete, team }" }, { status: 400 });
  if (!team.name.trim()) return Response.json({ error: "A team needs a name" }, { status: 400 });
  const p = { kind, teamId: team.id, team, note: String(body.note ?? "").slice(0, 2000) };
  try {
    if (body.apply) {
      if (!backend.apply) return Response.json({ error: "This store only accepts proposals (merge the PR to apply)" }, { status: 409 });
      await backend.apply(actor, p);
      return Response.json({ applied: true, registry: await readRegistry(actor) });
    }
    const proposal = await backend.propose(actor, p);
    return Response.json({ proposal, registry: await readRegistry(actor) });
  } catch (err) {
    return errorResponse(err, 422);
  }
}
