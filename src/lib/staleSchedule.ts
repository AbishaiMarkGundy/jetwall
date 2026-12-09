// When the daily stale-PR review reminder goes out, set once per instance in Settings
// (kept in the shared team store, so the scheduled job can read it). Pure.

import { checkTimeZone, CronError, cronMatches, parseCron } from "./cronExpr";

export interface StaleSchedule {
  /** Standard 5-field cron, evaluated in `timeZone`. */
  cron: string;
  /** IANA zone, e.g. America/Chicago. */
  timeZone: string;
  updatedBy?: string;
  updatedAt?: string;
}

/** A team's own daily schedule (digest + stale reminders). */
export type TeamSchedule = Pick<StaleSchedule, "cron" | "timeZone">;

/** The schedule a team's daily digest and stale reminders follow: its own, else the instance default. */
export function teamSchedule(team: { schedule?: TeamSchedule | null } | null | undefined, instanceDefault: TeamSchedule): TeamSchedule {
  return team?.schedule ?? instanceDefault;
}

export const DEFAULT_STALE_SCHEDULE: StaleSchedule = { cron: "30 9 * * *", timeZone: "America/Chicago" };

/** The cron from a time ("09:30") and days, for the Settings form's simple mode. */
export function cronFor(time: string, days: "daily" | "weekdays"): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) throw new CronError("expected a time like 09:30");
  const [h, min] = [Number(m[1]), Number(m[2])];
  if (h > 23 || min > 59) throw new CronError("expected a time like 09:30");
  return `${min} ${h} * * ${days === "weekdays" ? "1-5" : "*"}`;
}

/** "09:30" + days when the cron is that simple shape, else null (shown as a raw cron). */
export function simpleForm(cron: string): { time: string; days: "daily" | "weekdays" } | null {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5)$/.exec(cron.trim());
  if (!m || Number(m[1]) > 59 || Number(m[2]) > 23) return null;
  return { time: `${m[2].padStart(2, "0")}:${m[1].padStart(2, "0")}`, days: m[3] === "*" ? "daily" : "weekdays" };
}

/** A checked schedule, or why not. Whitespace in the cron is normalized. */
export function parseStaleSchedule(v: unknown): { ok: true; schedule: StaleSchedule } | { ok: false; error: string } {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const cron = typeof o.cron === "string" ? o.cron.trim().replace(/\s+/g, " ").slice(0, 120) : "";
  const timeZone = typeof o.timeZone === "string" ? o.timeZone.trim().slice(0, 64) : "";
  try {
    parseCron(cron);
    checkTimeZone(timeZone);
  } catch (err) {
    if (err instanceof CronError) return { ok: false, error: err.message };
    throw err;
  }
  return {
    ok: true,
    schedule: {
      cron,
      timeZone,
      ...(typeof o.updatedBy === "string" ? { updatedBy: o.updatedBy.slice(0, 60) } : {}),
      ...(typeof o.updatedAt === "string" ? { updatedAt: o.updatedAt.slice(0, 40) } : {}),
    },
  };
}

/** The next `n` times the schedule fires after `from` (within ~8 days; minute resolution). */
export function nextRuns(s: StaleSchedule, from = Date.now(), n = 3): number[] {
  const c = parseCron(s.cron);
  const out: number[] = [];
  let t = Math.floor(from / 60_000) * 60_000 + 60_000;
  const end = t + 8 * 24 * 60 * 60_000;
  for (; t < end && out.length < n; t += 60_000) {
    if (cronMatches(c, t, s.timeZone)) out.push(t);
  }
  return out;
}

/** GET/PUT /api/settings/stale-schedule. */
export interface StaleSchedulePayload {
  schedule: StaleSchedule;
  source: "settings" | "env" | "default";
  /** Next few send times (ms epoch). */
  next: number[];
  canEdit: boolean;
  /** "none": no shared store, so it can't be saved here (use JETWALL_STALE_CRON). */
  backend: string;
}
