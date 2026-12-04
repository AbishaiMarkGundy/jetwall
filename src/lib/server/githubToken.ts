// Verifies a GitHub token a user brings themselves (e.g. `gh auth token`).
// Shared by the "gh-token" Auth.js provider and the /api/connect/preview route.

export const REQUIRED_SCOPES = ["repo", "read:org"] as const;

const TOKEN_SHAPE = /^(gh[opsu]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})$/;

export type TokenCheck =
  | { ok: true; login: string; avatarUrl: string | null; scopes: string[] | null }
  | { ok: false; reason: "malformed" | "invalid" | "missing_scopes" | "unavailable"; missing?: string[] };

/**
 * Classic and OAuth tokens report their scopes in X-OAuth-Scopes;
 * fine-grained tokens (github_pat_) don't, so their scopes can't be pre-checked.
 */
export async function verifyGitHubToken(raw: unknown, fetchImpl: typeof fetch = fetch): Promise<TokenCheck> {
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!TOKEN_SHAPE.test(token)) return { ok: false, reason: "malformed" };

  let res: Response;
  try {
    res = await fetchImpl("https://api.github.com/user", {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "jetwall" },
      cache: "no-store",
    });
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, reason: "invalid" };
  if (!res.ok) return { ok: false, reason: "unavailable" };

  const header = res.headers.get("x-oauth-scopes");
  const scopes = header === null ? null : header.split(",").map((s) => s.trim()).filter(Boolean);
  if (scopes) {
    // `repo` covers its sub-scopes; admin:org / write:org imply read:org.
    const has = (s: string) => scopes.includes(s) || (s === "read:org" && (scopes.includes("write:org") || scopes.includes("admin:org")));
    const missing = REQUIRED_SCOPES.filter((s) => !has(s));
    if (missing.length) return { ok: false, reason: "missing_scopes", missing };
  }

  const user = (await res.json().catch(() => null)) as { login?: unknown; avatar_url?: unknown } | null;
  if (!user || typeof user.login !== "string") return { ok: false, reason: "unavailable" };
  return { ok: true, login: user.login, avatarUrl: typeof user.avatar_url === "string" ? user.avatar_url : null, scopes };
}
