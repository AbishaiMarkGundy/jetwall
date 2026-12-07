import { connection } from "next/server";
import { resolveActor } from "@/lib/server/actor";
import { isApprover, registryBackend } from "@/lib/server/registry";
import { TeamForbiddenError } from "@/lib/server/registry/store";
import { crossSiteResponse, isCrossSite } from "@/lib/server/sameOrigin";
import { currentStaleSchedule } from "@/lib/server/staleSchedule";
import { errorResponse, unauthorized } from "@/lib/server/token";
import { nextRuns, parseStaleSchedule, type StaleSchedulePayload } from "@/lib/staleSchedule";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

// When the daily stale-PR review reminder goes out, for the whole instance. Anyone
// signed in can see it; approvers (JETWALL_ADMINS) can change it. Stored in the shared
// team store, where the scheduled job (`schedule=saved`) reads it.

async function payload(login: string): Promise<StaleSchedulePayload> {
  const { schedule, source } = await currentStaleSchedule();
  const backend = registryBackend();
  return { schedule, source, next: nextRuns(schedule), canEdit: !!backend && isApprover(login), backend: backend?.kind ?? "none" };
}

export async function GET(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  await connection();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  try {
    return Response.json(await payload(actor.login));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PUT(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  if (isCrossSite(req)) return crossSiteResponse();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json({ error: "No shared store is configured (JETWALL_TEAM_STORE=none). Set JETWALL_STALE_CRON and JETWALL_TIME_ZONE instead." }, { status: 409 });
  const parsed = parseStaleSchedule(await req.json().catch(() => null));
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
  try {
    await backend.setStaleSchedule(actor, parsed.schedule);
    return Response.json(await payload(actor.login));
  } catch (err) {
    if (err instanceof TeamForbiddenError) return Response.json({ error: err.message }, { status: 403 });
    return errorResponse(err);
  }
}
