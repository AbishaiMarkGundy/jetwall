import { resolveActor } from "@/lib/server/actor";
import { crossSiteResponse, isCrossSite } from "@/lib/server/sameOrigin";
import { readRegistry, redactTeam, registryBackend } from "@/lib/server/registry";
import { TeamConflictError } from "@/lib/server/registry/store";
import { errorResponse, unauthorized } from "@/lib/server/token";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

/** Approve or reject a proposal: { decision: "approve" | "reject" }. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (DEMO_ONLY) return demoOnlyResponse();
  if (isCrossSite(req)) return crossSiteResponse();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json({ error: "No shared team store is configured" }, { status: 409 });
  const { id } = await params;
  const { decision } = await req.json().catch(() => ({}));
  if (decision !== "approve" && decision !== "reject") return Response.json({ error: "Expected { decision: approve|reject }" }, { status: 400 });
  try {
    await backend.decide(actor, id, decision);
    return Response.json({ ok: true, registry: await readRegistry(actor) });
  } catch (err) {
    if (err instanceof TeamConflictError) {
      return Response.json({ error: err.message, conflict: { current: err.current ? redactTeam(err.current) : null } }, { status: 409 });
    }
    return errorResponse(err, 422);
  }
}
