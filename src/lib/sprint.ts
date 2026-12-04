// Sprint (iteration) math. Sprints are fixed-length windows anchored on a
// date, like ADO iterations or Jira sprints, computed on the fly (no storage).
import type { SprintSettings } from "./config";

const DAY = 86_400_000;

export interface Sprint {
  index: number; // sprint number (1-based relative to the anchor; may be <= 0 before it)
  name: string;
  start: number; // ms, UTC midnight, inclusive
  end: number; // ms, exclusive
  totalDays: number;
}

function anchorMs(s: SprintSettings) {
  return Date.parse(`${s.anchor}T00:00:00Z`);
}

export function sprintByIndex(s: SprintSettings, index: number): Sprint {
  const len = Math.max(1, Math.round(s.lengthDays));
  const start = anchorMs(s) + (index - 1) * len * DAY;
  return { index, name: `${s.namePrefix} ${index}`, start, end: start + len * DAY, totalDays: len };
}

export function sprintAt(s: SprintSettings, at: number): Sprint {
  const len = Math.max(1, Math.round(s.lengthDays));
  const index = Math.floor((at - anchorMs(s)) / (len * DAY)) + 1;
  return sprintByIndex(s, index);
}

export function sprintProgress(sp: Sprint, now: number) {
  const elapsed = Math.min(sp.totalDays, Math.max(0, Math.floor((now - sp.start) / DAY) + 1));
  return { day: elapsed, daysLeft: Math.max(0, Math.ceil((sp.end - now) / DAY)), fraction: elapsed / sp.totalDays };
}

export function fmtSprintRange(sp: Sprint): string {
  const f = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return `${f(sp.start)} – ${f(sp.end - DAY)}`;
}

export interface BurnupPoint {
  day: string; // YYYY-MM-DD
  scope: number;
  done: number;
}

/**
 * Burnup for a sprint: `scope` counts PRs that existed by the end of each day
 * (carried-over work counts from day 1), `done` counts PRs merged in-sprint.
 * Burnup (rather than burndown) keeps scope changes visible.
 */
export function burnup(items: { createdAt: string; mergedAt: string | null }[], sp: Sprint, now: number): BurnupPoint[] {
  const inScope = items.filter((i) => Date.parse(i.createdAt) < sp.end && (!i.mergedAt || Date.parse(i.mergedAt) >= sp.start));
  const lastDay = Math.min(sp.end, now + DAY);
  const out: BurnupPoint[] = [];
  for (let d = sp.start; d < lastDay; d += DAY) {
    const dayEnd = Math.min(d + DAY, now);
    out.push({
      day: new Date(d).toISOString().slice(0, 10),
      scope: inScope.filter((i) => Date.parse(i.createdAt) < dayEnd).length,
      done: inScope.filter((i) => i.mergedAt && Date.parse(i.mergedAt) < dayEnd).length,
    });
  }
  return out;
}
