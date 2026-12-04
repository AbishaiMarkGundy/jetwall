import "server-only";

/**
 * CSRF guard for state-changing routes. Browsers send Sec-Fetch-Site and Origin
 * on every POST, so a request from another site is refused. Requests with
 * neither header (curl, scripts) carry no ambient browser credentials to abuse.
 */
export function isCrossSite(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return true;
  const origin = req.headers.get("origin");
  if (!origin) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return true; // the literal "null" (sandboxed frames, some redirects)
  }
  const host = (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host).split(",")[0].trim();
  return originHost !== host;
}

export const crossSiteResponse = () => Response.json({ error: "Cross-site requests are not allowed." }, { status: 403 });
