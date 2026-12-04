import { createGitHubClient, runQueueAction, type MergeMethod, type QueueAction } from "@/lib/github/fetchers";
import { errorResponse, resolveGitHubToken, unauthorized } from "@/lib/server/token";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

const ACTIONS = new Set<QueueAction>(["enqueue", "dequeue", "merge", "ready_for_review", "convert_to_draft"]);
const METHODS = new Set<MergeMethod>(["SQUASH", "MERGE", "REBASE"]);

export async function POST(req: Request) {
  if (DEMO_ONLY) return demoOnlyResponse();
  const { token } = await resolveGitHubToken(req);
  if (!token) return unauthorized();
  const body = await req.json().catch(() => ({}));
  if (!ACTIONS.has(body.action) || typeof body.pullRequestId !== "string" || !body.pullRequestId) {
    return Response.json({ error: "Expected { action: enqueue|dequeue|merge|ready_for_review|convert_to_draft, pullRequestId }" }, { status: 400 });
  }
  const method: MergeMethod = METHODS.has(body.mergeMethod) ? body.mergeMethod : "SQUASH";
  try {
    const result = await runQueueAction(createGitHubClient(token), body.action, body.pullRequestId, method);
    return Response.json({ ok: true, result });
  } catch (err) {
    return errorResponse(err, 422);
  }
}
