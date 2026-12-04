import { connection } from "next/server";

// Liveness / readiness probe for Kubernetes and Docker. No external calls.
export async function GET() {
  await connection();
  return Response.json({ ok: true, uptime: Math.round(process.uptime()) });
}
