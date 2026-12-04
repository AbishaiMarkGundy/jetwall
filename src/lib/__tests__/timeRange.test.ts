import { describe, expect, it } from "vitest";
import { MAX_RANGE_DAYS, parseRange, rangeDays, shiftRange } from "../timeRange";

// Thu Dec 3 2026, 17:49 local time
const now = new Date(2026, 11, 3, 17, 49).getTime();
const day = (m: number, d: number, y = 2026) => new Date(y, m - 1, d).getTime();
const H = 3_600_000;

describe("parseRange", () => {
  it("relative units", () => {
    expect(parseRange("45m", now)).toMatchObject({ from: now - 45 * 60_000, to: now, live: true, label: "Past 45 Minutes" });
    expect(parseRange("12 hours", now)).toMatchObject({ from: now - 12 * H, label: "Past 12 Hours" });
    expect(parseRange("10d", now)?.from).toBe(now - 10 * 24 * H);
    expect(parseRange("3w", now)).toMatchObject({ label: "Past 3 Weeks", from: now - 21 * 24 * H });
    expect(parseRange("past 2 weeks", now)?.label).toBe("Past 2 Weeks");
    expect(parseRange("1mo", now)?.from).toBe(new Date(2026, 10, 3, 17, 49).getTime());
  });

  it("keywords", () => {
    expect(parseRange("today", now)).toMatchObject({ from: day(12, 3), to: now });
    expect(parseRange("yesterday", now)).toMatchObject({ from: day(12, 2), to: day(12, 3), live: false });
    expect(parseRange("last month", now)).toMatchObject({ from: day(11, 1), to: day(12, 1), label: "November 2026" });
    expect(parseRange("mtd", now)).toMatchObject({ from: day(12, 1), to: now, label: "Month to Date" });
  });

  it("fixed dates are whole days", () => {
    expect(parseRange("Dec 1", now)).toMatchObject({ from: day(12, 1), to: day(12, 2), label: "Dec 1" });
    expect(parseRange("Dec 1 - Dec 2", now)).toMatchObject({ from: day(12, 1), to: day(12, 3), label: "Dec 1 – Dec 2" });
    expect(parseRange("12/1", now)?.from).toBe(day(12, 1));
    expect(parseRange("12/1 - 12/2", now)?.to).toBe(day(12, 3));
    expect(parseRange("11/20-12/2", now)?.from).toBe(day(11, 20));
  });

  it("future dates without a year mean last year", () => {
    expect(parseRange("Dec 20", now)?.from).toBe(day(12, 20, 2025));
  });

  it("times today and growing ranges", () => {
    expect(parseRange("1:00 pm - 7:00 pm", now)).toMatchObject({ from: new Date(2026, 11, 3, 13).getTime(), to: new Date(2026, 11, 3, 19).getTime() });
    expect(parseRange("since 12/1", now)).toMatchObject({ from: day(12, 1), to: now, live: true });
    expect(parseRange("Dec 2 12pm to now", now)).toMatchObject({ from: new Date(2026, 11, 2, 12).getTime(), to: now });
  });

  it("unix timestamps", () => {
    expect(parseRange("1795743611 - 1796348411", now)).toMatchObject({ from: 1795743611000, to: 1796348411000 });
  });

  it("rejects nonsense", () => {
    for (const bad of ["", "banana", "13/45", "0d"]) expect(parseRange(bad, now), bad).toBeNull();
  });

  it("an out-of-order range reads as spanning the new year (the picker caps spans)", () => {
    const r = parseRange("Dec 5 - Dec 1", now)!;
    expect(r.from).toBe(day(12, 5, 2025));
    expect(rangeDays(r)).toBeGreaterThan(MAX_RANGE_DAYS);
  });

  it("shifts by the window length, never past now", () => {
    const r = parseRange("Dec 1 - Dec 2", now)!;
    const back = shiftRange(r, -1, now);
    expect([back.from, back.to]).toEqual([day(11, 29), day(12, 1)]);
    const fwd = shiftRange(parseRange("3w", now)!, 1, now);
    expect(fwd.to).toBe(now);
  });
});
