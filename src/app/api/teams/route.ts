import { connection } from "next/server";
import { resolveActor } from "@/lib/server/actor";
import { readRegistry } from "@/lib/server/registry";
import { unauthorized } from "@/lib/server/token";

/** Shared teams + pending proposals. */
export async function GET(req: Request) {
  await connection();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  return Response.json(await readRegistry(actor));
}
