import "server-only";
import { DEFAULT_STALE_SCHEDULE, parseStaleSchedule, type StaleSchedule } from "@/lib/staleSchedule";
import { registryBackend } from "./registry";

export type ScheduleSource = "settings" | "env" | "default";

/**
 * The stale-reminder schedule in force: the one saved in Settings (shared store), else
 * JETWALL_STALE_CRON (+ JETWALL_TIME_ZONE) from the server env, else 9:30 daily in Chicago.
 */
export async function currentStaleSchedule(): Promise<{ schedule: StaleSchedule; source: ScheduleSource }> {
  const backend = registryBackend();
  if (backend) {
    try {
      const saved = await backend.readStaleSchedule();
      if (saved) return { schedule: saved, source: "settings" };
    } catch (err) {
      console.error("[jetwall] couldn't read the reminder schedule:", err instanceof Error ? err.message : err);
    }
  }
  if (process.env.JETWALL_STALE_CRON) {
    const p = parseStaleSchedule({ cron: process.env.JETWALL_STALE_CRON, timeZone: process.env.JETWALL_TIME_ZONE || "UTC" });
    if (p.ok) return { schedule: p.schedule, source: "env" };
    console.warn(`[jetwall] ignoring JETWALL_STALE_CRON: ${p.error}`);
  }
  return { schedule: DEFAULT_STALE_SCHEDULE, source: "default" };
}
