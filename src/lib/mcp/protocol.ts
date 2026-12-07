// A small, stateless Model Context Protocol server core (JSON-RPC 2.0 over Streamable
// HTTP, JSON responses only). Pure: no I/O beyond the tools it is handed, so it can be
// tested without a server. The route (src/app/api/mcp/route.ts) does auth and HTTP.

/** Newest first. `initialize` echoes the client's version when we speak it, else the newest. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const LATEST_PROTOCOL = PROTOCOL_VERSIONS[0];

export const RPC = { PARSE: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL: -32603 } as const;

/** The JSON Schema subset tools use for input (and that `validateArgs` checks). */
export interface PropSchema {
  type: "string" | "integer" | "boolean";
  description?: string;
  enum?: readonly string[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
}
export interface InputSchema {
  type: "object";
  properties: Record<string, PropSchema>;
  required?: string[];
  additionalProperties: false;
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDef<C> {
  name: string;
  title: string;
  description: string;
  inputSchema: InputSchema;
  annotations: ToolAnnotations;
  run: (args: Record<string, unknown>, ctx: C) => Promise<unknown>;
}

/** A tool refusing a call on purpose (bad input, not allowed, cooldown): its message goes to the agent. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export interface ServerInfo {
  name: string;
  title?: string;
  version: string;
  instructions?: string;
}

type Id = string | number;
export type RpcResponse = { jsonrpc: "2.0"; id: Id | null } & ({ result: unknown } | { error: { code: number; message: string; data?: unknown } });

const ok = (id: Id, result: unknown): RpcResponse => ({ jsonrpc: "2.0", id, result });
const fail = (id: Id | null, code: number, message: string): RpcResponse => ({ jsonrpc: "2.0", id, error: { code, message } });

/** Null when the arguments fit the schema, else what's wrong (for the agent to fix). */
export function validateArgs(schema: InputSchema, args: unknown): string | null {
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
  const a = args as Record<string, unknown>;
  for (const key of schema.required ?? []) if (a[key] === undefined || a[key] === null) return `missing required argument "${key}"`;
  for (const [key, v] of Object.entries(a)) {
    const p = schema.properties[key];
    if (!p) return `unknown argument "${key}"`;
    if (v === undefined || v === null) continue;
    if (p.type === "string") {
      if (typeof v !== "string") return `"${key}" must be a string`;
      if (p.enum && !p.enum.includes(v)) return `"${key}" must be one of: ${p.enum.join(", ")}`;
      if (p.minLength !== undefined && v.trim().length < p.minLength) return `"${key}" must be at least ${p.minLength} characters`;
      if (p.maxLength !== undefined && v.length > p.maxLength) return `"${key}" must be at most ${p.maxLength} characters`;
      if (p.pattern && !new RegExp(p.pattern).test(v)) return `"${key}" doesn't look right (expected ${p.description ?? p.pattern})`;
    } else if (p.type === "integer") {
      if (typeof v !== "number" || !Number.isInteger(v)) return `"${key}" must be an integer`;
      if (p.minimum !== undefined && v < p.minimum) return `"${key}" must be ≥ ${p.minimum}`;
      if (p.maximum !== undefined && v > p.maximum) return `"${key}" must be ≤ ${p.maximum}`;
    } else if (typeof v !== "boolean") return `"${key}" must be true or false`;
  }
  return null;
}

export interface DispatchOptions<C> {
  tools: readonly ToolDef<C>[];
  ctx: C;
  server: ServerInfo;
  /** Applied to every tool result and error text before it leaves (secrets out). */
  scrub: (text: string) => string;
  /** Called before each tools/call; a string refuses it (e.g. a rate limit). */
  beforeCall?: (tool: string) => string | null;
}

const textResult = (text: string, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

/** One JSON-RPC message → its response, or null for a notification (or a response to us). */
export async function dispatch<C>(msg: unknown, o: DispatchOptions<C>): Promise<RpcResponse | null> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return fail(null, RPC.INVALID_REQUEST, "Expected a JSON-RPC 2.0 message");
  const m = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const hasId = typeof m.id === "string" || typeof m.id === "number";
  if (m.jsonrpc !== "2.0") return fail(hasId ? (m.id as Id) : null, RPC.INVALID_REQUEST, "Expected jsonrpc: \"2.0\"");
  if (typeof m.method !== "string") return hasId ? fail(m.id as Id, RPC.INVALID_REQUEST, "Expected a method") : null; // a client's response: nothing to say
  if (!hasId) return null; // notifications (initialized, cancelled, …): stateless, nothing to do
  const id = m.id as Id;
  const params = (m.params && typeof m.params === "object" ? m.params : {}) as Record<string, unknown>;

  switch (m.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : LATEST_PROTOCOL;
      const { instructions, ...info } = o.server;
      return ok(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: info, ...(instructions ? { instructions } : {}) });
    }
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, {
        tools: o.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, ...t.annotations } })),
      });
    case "tools/call": {
      const tool = o.tools.find((t) => t.name === params.name);
      if (!tool) return fail(id, RPC.INVALID_PARAMS, `Unknown tool: ${String(params.name ?? "")}`);
      const bad = validateArgs(tool.inputSchema, params.arguments);
      // Input errors go back as tool results, so the agent can correct itself.
      if (bad) return ok(id, textResult(`Invalid arguments for ${tool.name}: ${bad}`, true));
      const refused = o.beforeCall?.(tool.name);
      if (refused) return ok(id, textResult(refused, true));
      try {
        const out = await tool.run((params.arguments ?? {}) as Record<string, unknown>, o.ctx);
        const text = o.scrub(typeof out === "string" ? out : JSON.stringify(out, null, 2));
        return ok(id, textResult(text));
      } catch (err) {
        const message = err instanceof ToolError ? err.message : `${tool.name} failed: ${err instanceof Error ? err.message : String(err)}`;
        if (!(err instanceof ToolError)) console.error(`[jetwall] mcp ${tool.name} failed:`, o.scrub(err instanceof Error ? err.message : String(err)));
        return ok(id, textResult(o.scrub(message), true));
      }
    }
    default:
      return fail(id, RPC.METHOD_NOT_FOUND, `Method not found: ${m.method}`);
  }
}

/** A POST body: one message or a batch. Null response = only notifications (HTTP 202). */
export async function handleBody<C>(body: unknown, o: DispatchOptions<C>): Promise<RpcResponse | RpcResponse[] | null> {
  if (Array.isArray(body)) {
    if (!body.length) return fail(null, RPC.INVALID_REQUEST, "Empty batch");
    const out = (await Promise.all(body.map((m) => dispatch(m, o)))).filter((r): r is RpcResponse => r !== null);
    return out.length ? out : null;
  }
  return dispatch(body, o);
}
