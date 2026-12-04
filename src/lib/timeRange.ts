// Datadog-style time ranges: type "45m", "2 weeks", "last month", "Dec 1 - Dec 2",
// "12/1", "since 12/1", "Dec 2 12pm to now", "1:00 pm - 7:00 pm", or unix
// timestamps. Everything is interpreted in the browser's local time zone.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export interface TimeRange {
  from: number;
  to: number;
  /** "Past 3 Weeks", "Dec 1 – Dec 2", … */
  label: string;
  /** Relative ranges keep moving with "now". */
  live: boolean;
  /** Canonical expression to store and re-parse later. */
  expr: string;
  /** Relative range in days, weeks or months: resolved ranges start at local midnight. */
  wholeDays?: boolean;
}

export interface Preset {
  expr: string;
  short: string;
  label: string;
}

export const DEFAULT_RANGE = "3w";
export const MAX_RANGE_DAYS = 92;

export const PRESETS: Preset[] = [
  { expr: "1d", short: "1d", label: "Past 1 Day" },
  { expr: "2d", short: "2d", label: "Past 2 Days" },
  { expr: "1w", short: "1w", label: "Past 1 Week" },
  { expr: "2w", short: "2w", label: "Past 2 Weeks" },
  { expr: "3w", short: "3w", label: "Past 3 Weeks" },
  { expr: "1mo", short: "1mo", label: "Past 1 Month" },
  { expr: "2mo", short: "2mo", label: "Past 2 Months" },
  { expr: "3mo", short: "3mo", label: "Past 3 Months" },
  { expr: "mtd", short: "MTD", label: "Month to Date" },
];

export const EXAMPLES: { group: string; items: string[] }[] = [
  { group: "Relative", items: ["45m", "12 hours", "10d", "2 weeks", "last month", "yesterday", "today"] },
  { group: "Fixed", items: ["Dec 1", "Dec 1 - Dec 2", "12/1", "12/1 - 12/2", "1:00 pm - 7:00 pm"] },
  { group: "Growing", items: ["since 12/1", "Dec 2 12pm to now"] },
];

const UNITS: [RegExp, string, number][] = [
  [/^(m|mins?|minutes?)$/, "Minute", MIN],
  [/^(h|hrs?|hours?)$/, "Hour", HOUR],
  [/^(d|days?)$/, "Day", DAY],
  [/^(w|wks?|weeks?)$/, "Week", 7 * DAY],
  [/^(mo|mos|months?)$/, "Month", 0], // calendar months
];

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const startOfDay = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const addDays = (t: number, n: number) => {
  const d = new Date(t);
  d.setDate(d.getDate() + n);
  return d.getTime();
};
const addMonths = (t: number, n: number) => {
  const d = new Date(t);
  d.setMonth(d.getMonth() + n);
  return d.getTime();
};

function fmtPoint(t: number, withTime: boolean, withYear: boolean) {
  const d = new Date(t);
  const date = d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}) });
  if (!withTime) return date;
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).toLowerCase();
  return `${date}, ${time}`;
}

/** "Nov 12 – Dec 3" or "Nov 12, 9:00 am – Nov 12, 5:00 pm". */
export function fmtRange(from: number, to: number, now: number): string {
  const whole = from === startOfDay(from) && to === startOfDay(to);
  const thisYear = new Date(now).getFullYear();
  const withYear = new Date(from).getFullYear() !== thisYear || new Date(to).getFullYear() !== thisYear;
  if (whole) {
    const last = addDays(to, -1);
    return last === from ? fmtPoint(from, false, withYear) : `${fmtPoint(from, false, withYear)} – ${fmtPoint(last, false, withYear)}`;
  }
  return `${fmtPoint(from, true, withYear)} – ${fmtPoint(to, true, withYear)}`;
}

interface Point {
  t: number;
  dateOnly: boolean;
}

function parseTime(s: string): { h: number; m: number } | null {
  const m = s.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  const ap = m[3]?.[0];
  if (!ap && m[2] === undefined) return null; // a bare number is not a time
  if (ap) {
    if (h < 1 || h > 12) return null;
    if (ap === "p" && h !== 12) h += 12;
    if (ap === "a" && h === 12) h = 0;
  }
  if (h > 23 || min > 59) return null;
  return { h, m: min };
}

function withYear(month: number, day: number, year: number | null, now: number): number | null {
  if (month < 0 || month > 11 || day < 1 || day > 31) return null;
  let y = year ?? new Date(now).getFullYear();
  if (y < 100) y += 2000;
  let d = new Date(y, month, day);
  if (d.getMonth() !== month) return null;
  // "Dec 20" typed in early December means last year's Dec 20.
  if (year === null && d.getTime() > now) d = new Date(y - 1, month, day);
  return d.getTime();
}

/** A single moment: a date (whole day), a date + time, a time today, or a unix timestamp. */
export function parsePoint(raw: string, now: number): Point | null {
  const s = raw.trim().toLowerCase().replace(/,/g, " ").replace(/\s+/g, " ");
  if (!s) return null;
  if (s === "now") return { t: now, dateOnly: false };
  if (/^\d{9,13}$/.test(s)) {
    const n = Number(s);
    return { t: s.length <= 10 ? n * 1000 : n, dateOnly: false };
  }
  if (s === "today") return { t: startOfDay(now), dateOnly: true };
  if (s === "yesterday") return { t: addDays(startOfDay(now), -1), dateOnly: true };

  // Split a trailing time: "dec 2 12pm", "12/1 1:30 pm", "2026-12-01 09:00"
  const tm = s.match(/^(.*?)(?:\s+|t)(\d{1,2}(?::\d{2})?\s*(?:am|pm|a|p)?)$/);
  let datePart = s;
  let time: { h: number; m: number } | null = null;
  if (tm && parseTime(tm[2])) {
    datePart = tm[1].trim();
    time = parseTime(tm[2]);
  }
  const onlyTime = parseTime(s);
  if (onlyTime) {
    const d = new Date(startOfDay(now));
    d.setHours(onlyTime.h, onlyTime.m);
    return { t: d.getTime(), dateOnly: false };
  }

  let day: number | null = null;
  let m: RegExpMatchArray | null;
  if (datePart === "today") day = startOfDay(now);
  else if (datePart === "yesterday") day = addDays(startOfDay(now), -1);
  else if ((m = datePart.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) day = withYear(Number(m[2]) - 1, Number(m[3]), Number(m[1]), now);
  else if ((m = datePart.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/))) day = withYear(Number(m[1]) - 1, Number(m[2]), m[3] ? Number(m[3]) : null, now);
  else if ((m = datePart.match(/^([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/))) {
    const mi = MONTHS.indexOf(m[1].slice(0, 3));
    if (mi >= 0) day = withYear(mi, Number(m[2]), m[3] ? Number(m[3]) : null, now);
  } else if ((m = datePart.match(/^(\d{1,2}) ([a-z]{3,9})(?: (\d{4}))?$/))) {
    const mi = MONTHS.indexOf(m[2].slice(0, 3));
    if (mi >= 0) day = withYear(mi, Number(m[1]), m[3] ? Number(m[3]) : null, now);
  }
  if (day === null) return null;
  if (!time) return { t: day, dateOnly: true };
  const d = new Date(day);
  d.setHours(time.h, time.m);
  return { t: d.getTime(), dateOnly: false };
}

function relative(n: number, unit: string, ms: number, now: number, expr: string): TimeRange {
  const from = ms ? now - n * ms : addMonths(now, -n);
  return { from, to: now, label: `Past ${n} ${unit}${n === 1 ? "" : "s"}`, live: true, expr, wholeDays: !ms || ms >= DAY };
}

/** Parse anything the picker accepts. Returns null when it can't be understood. */
export function parseRange(input: string, now: number): TimeRange | null {
  const expr = input.trim();
  const s = expr.toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;

  // Relative: "45m", "12 hours", "past 2 weeks", "last 3 days"
  let m = s.match(/^(?:past |last )?(\d+) ?([a-z]+)$/);
  if (m) {
    const n = Number(m[1]);
    const unit = UNITS.find(([re]) => re.test(m![2]));
    if (unit && n > 0) return relative(n, unit[1], unit[2], now, expr);
  }
  const sod = startOfDay(now);
  const monthStart = (t: number) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  };
  const weekStart = (t: number) => addDays(startOfDay(t), -((new Date(t).getDay() + 6) % 7)); // Monday
  switch (s) {
    case "today":
      return { from: sod, to: now, label: "Today", live: true, expr };
    case "yesterday":
      return { from: addDays(sod, -1), to: sod, label: "Yesterday", live: false, expr };
    case "this week":
    case "wtd":
    case "week to date":
      return { from: weekStart(now), to: now, label: "Week to Date", live: true, expr };
    case "last week":
      return { from: addDays(weekStart(now), -7), to: weekStart(now), label: "Last Week", live: false, expr };
    case "this month":
    case "mtd":
    case "month to date":
      return { from: monthStart(now), to: now, label: "Month to Date", live: true, expr };
    case "last month": {
      const to = monthStart(now);
      const from = monthStart(addDays(to, -1));
      return { from, to, label: new Date(from).toLocaleDateString("en-US", { month: "long", year: "numeric" }), live: false, expr };
    }
  }

  // Growing: "since 12/1", "Dec 2 12pm to now"
  m = s.match(/^since (.+)$/) ?? s.match(/^(.+?) (?:to|-|–|until) now$/);
  if (m) {
    const p = parsePoint(m[1], now);
    if (!p || p.t >= now) return null;
    return { from: p.t, to: now, label: `Since ${fmtPoint(p.t, !p.dateOnly, new Date(p.t).getFullYear() !== new Date(now).getFullYear())}`, live: true, expr };
  }

  // Fixed: "A - B", "A – B", "A to B"
  const parts = s.split(/ ?(?:–|—| - | to |(?<=\d)-(?=\d{1,2}\/)|(?<=[a-z\d])-(?=[a-z]{3}))\s?/).filter(Boolean);
  if (parts.length === 2) {
    const a = parsePoint(parts[0], now);
    const b = parsePoint(parts[1], now);
    if (!a || !b) return null;
    const from = a.t;
    let to = b.dateOnly ? addDays(b.t, 1) : b.t;
    // "Dec 28 - Jan 3" typed in January: the start belongs to last year.
    if (to <= from && b.dateOnly) to = addDays(b.t, 1);
    if (to <= from) return null;
    return { from, to, label: fmtRange(from, to, now), live: false, expr };
  }
  if (parts.length === 1) {
    const p = parsePoint(parts[0], now);
    if (!p) return null;
    if (p.dateOnly) {
      const to = addDays(p.t, 1);
      return { from: p.t, to, label: fmtRange(p.t, to, now), live: false, expr };
    }
    if (p.t < now) return { from: p.t, to: now, label: `Since ${fmtPoint(p.t, true, false)}`, live: true, expr };
  }
  return null;
}

/** Fixed range as a stable expression (unix seconds), e.g. after shifting. */
export function fixedExpr(from: number, to: number) {
  return `${Math.round(from / 1000)} - ${Math.round(to / 1000)}`;
}

/** ◀ ▶: move the window by its own length. Never past now. */
export function shiftRange(r: TimeRange, dir: -1 | 1, now: number): TimeRange {
  const len = r.to - r.from;
  let from = r.from + dir * len;
  let to = r.to + dir * len;
  if (to > now) {
    to = now;
    from = now - len;
  }
  return { from, to, label: fmtRange(from, to, now), live: false, expr: fixedExpr(from, to) };
}

export function rangeDays(r: Pick<TimeRange, "from" | "to">) {
  return (r.to - r.from) / DAY;
}

/** "UTC-06:00 (America/Chicago)" for the picker footer. */
export function zoneLabel(now: number) {
  const off = -new Date(now).getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const hh = String(Math.floor(Math.abs(off) / 60)).padStart(2, "0");
  const mm = String(Math.abs(off) % 60).padStart(2, "0");
  return `UTC${sign}${hh}:${mm} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
}

// --- Resolved ranges ------------------------------------------------------------
// A relative range ("Past 3 Weeks") is resolved to fixed dates once, when it's
// picked, refreshed, or the page loads, and those dates are what gets queried. Time
// passing never changes them, so the data (and the cache key) stay put.

/** A range resolved to fixed dates. `at`: when it was resolved. */
export type ResolvedRange = TimeRange & { at: number };

/** What's remembered in prefs: the expression picked, plus the dates it resolved to. */
export interface StoredRange {
  preset: string;
  from: number;
  to: number;
}

/** Resolves `expr` at `now`: to = now and, for day/week/month ranges, from snapped to local midnight. */
export function resolveRange(expr: string, now: number): ResolvedRange | null {
  const r = parseRange(expr, now);
  if (!r) return null;
  return { ...r, from: r.live && r.wholeDays ? startOfDay(r.from) : r.from, at: now };
}

export const storeRange = (r: ResolvedRange): StoredRange => ({ preset: r.expr, from: r.from, to: r.to });

/**
 * On page load: a relative range is resolved again (to = now); a fixed one keeps
 * the dates it was stored with. Older prefs stored only the expression.
 */
export function restoreRange(stored: StoredRange | string | undefined | null, now: number): ResolvedRange {
  const preset = typeof stored === "string" ? stored : stored?.preset;
  const r = (preset && resolveRange(preset, now)) || resolveRange(DEFAULT_RANGE, now)!;
  if (r.live || typeof stored !== "object" || !stored || !(stored.to > stored.from) || (r.from === stored.from && r.to === stored.to)) return r;
  return { from: stored.from, to: stored.to, label: fmtRange(stored.from, stored.to, now), live: false, expr: fixedExpr(stored.from, stored.to), at: now };
}

/** "Nov 13 – Dec 4": the days a range touches, ignoring times. */
export function fmtDates(from: number, to: number, now: number): string {
  const last = to === startOfDay(to) && to > from ? to - 1 : to;
  const withYear = new Date(from).getFullYear() !== new Date(now).getFullYear() || new Date(last).getFullYear() !== new Date(now).getFullYear();
  const a = fmtPoint(from, false, withYear);
  const b = fmtPoint(last, false, withYear);
  return a === b ? a : `${a} – ${b}`;
}

/** Picker label: "Past 3 Weeks · Nov 13 – Dec 4" for relative ranges, the dates themselves otherwise. */
export const rangeTitle = (r: ResolvedRange) => (r.live ? `${r.label} · ${fmtDates(r.from, r.to, r.at)}` : r.label);
