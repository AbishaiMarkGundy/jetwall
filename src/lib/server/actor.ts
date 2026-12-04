import "server-only";
import type { Actor } from "./registry";
import { authConfigured } from "./session";
import { resolveGitHubToken } from "./token";

/** Who is acting. With OAuth on, a signed-in session is required; local runs act as "local". */
export async function resolveActor(req: Request): Promise<Actor | null> {
  const { token, source, login } = await resolveGitHubToken(req);
  if (source === "session" && login) return { login, token };
  if (!authConfigured) return { login: process.env.JETWALL_LOCAL_LOGIN || "local", token: source === "env" ? null : token };
  return null;
}
