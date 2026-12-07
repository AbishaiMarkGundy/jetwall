import { describe, expect, it } from "vitest";
import { checkTimeZone, CronError, cronMatches, firedWithin, parseCron } from "../cronExpr";

const at = (iso: string) => Date.parse(iso);
const CHI = "America/Chicago";

describe("cron in a time zone", () => {
  it("9:30 every day in Chicago is 15:30 UTC in winter and 14:30 UTC in summer", () => {
    const c = parseCron("30 9 * * *");
    expect(cronMatches(c, at("2026-01-15T15:30:00Z"), CHI)).toBe(true);
    expect(cronMatches(c, at("2026-01-15T14:30:00Z"), CHI)).toBe(false);
    expect(cronMatches(c, at("2026-07-15T14:30:00Z"), CHI)).toBe(true);
    expect(cronMatches(c, at("2026-07-15T15:30:00Z"), CHI)).toBe(false);
    // Weekends too.
    expect(cronMatches(c, at("2026-12-06T15:30:00Z"), CHI)).toBe(true);
  });

  it("lists, ranges, steps and names", () => {
    const weekdays = parseCron("0 10 * * MON-FRI");
    expect(cronMatches(weekdays, at("2026-12-07T10:00:00Z"), "UTC")).toBe(true); // Monday
    expect(cronMatches(weekdays, at("2026-12-06T10:00:00Z"), "UTC")).toBe(false); // Sunday
    const sunday7 = parseCron("0 10 * * 7");
    expect(cronMatches(sunday7, at("2026-12-06T10:00:00Z"), "UTC")).toBe(true);
    const twice = parseCron("0,30 9-10 * JAN,dec *");
    expect(cronMatches(twice, at("2026-12-07T10:30:00Z"), "UTC")).toBe(true);
    expect(cronMatches(twice, at("2026-11-07T10:30:00Z"), "UTC")).toBe(false);
    const every15 = parseCron("*/15 * * * *");
    expect([0, 15, 30, 45].every((m) => cronMatches(every15, at(`2026-12-07T10:${String(m).padStart(2, "0")}:00Z`), "UTC"))).toBe(true);
    expect(cronMatches(every15, at("2026-12-07T10:20:00Z"), "UTC")).toBe(false);
    // Day of month OR day of week when both are set (Vixie cron).
    const either = parseCron("0 9 1 * MON");
    expect(cronMatches(either, at("2026-12-01T09:00:00Z"), "UTC")).toBe(true); // the 1st (a Tuesday)
    expect(cronMatches(either, at("2026-12-07T09:00:00Z"), "UTC")).toBe(true); // a Monday
    expect(cronMatches(either, at("2026-12-08T09:00:00Z"), "UTC")).toBe(false);
  });

  it("fired within the window: once per schedule for runs every 15 minutes, late runs included", () => {
    const c = parseCron("30 9 * * *");
    const winter = (hhmm: string) => at(`2026-01-15T${hhmm}:00Z`); // CST: 9:30 local = 15:30Z
    expect(firedWithin(c, CHI, winter("15:30"), 15)).toBe(true);
    expect(firedWithin(c, CHI, winter("15:38"), 15)).toBe(true); // a late Actions run
    expect(firedWithin(c, CHI, winter("15:45"), 15)).toBe(false);
    expect(firedWithin(c, CHI, winter("15:15"), 15)).toBe(false);
  });

  it("refuses bad expressions and zones with a reason", () => {
    expect(() => parseCron("30 9 * *")).toThrow(/5 fields/);
    expect(() => parseCron("61 9 * * *")).toThrow(CronError);
    expect(() => parseCron("0 9 * * FUNDAY")).toThrow(CronError);
    expect(() => parseCron("0 9-3 * * *")).toThrow(/backwards/);
    expect(() => parseCron("*/0 * * * *")).toThrow(/step/);
    expect(() => checkTimeZone("Mars/Olympus")).toThrow(/time zone/);
    expect(checkTimeZone(CHI)).toBe(CHI);
  });
});
