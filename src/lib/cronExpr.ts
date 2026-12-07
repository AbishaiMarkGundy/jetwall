// Standard 5-field cron ("minute hour day-of-month month day-of-week") evaluated in an
// IANA time zone, so a scheduler that only speaks UTC (GitHub Actions) can still say
// "9:30 every day in Chicago" and have DST handled. Pure.
//
// Supports *, numbers, lists (1,15), ranges (1-5), steps (*/15, 0-30/10) and day names
// (MON-FRI, JAN). Day-of-week 0 and 7 are Sunday. Like Vixie cron, when both
// day-of-month and day-of-week are restricted, either may match.

interface Field {
  min: number;
  max: number;
  names?: readonly string[];
}
const FIELDS: Field[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"] },
  { min: 0, max: 7, names: ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"] },
];

export interface Cron {
  sets: Set<number>[];
  /** Whether day-of-month / day-of-week were "*" (for the either-may-match rule). */
  anyDom: boolean;
  anyDow: boolean;
}

export class CronError extends Error {}

function value(s: string, f: Field): number {
  const named = f.names?.indexOf(s.toUpperCase()) ?? -1;
  const n = named >= 0 ? named + (f.min === 1 ? 1 : 0) : /^\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isInteger(n) || n < f.min || n > f.max) throw new CronError(`"${s}" is out of range (${f.min}-${f.max})`);
  return n;
}

function field(src: string, f: Field): Set<number> {
  const out = new Set<number>();
  for (const part of src.split(",")) {
    const [range, stepSrc] = part.split("/");
    const step = stepSrc === undefined ? 1 : Number(stepSrc);
    if (!Number.isInteger(step) || step < 1) throw new CronError(`bad step in "${part}"`);
    let lo: number, hi: number;
    if (range === "*") [lo, hi] = [f.min, f.max];
    else if (range.includes("-")) {
      const [a, b] = range.split("-");
      [lo, hi] = [value(a, f), value(b, f)];
      if (lo > hi) throw new CronError(`backwards range "${range}"`);
    } else {
      lo = value(range, f);
      hi = stepSrc === undefined ? lo : f.max;
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** Parse "30 9 * * *" (throws CronError with a readable reason). */
export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new CronError(`expected 5 fields (minute hour day month weekday), got ${parts.length}`);
  const sets = parts.map((p, i) => field(p, FIELDS[i]));
  if (sets[4].has(7)) sets[4].add(0);
  return { sets, anyDom: parts[2] === "*", anyDow: parts[4] === "*" };
}

/** Throws CronError for a zone Intl doesn't know. */
export function checkTimeZone(tz: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    throw new CronError(`unknown time zone "${tz}" (use an IANA name like America/Chicago)`);
  }
}

const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const fmtCache = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock minute, hour, day, month and weekday of `at` in `tz`. */
function wallClock(at: number, tz: string) {
  let fmt = fmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", minute: "numeric", hour: "numeric", day: "numeric", month: "numeric", weekday: "short" });
    fmtCache.set(tz, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(at).map((x) => [x.type, x.value]));
  return { minute: Number(p.minute), hour: Number(p.hour) % 24, day: Number(p.day), month: Number(p.month), dow: DOW[p.weekday] };
}

export function cronMatches(c: Cron, at: number, tz: string): boolean {
  const w = wallClock(at, tz);
  if (!c.sets[0].has(w.minute) || !c.sets[1].has(w.hour) || !c.sets[3].has(w.month)) return false;
  const dom = c.sets[2].has(w.day);
  const dow = c.sets[4].has(w.dow);
  return c.anyDom || c.anyDow ? dom && dow : dom || dow;
}

/** Did the schedule fire in the last `windowMinutes` (the minute `now` is in counts; the one a window ago doesn't)? */
export function firedWithin(c: Cron, tz: string, now: number, windowMinutes: number): boolean {
  const minute = Math.floor(now / 60_000) * 60_000;
  for (let i = 0; i < windowMinutes; i++) if (cronMatches(c, minute - i * 60_000, tz)) return true;
  return false;
}
