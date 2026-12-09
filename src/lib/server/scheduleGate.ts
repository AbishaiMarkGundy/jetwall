import "server-only";
import type { Team } from "@/lib/config";
import { checkTimeZone, CronError, firedWithin, parseCron } from "@/lib/cronExpr";
import { teamSchedule, type TeamSchedule } from "@/lib/staleSchedule";
import { currentStaleSchedule } from "./staleSchedule";

// "Is it time?" for the scheduled routes (digest, daily stale reminders), answered before
// any GitHub call. UTC-only schedulers poll every 15 minutes and Jetwall decides:
//   schedule=teams   each team's own schedule (Settings → Teams), else the instance default
//   schedule=saved   the instance default only (Settings → Default daily schedule)
//   cron + timeZone  a schedule passed in
// Nothing given: always run (the hourly job, manual runs).

export interface TeamGate {
  /** Is `team`'s schedule due now? Null (no team): the instance default. */
  isDue(team: Team | null): boolean;
  dueTeams: string[];
  defaultDue: boolean;
}

export type GateResult = { run: true; teams: TeamGate | null } | { run: false; reason: string } | { error: string };

type Source = { get(k: string): string | null };

function read(url: Source, body: Record<string, unknown> | null, key: string): string | null {
  const q = url.get(key);
  if (q !== null) return q;
  const b = body?.[key];
  return typeof b === "string" || typeof b === "number" ? String(b) : null;
}

const fired = (s: TeamSchedule, now: number, window: number) => firedWithin(parseCron(s.cron), checkTimeZone(s.timeZone), now, window);

export async function scheduleGate(url: URL, body: Record<string, unknown> | null, teams: readonly Team[], now = Date.now()): Promise<GateResult> {
  const params = url.searchParams;
  const mode = read(params, body, "schedule");
  const window = Number(read(params, body, "windowMinutes") ?? 15) || 15;
  try {
    if (mode === "teams") {
      const def = (await currentStaleSchedule()).schedule;
      const defaultDue = fired(def, now, window);
      const due = new Set<string>();
      for (const t of teams) {
        try {
          if (fired(teamSchedule(t, def), now, window)) due.add(t.id);
        } catch (err) {
          // One team's bad schedule never stops the others.
          if (!(err instanceof CronError)) throw err;
          console.warn(`[jetwall] team ${t.name}: bad schedule (${err.message}), skipped`);
        }
      }
      if (!due.size && !defaultDue) return { run: false, reason: `No team's daily schedule is due (checked the last ${window} min)` };
      return { run: true, teams: { isDue: (t) => (t ? due.has(t.id) : defaultDue), dueTeams: teams.filter((t) => due.has(t.id)).map((t) => t.name), defaultDue } };
    }
    const saved = mode === "saved" ? (await currentStaleSchedule()).schedule : null;
    const cron = saved?.cron ?? read(params, body, "cron");
    if (!cron) return { run: true, teams: null };
    const tz = saved?.timeZone ?? read(params, body, "timeZone") ?? process.env.JETWALL_TIME_ZONE ?? "UTC";
    if (!fired({ cron, timeZone: tz }, now, window)) return { run: false, reason: `Not scheduled now ("${cron}" in ${tz}, checked the last ${window} min)` };
    return { run: true, teams: null };
  } catch (err) {
    if (err instanceof CronError) return { error: `Bad schedule: ${err.message}` };
    throw err;
  }
}
