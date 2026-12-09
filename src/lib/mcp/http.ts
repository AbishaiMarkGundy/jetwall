import "server-only";
import { handleBody, RPC } from "./protocol";
import { TOOLS, type McpContext } from "./tools";
import { identifyCaller, rateLimited, resetBearerState } from "@/lib/server/bearer";
import { crossSiteResponse, isCrossSite } from "@/lib/server/sameOrigin";
import { redactTokens } from "@/lib/slack/workspace";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";

const VERSION = "0.1.1";
const INSTRUCTIONS =
  "Jetwall tracks the team's open pull requests, review nudges and merge priorities. For \"what should I do next?\" call my_action_items. Read with list_pull_requests, get_pull_request, get_merge_queue and team_digest. " +
  "Before send_nudge, call preview_nudge and show the user the message and who gets tagged; send only when they agree (confirm: true). prioritize_pr needs a reason everyone will see.";

/** Tests: forget verified tokens and rate-limit windows. */
export function resetMcpState() {
  resetBearerState();
}

const disabled = () => DEMO_ONLY || process.env.JETWALL_MCP?.trim().toLowerCase() === "false";
const notFound = () => (DEMO_ONLY ? demoOnlyResponse() : Response.json({ error: "The MCP endpoint is turned off on this instance (JETWALL_MCP=false)." }, { status: 404 }));

/** No secret ever leaves in a tool result: Slack tokens, webhook URLs, GitHub tokens. */
export function scrub(text: string): string {
  return redactTokens(text)
    .replace(/https:\/\/hooks\.slack\.com\/[^\s"')]+/g, "[slack webhook]")
    .replace(/\bgh[opsu]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[github token]");
}

function unauthorized(message: string) {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message } },
    { status: 401, headers: { "www-authenticate": `Bearer realm="jetwall", error="invalid_token", error_description="${message.replace(/"/g, "'")}"` } },
  );
}

async function identify(req: Request): Promise<McpContext | Response> {
  const who = await identifyCaller(req);
  return who.ok ? who.caller : unauthorized(who.message);
}

export async function mcpPost(req: Request): Promise<Response> {
  if (disabled()) return notFound();
  // A browser page on another site must not drive this with someone's cookie (DNS rebinding / CSRF).
  if (isCrossSite(req)) return crossSiteResponse();
  const who = await identify(req);
  if (who instanceof Response) return who;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: RPC.PARSE, message: "Parse error: expected JSON" } }, { status: 400 });
  }
  const out = await handleBody(body, {
    tools: TOOLS,
    ctx: who,
    server: { name: "jetwall", title: "Jetwall", version: VERSION, instructions: INSTRUCTIONS },
    scrub,
    beforeCall: () => rateLimited(who.login),
  });
  if (out === null) return new Response(null, { status: 202 });
  return Response.json(out);
}

/** GET (no SSE stream) and DELETE (no sessions): 405, as the spec allows for stateless servers. */
export const mcpNotAllowed = async (): Promise<Response> => (disabled() ? notFound() : new Response(null, { status: 405, headers: { allow: "POST" } }));
