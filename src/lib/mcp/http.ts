import "server-only";
import { createHash } from "node:crypto";
import { handleBody, RPC } from "./protocol";
import { TOOLS, type McpContext } from "./tools";
import { verifyGitHubToken } from "@/lib/server/githubToken";
import { crossSiteResponse, isCrossSite } from "@/lib/server/sameOrigin";
import { authConfigured } from "@/lib/server/session";
import { resolveGitHubToken } from "@/lib/server/token";
import { redactTokens } from "@/lib/slack/workspace";
import { DEMO_ONLY, demoOnlyResponse } from "@/lib/demoOnly";
import { withBase } from "@/lib/basePath";

const VERSION = "0.1.1";
const INSTRUCTIONS =
  "Jetwall tracks the team's open pull requests, review nudges and merge priorities. Read with list_pull_requests, get_pull_request, get_merge_queue and team_digest. " +
  "Before send_nudge, call preview_nudge and show the user the message and who gets tagged; send only when they agree (confirm: true). prioritize_pr needs a reason everyone will see.";

const VERIFY_TTL_MS = 10 * 60_000;
const verified = new Map<string, { at: number; login: string }>();
const RATE_PER_MIN = 60;
const calls = new Map<string, number[]>();

/** Tests: forget verified tokens and rate-limit windows. */
export function resetMcpState() {
  verified.clear();
  calls.clear();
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
  const appUrl = new URL(withBase("/"), req.url).toString().replace(/\/$/, "");
  const auth = req.headers.get("authorization");
  if (auth && /^bearer\s+/i.test(auth)) {
    const raw = auth.replace(/^bearer\s+/i, "").trim();
    const key = createHash("sha256").update(raw).digest("hex");
    const hit = verified.get(key);
    if (hit && Date.now() - hit.at < VERIFY_TTL_MS) return { login: hit.login, token: raw, source: "bearer", appUrl };
    const check = await verifyGitHubToken(raw);
    if (!check.ok) {
      const why = {
        malformed: "That isn't a GitHub token. Use Authorization: Bearer $(gh auth token).",
        invalid: "GitHub didn't accept that token.",
        missing_scopes: `The GitHub token is missing scopes: ${check.missing?.join(", ")}.`,
        unavailable: "Couldn't reach GitHub to check the token. Try again.",
      }[check.reason];
      return unauthorized(why);
    }
    if (verified.size > 1000) verified.clear();
    verified.set(key, { at: Date.now(), login: check.login });
    return { login: check.login, token: raw, source: "bearer", appUrl };
  }
  const session = await resolveGitHubToken(req);
  if (session.source === "session" && session.login) return { login: session.login, token: session.token, source: "session", appUrl };
  if (!authConfigured) return { login: process.env.JETWALL_LOCAL_LOGIN || "local", token: session.token, source: "local", appUrl };
  return unauthorized("Connect with a GitHub token: Authorization: Bearer $(gh auth token).");
}

function rateLimited(login: string): string | null {
  const now = Date.now();
  const recent = (calls.get(login) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= RATE_PER_MIN) {
    calls.set(login, recent);
    return `Rate limited: at most ${RATE_PER_MIN} tool calls a minute. Try again shortly.`;
  }
  recent.push(now);
  calls.set(login, recent);
  return null;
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
    beforeCall: () => rateLimited(who.login.toLowerCase()),
  });
  if (out === null) return new Response(null, { status: 202 });
  return Response.json(out);
}

/** GET (no SSE stream) and DELETE (no sessions): 405, as the spec allows for stateless servers. */
export const mcpNotAllowed = async (): Promise<Response> => (disabled() ? notFound() : new Response(null, { status: 405, headers: { allow: "POST" } }));
