import "server-only";
import { parseConfig, type WorkspaceConfig } from "@/lib/config";

/** The team's shared workspace from the environment (JETWALL_CONFIG JSON, or JETWALL_REPOS). */
export function serverWorkspace(): WorkspaceConfig | null {
  if (process.env.JETWALL_CONFIG) {
    try {
      return parseConfig({ demoMode: false, ...JSON.parse(process.env.JETWALL_CONFIG) });
    } catch {
      console.error("[jetwall] JETWALL_CONFIG is not valid JSON; ignoring it");
    }
  }
  const repos = (process.env.JETWALL_REPOS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return repos.length ? parseConfig({ demoMode: false, repos }) : null;
}

/** Cron config precedence: request body `config` > server workspace. */
export function cronWorkspace(body: Record<string, unknown> | null): WorkspaceConfig | null {
  if (body?.config) return parseConfig({ ...(body.config as object), demoMode: false });
  return serverWorkspace();
}
