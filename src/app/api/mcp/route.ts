// Jetwall as an MCP server (Model Context Protocol, Streamable HTTP, stateless):
//   claude mcp add --transport http jetwall https://<host>/api/mcp \
//     --header "Authorization: Bearer $(gh auth token)"
// The bearer GitHub token says who's calling (checked with GitHub, cached 10 min by
// hash) and is what PRs are read with. A signed-in session cookie, or a local instance
// with no sign-in configured, works too. JSON responses only: no SSE stream, so GET
// and DELETE are 405 (allowed for stateless servers).

import { mcpNotAllowed, mcpPost } from "@/lib/mcp/http";

export const POST = mcpPost;
export const GET = mcpNotAllowed;
export const DELETE = mcpNotAllowed;
