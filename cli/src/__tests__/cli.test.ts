import { describe, expect, it } from "vitest";
import type { ActionsPayload } from "../../../src/lib/actions";
import { parseArgs } from "../args";
import { ago, renderActions } from "../render";

describe("jetwall args", () => {
  it("defaults to todo, reading JETWALL_URL / JETWALL_REPOS", () => {
    expect(parseArgs([], { JETWALL_URL: "https://jw.example", JETWALL_REPOS: "a/b, c/d" })).toMatchObject({
      command: "todo",
      server: "https://jw.example",
      repos: ["a/b", "c/d"],
      json: false,
      watch: null,
    });
  });
  it("flags", () => {
    expect(parseArgs(["todo", "--json", "--watch=30", "--server", "http://localhost:3000", "--team", "Platform", "--bucket", "review,UPDATE"])).toMatchObject({
      json: true,
      watch: 30,
      server: "http://localhost:3000",
      team: "Platform",
      buckets: ["review", "update"],
    });
    expect(parseArgs(["--watch"])).toMatchObject({ watch: 60 });
    expect(parseArgs(["--repos=a/b,c/d"])).toMatchObject({ repos: ["a/b", "c/d"] });
  });
  it("color only on a terminal, and never with NO_COLOR or --no-color", () => {
    expect(parseArgs([], {}, true)).toMatchObject({ color: true });
    expect(parseArgs([], { NO_COLOR: "1" }, true)).toMatchObject({ color: false });
    expect(parseArgs(["--no-color"], {}, true)).toMatchObject({ color: false });
    expect(parseArgs([], {}, false)).toMatchObject({ color: false });
  });
  it("help, version and mistakes", () => {
    expect(parseArgs(["--help"]).command).toBe("help");
    expect(parseArgs(["help"]).command).toBe("help");
    expect(parseArgs(["-v"]).command).toBe("version");
    expect(parseArgs(["deploy"])).toMatchObject({ command: "error", message: expect.stringContaining("Unknown command") });
    expect(parseArgs(["--bucket", "later"])).toMatchObject({ command: "error", message: expect.stringContaining("later") });
    expect(parseArgs(["--team", "X"])).toMatchObject({ command: "error", message: expect.stringContaining("server") });
    expect(parseArgs(["--server", "jw.example"])).toMatchObject({ command: "error" });
    expect(parseArgs(["--watch=3"])).toMatchObject({ command: "error" });
    expect(parseArgs(["--repos", "nope"])).toMatchObject({ command: "error" });
    expect(parseArgs(["--server"])).toMatchObject({ command: "error", message: "--server needs a value" });
  });
});

const NOW = Date.parse("2026-12-08T12:00:00Z");
const payload = (o: Partial<ActionsPayload> = {}): ActionsPayload => ({
  version: 1,
  login: "octo",
  generatedAt: new Date(NOW).toISOString(),
  counts: { review: 1, respond: 0, update: 1, ship: 0 },
  total: 2,
  items: {
    review: [{ bucket: "review", repo: "org/app", number: 7, title: "Add retries", url: "https://github.com/org/app/pull/7", author: "sam", isDraft: false, reasons: ["Review requested from you"], nextStep: "Review it", since: "2026-12-07T12:00:00Z" }],
    respond: [],
    update: [{ bucket: "update", repo: "org/api", number: 9, title: "Bump deps", url: "https://github.com/org/api/pull/9", author: "octo", isDraft: true, reasons: ["Merge conflicts with main"], nextStep: "Resolve the conflicts with main", since: "2026-12-08T11:30:00Z" }],
    ship: [],
  },
  ...o,
});

describe("jetwall rendering", () => {
  it("four buckets, reasons and next steps, no escape codes without color", () => {
    const text = renderActions(payload(), { color: false, now: NOW });
    expect(text).toContain("jetwall · octo  Review 1 · Respond 0 · Update 1 · Ship 0");
    expect(text).toContain("org/app#7  Add retries  ·  24h");
    expect(text).toContain("→ Resolve the conflicts with main");
    expect(text).toContain("(draft)");
    expect(text).toContain("Respond (0)");
    expect(text).not.toContain("\u001b");
  });
  it("clickable links and color on a terminal", () => {
    const text = renderActions(payload(), { color: true, now: NOW });
    expect(text).toContain("\u001b]8;;https://github.com/org/app/pull/7\u001b\\org/app#7");
  });
  it("only the asked-for buckets; all clear; warnings", () => {
    const empty = payload({ counts: { review: 0, respond: 0, update: 0, ship: 0 }, total: 0, items: { review: [], respond: [], update: [], ship: [] }, warnings: ["2 repos are still loading"] });
    const text = renderActions(empty, { color: false, now: NOW, buckets: ["ship"] });
    expect(text).not.toContain("Review (");
    expect(text).toContain("All clear");
    expect(text).toContain("! 2 repos are still loading");
  });
  it("waiting time", () => {
    expect(ago("2026-12-08T11:30:00Z", NOW)).toBe("30m");
    expect(ago("2026-12-06T12:00:00Z", NOW)).toBe("2d");
  });
});
