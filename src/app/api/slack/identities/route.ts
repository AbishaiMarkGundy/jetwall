import { connection } from "next/server";
import { resolveActor } from "@/lib/server/actor";
import { isApprover, registryBackend, type Actor } from "@/lib/server/registry";
import { crossSiteResponse, isCrossSite } from "@/lib/server/sameOrigin";
import { errorResponse, unauthorized } from "@/lib/server/token";
import type { Team } from "@/lib/config";
import {
  applyIdentityChange,
  EMPTY_IDENTITIES,
  IdentityError,
  importIdentities,
  isWorkspaceKey,
  parseIdentityChange,
  teammatesOf,
  type SlackIdentities,
} from "@/lib/slackIdentity";
import type { SlackIdentitiesPayload } from "@/lib/slackIdentityApi";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";
import { serverBotWorkspace } from "@/lib/slack/workspace";

async function payload(s: SlackIdentities, teams: Team[], actor: Actor, backend: SlackIdentitiesPayload["backend"]): Promise<SlackIdentitiesPayload> {
  const approver = isApprover(actor.login);
  const identities: SlackIdentitiesPayload["identities"] = {};
  for (const [login, byWs] of Object.entries(s.members)) {
    identities[login] = Object.fromEntries(
      Object.entries(byWs).map(([ws, v]) => [ws, { slackId: v.slackId, ...(v.handle ? { handle: v.handle } : {}), updatedAt: v.updatedAt, ...(v.source === "directory" ? { source: "directory" as const } : {}), ...(approver ? { updatedBy: v.updatedBy } : {}) }]),
    );
  }
  const ws = await serverBotWorkspace();
  return {
    identities,
    serverWorkspace: ws ? { id: ws.id, name: ws.name } : null,
    primaryTeams: s.primaryTeams,
    rev: s.rev,
    login: actor.login,
    canEdit: { approver, logins: [...teammatesOf(actor.login, teams)] },
    backend,
  };
}

/** Everyone's Slack member ID (signed-in users only). No GitHub or Slack calls. */
export async function GET(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  await connection();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json(await payload(EMPTY_IDENTITIES, [], actor, "none"));
  try {
    const { identities, teams } = await backend.readIdentities();
    return Response.json(await payload(identities, teams, actor, backend.kind));
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 *   { login, slackId?, handle?, workspaceId?, baseRev }   set or change (handle "" clears it)
 *   { login, remove: true, baseRev }        remove
 *   { import: [{ login, slackId, handle? }], baseRev }   a browser's local map, in one revision
 * 400 bad input, 403 not allowed, 409 stale baseRev (with the current map).
 */
export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  if (isCrossSite(req)) return crossSiteResponse();
  const actor = await resolveActor(req);
  if (!actor) return unauthorized();
  const backend = registryBackend();
  if (!backend) return Response.json({ error: "No shared store is configured (JETWALL_TEAM_STORE=none): Slack IDs stay in this browser's settings." }, { status: 409 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const who = { login: actor.login, approver: isApprover(actor.login) };
  const now = new Date().toISOString();

  try {
    if (Array.isArray(body.import)) {
      if (!Number.isInteger(body.baseRev)) return Response.json({ error: "Expected baseRev. Reload and try again." }, { status: 400 });
      let result: { imported: string[]; rejected: { login: string; reason: string }[] } = { imported: [], rejected: [] };
      let teams: Team[] = [];
      const next = await backend.updateIdentities((cur, t) => {
        teams = t;
        const ws = isWorkspaceKey(body.workspaceId) ? body.workspaceId : undefined;
        const r = importIdentities(cur, body.import as never[], body.baseRev as number, who, t, now, ws);
        result = { imported: r.imported, rejected: r.rejected };
        return r.next;
      });
      return Response.json({ ...(await payload(next, teams, actor, backend.kind)), ...result });
    }
    const change = parseIdentityChange(body);
    if ("error" in change) return Response.json({ error: change.error }, { status: 400 });
    let teams: Team[] = [];
    const next = await backend.updateIdentities((cur, t) => {
      teams = t;
      return applyIdentityChange(cur, change, who, t, now);
    });
    return Response.json(await payload(next, teams, actor, backend.kind));
  } catch (err) {
    if (err instanceof IdentityError) {
      if (err.status !== 409) return Response.json({ error: err.message }, { status: err.status });
      const { identities, teams } = await backend.readIdentities();
      return Response.json({ error: err.message, conflict: await payload(identities, teams, actor, backend.kind) }, { status: 409 });
    }
    return errorResponse(err, 422);
  }
}
