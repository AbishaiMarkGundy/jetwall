import { describe, expect, it } from "vitest";
import { DEFAULT_SLA } from "../config";
import { crossedInWindow, dueNudges, followUpNudges, suggestNudge } from "../nudges";
import { buildNudgeMessage } from "../slack/blocks";
import { iso, pr, T0, viewer } from "./fixtures";

const c = (author: string, hoursAgo: number) => ({
  author,
  createdAt: iso(hoursAgo),
  body: "please rename",
  path: "a.ts",
  url: `https://x/${author}/${hoursAgo}`,
});
const th = (id: string, ...comments: ReturnType<typeof c>[]) => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "a.ts",
  comments,
});

describe("crossedInWindow", () => {
  const W = 60 * 60_000;
  it("fires only inside the window after the threshold", () => {
    expect(crossedInWindow(iso(24.5), 24, T0, W, 0)).toBe(true);
    expect(crossedInWindow(iso(23.5), 24, T0, W, 0)).toBe(false);
    expect(crossedInWindow(iso(25.5), 24, T0, W, 0)).toBe(false);
  });
  it("repeats every N hours", () => {
    expect(crossedInWindow(iso(48.5), 24, T0, W, 24)).toBe(true);
    expect(crossedInWindow(iso(47.5), 24, T0, W, 24)).toBe(false);
  });
});

describe("dueNudges", () => {
  const opts = { now: T0, windowMinutes: 60, repeatEveryHours: 24 };

  it("stale PR alert pings requested reviewers once idle crosses the SLA", () => {
    const p = pr({
      createdAt: iso(30),
      lastCommitAt: iso(24.4),
      reviewRequests: [{ kind: "user", login: "alan" }, { kind: "team", org: "encom", slug: "grid" }],
    });
    const [n] = dueNudges([p], DEFAULT_SLA, opts);
    expect(n.kind).toBe("STALE_PR");
    expect(n.recipients).toEqual(["alan"]);
    expect(n.teams).toEqual(["encom/grid"]);
    expect(dueNudges([{ ...p, lastCommitAt: iso(20) }], DEFAULT_SLA, opts)).toHaveLength(0);
  });

  it('stale: "all" reminds about every currently stale PR, whatever the window (the daily run)', () => {
    const req = { reviewRequests: [{ kind: "user" as const, login: "alan" }] };
    const stale = [
      pr({ id: "a", number: 1, createdAt: iso(200), lastCommitAt: iso(100), ...req }),
      pr({ id: "b", number: 2, createdAt: iso(60), lastCommitAt: iso(25), ...req }),
    ];
    const fresh = pr({ id: "c", number: 3, createdAt: iso(30), lastCommitAt: iso(3), ...req });
    const draft = pr({ id: "d", number: 4, createdAt: iso(200), lastCommitAt: iso(100), isDraft: true, ...req });
    const queued = pr({ id: "e", number: 5, createdAt: iso(200), lastCommitAt: iso(100), mergeQueueEntry: { position: 1, state: "QUEUED", enqueuedAt: iso(1) } as never, ...req });
    const all = [...stale, fresh, draft, queued];
    // The hourly window only catches PRs crossing the SLA just now.
    expect(dueNudges(all, DEFAULT_SLA, { ...opts, kinds: ["STALE_PR"] })).toHaveLength(0);
    const daily = dueNudges(all, DEFAULT_SLA, { ...opts, kinds: ["STALE_PR"], staleMode: "all" });
    expect(daily.map((n) => n.number)).toEqual([1, 2]);
    expect(daily.every((n) => n.kind === "STALE_PR")).toBe(true);
  });

  it("kinds / excludeKinds pick which nudges a run sends", () => {
    const p = pr({
      createdAt: iso(50),
      lastCommitAt: iso(24.4),
      reviewRequests: [{ kind: "user", login: "alan" }],
      reviewThreads: [th("t1", c("lora", 24.2))],
    });
    expect(dueNudges([p], DEFAULT_SLA, opts).map((n) => n.kind).sort()).toEqual(["STALE_PR", "UNADDRESSED_COMMENTS"]);
    expect(dueNudges([p], DEFAULT_SLA, { ...opts, excludeKinds: ["STALE_PR"] }).map((n) => n.kind)).toEqual(["UNADDRESSED_COMMENTS"]);
    expect(dueNudges([p], DEFAULT_SLA, { ...opts, kinds: ["STALE_PR"] }).map((n) => n.kind)).toEqual(["STALE_PR"]);
  });

  it("unaddressed comments ping the author", () => {
    const p = pr({ lastCommitAt: iso(40), createdAt: iso(50), reviewThreads: [th("t1", c("alan", 24.2))] });
    const due = dueNudges([p], DEFAULT_SLA, opts);
    expect(due.map((n) => n.kind)).toEqual(["UNADDRESSED_COMMENTS"]);
    expect(due[0].recipients).toEqual(["sam"]);
    expect(due[0].threads?.[0].url).toContain("alan");
  });

  it("reviewer follow-up pings each reviewer the author replied to", () => {
    const p = pr({
      lastCommitAt: iso(40),
      createdAt: iso(50),
      reviewThreads: [th("t1", c("alan", 30), c("sam", 8.3)), th("t2", c("lora", 30), c("sam", 8.5))],
    });
    const due = dueNudges([p], DEFAULT_SLA, opts);
    expect(due.map((n) => [n.kind, n.recipients[0]])).toEqual([
      ["REVIEWER_FOLLOW_UP", "alan"],
      ["REVIEWER_FOLLOW_UP", "lora"],
    ]);
  });

  it("queue blocker fires for a fresh eviction and for an unmergeable entry", () => {
    const evicted = pr({ lastEvictedAt: iso(0.2), lastEvictionReason: "FAILED_CHECKS" });
    const old = pr({ lastEvictedAt: iso(5) });
    const stuck = pr({
      mergeQueueEntry: { position: 1, state: "UNMERGEABLE", estimatedTimeToMerge: null, enqueuedAt: iso(0.5) },
    });
    expect(dueNudges([evicted], DEFAULT_SLA, opts).map((n) => n.kind)).toEqual(["QUEUE_BLOCKER"]);
    expect(dueNudges([old], DEFAULT_SLA, opts)).toHaveLength(0);
    expect(dueNudges([stuck], DEFAULT_SLA, opts)[0].queue?.position).toBe(1);
  });

  it("skips drafts", () => {
    expect(dueNudges([pr({ isDraft: true, lastEvictedAt: iso(0.1) })], DEFAULT_SLA, opts)).toHaveLength(0);
  });
});

describe("suggestNudge", () => {
  it("authors chase reviewers who owe a reply", () => {
    const mine = pr({ author: { login: "flynn", avatarUrl: "" }, reviewThreads: [th("t", c("alan", 5), c("flynn", 1))] });
    const n = suggestNudge(mine, viewer, T0)!;
    expect(n.kind).toBe("REVIEWER_FOLLOW_UP");
    expect(n.recipients).toEqual(["alan"]);
  });

  it("authors with pending requests send a stale alert", () => {
    const mine = pr({ author: { login: "flynn", avatarUrl: "" }, reviewRequests: [{ kind: "user", login: "alan" }] });
    expect(suggestNudge(mine, viewer, T0)?.kind).toBe("STALE_PR");
  });

  it("reviewers chase authors on unaddressed threads", () => {
    const theirs = pr({ reviewThreads: [th("t", c("flynn", 5))] });
    expect(suggestNudge(theirs, viewer, T0)?.recipients).toEqual(["sam"]);
  });

  it("returns null when there is nobody to nudge", () => {
    expect(suggestNudge(pr(), viewer, T0)).toBeNull();
  });

  it("ignores threads the author started themselves", () => {
    expect(followUpNudges(pr({ reviewThreads: [th("t", c("sam", 5), c("x", 3), c("sam", 1))] }))).toHaveLength(0);
  });
});

describe("buildNudgeMessage", () => {
  it("renders mentions, deep links and escapes user text", () => {
    const n = suggestNudge(pr({ title: "<script> & co", reviewThreads: [th("t", c("flynn", 5))] }), viewer, T0)!;
    const msg = buildNudgeMessage(n, ["<@U1>"], { appUrl: "https://jw.dev/" });
    const json = JSON.stringify(msg);
    expect(msg.text).toContain("<@U1>");
    expect(json).toContain("&lt;script&gt; &amp; co");
    expect(json).toContain("https://x/flynn/5");
    expect(json).toContain("https://jw.dev/inbox");
  });
});
