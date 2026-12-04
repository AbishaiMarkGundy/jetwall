import { connection } from "next/server";
import { resolveActor } from "@/lib/server/actor";
import { readRegistry } from "@/lib/server/registry";
import { unauthorized } from "@/lib/server/token";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

/** Shared teams + pending proposals. */
export async function GET(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  await connection();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  return Response.json(await readRegistry(actor));
}
