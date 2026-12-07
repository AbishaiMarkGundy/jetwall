import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cronFor, DEFAULT_STALE_SCHEDULE, nextRuns, parseStaleSchedule, simpleForm } from "../staleSchedule";

// The review-reminder time is set in Settings (shared store) and read by the scheduled job.

vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => {} }));

let login = "admin";
vi.mock("@/lib/server/actor", () => ({ resolveActor: async () => ({ login, token: null }) }));

const { GET, PUT } = await import("../../app/api/settings/stale-schedule/route");
const { POST: cronRoute } = await import("../../app/api/cron/nudges/route");
const { currentStaleSchedule } = await import("../server/staleSchedule");

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "jw-sched-"));
  vi.stubEnv("JETWALL_TEAM_STORE", "file");
  vi.stubEnv("JETWALL_DATA_DIR", dir);
  vi.stubEnv("JETWALL_ADMINS", "admin");
  login = "admin";
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

const put = async (body: unknown, headers: Record<string, string> = {}) => {
  const res = await PUT(new Request("http://jetwall.test/api/settings/stale-schedule", { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));
  return { status: res.status, json: await res.json() };
};

describe("schedule model", () => {
  it("simple form ⇄ cron", () => {
    expect(cronFor("09:30", "daily")).toBe("30 9 * * *");
    expect(cronFor("7:05", "weekdays")).toBe("5 7 * * 1-5");
    expect(simpleForm("30 9 * * *")).toEqual({ time: "09:30", days: "daily" });
    expect(simpleForm("0 10 * * 1-5")).toEqual({ time: "10:00", days: "weekdays" });
    expect(simpleForm("*/15 9 * * *")).toBeNull();
    expect(() => cronFor("25:00", "daily")).toThrow();
  });

  it("validates cron and zone", () => {
    expect(parseStaleSchedule({ cron: " 30  9 * * * ", timeZone: "America/Chicago" })).toEqual({ ok: true, schedule: { cron: "30 9 * * *", timeZone: "America/Chicago" } });
    expect(parseStaleSchedule({ cron: "30 9 * *", timeZone: "UTC" })).toMatchObject({ ok: false });
    expect(parseStaleSchedule({ cron: "30 9 * * *", timeZone: "Atlantis/Main" })).toMatchObject({ ok: false, error: expect.stringContaining("time zone") });
  });

  it("next runs are 9:30 in Chicago, whatever the UTC offset", () => {
    const from = Date.parse("2026-12-07T12:00:00Z");
    const next = nextRuns(DEFAULT_STALE_SCHEDULE, from, 2).map((t) => new Date(t).toISOString());
    expect(next).toEqual(["2026-12-07T15:30:00.000Z", "2026-12-08T15:30:00.000Z"]);
  });
});

describe("Settings API", () => {
  it("defaults to 9:30 every day in Chicago, and approvers can change it", async () => {
    const before = await (await GET(new Request("http://jetwall.test/api/settings/stale-schedule"))).json();
    expect(before).toMatchObject({ schedule: DEFAULT_STALE_SCHEDULE, source: "default", canEdit: true, backend: "file" });
    expect(before.next).toHaveLength(3);
    const saved = await put({ cron: "0 10 * * 1-5", timeZone: "Europe/Berlin" });
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ source: "settings", schedule: { cron: "0 10 * * 1-5", timeZone: "Europe/Berlin", updatedBy: "admin" } });
    expect((await currentStaleSchedule()).schedule).toMatchObject({ cron: "0 10 * * 1-5", timeZone: "Europe/Berlin" });
  });

  it("only approvers can change it; bad input is a 400; cross-site is refused", async () => {
    login = "quorra";
    const denied = await put({ cron: "0 10 * * *", timeZone: "UTC" });
    expect(denied.status).toBe(403);
    expect((await GET(new Request("http://jetwall.test/x"))).ok).toBe(true);
    login = "admin";
    expect((await put({ cron: "0 25 * * *", timeZone: "UTC" })).status).toBe(400);
    expect((await put({ cron: "0 10 * * *", timeZone: "UTC" }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await currentStaleSchedule()).source).toBe("default");
  });

  it("falls back to JETWALL_STALE_CRON when nothing is saved", async () => {
    vi.stubEnv("JETWALL_STALE_CRON", "15 8 * * *");
    vi.stubEnv("JETWALL_TIME_ZONE", "Asia/Tokyo");
    expect(await currentStaleSchedule()).toEqual({ schedule: { cron: "15 8 * * *", timeZone: "Asia/Tokyo" }, source: "env" });
  });
});

describe("the scheduled job uses the saved time (schedule=saved)", () => {
  const run = () =>
    cronRoute(
      new Request("http://jetwall.test/api/cron/nudges?kinds=STALE_PR&stale=all&schedule=saved&windowMinutes=15", {
        method: "POST",
        headers: { authorization: "Bearer cron-secret", "content-type": "application/json" },
        body: JSON.stringify({ config: { repos: ["org/app"] } }),
      }),
    );

  it("skips, without calling GitHub, when it isn't the saved time", async () => {
    vi.stubEnv("CRON_SECRET", "cron-secret");
    vi.stubEnv("GITHUB_TOKEN", "ghp_test");
    await put({ cron: "0 0 30 2 *", timeZone: "UTC" }); // Feb 30: never
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const json = await (await run()).json();
    expect(json).toMatchObject({ skipped: true, nudges: [] });
    expect(json.reason).toContain("0 0 30 2 *");
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
