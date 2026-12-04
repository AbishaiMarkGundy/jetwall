import { describe, expect, it } from "vitest";
import {
  applyRankChange,
  EMPTY_PRIORITIES,
  parsePriorities,
  parseRankChange,
  pruneCandidates,
  prunePriorities,
  rankPulls,
  reasonError,
  RankError,
  stageOf,
  type Placement,
  type Priorities,
  type PriorityItem,
  type RankChange,
} from "../mergeRank";
import type { PullRequest } from "../types";
import { iso, pr } from "./fixtures";

const approved = (h: number) => ({ reviewDecision: "APPROVED" as const, reviews: [{ author: "rinzler", state: "APPROVED" as const, submittedAt: iso(h), commitOid: "head2" }] });
const p = (n: number, o: Partial<PullRequest> = {}) => pr({ id: `PR_${n}`, number: n, ...o });

const item = (prId: string, extra: Partial<PriorityItem> = {}): PriorityItem => ({
  prId,
  repo: "encom/grid",
  number: Number(prId.split("_")[1]),
  title: prId,
  author: "sam",
  by: "quorra",
  at: iso(1),
  reason: "Customers are blocked on this one",
  history: [],
  ...extra,
});

describe("rankPulls", () => {
  const queued2 = p(1, { mergeQueueEntry: { position: 2, state: "QUEUED", estimatedTimeToMerge: null, enqueuedAt: iso(1) } });
  const queued1 = p(2, { mergeQueueEntry: { position: 1, state: "AWAITING_CHECKS", estimatedTimeToMerge: 60, enqueuedAt: iso(2) } });
  const readyNew = p(3, { ...approved(1), lastCommitAt: iso(5) });
  const readyOld = p(4, { ...approved(30), lastCommitAt: iso(40) });
  const approvedRed = p(5, { ...approved(3), ciState: "FAILURE" });
  const approvedConflict = p(6, { ...approved(4), mergeable: "CONFLICTING" });
  const review = p(7, { ciState: "PENDING", createdAt: iso(10) });
  const reviewOlder = p(8, { createdAt: iso(70) });
  const author = p(9, { reviewDecision: "CHANGES_REQUESTED" });
  const failing = p(10, { ciState: "ERROR", createdAt: iso(90) });
  const merged = p(11, { ...approved(1), mergedAt: iso(0.5) });
  const draft = p(12, { isDraft: true });

  it("orders by stage, oldest wait first, with GitHub's queue order kept", () => {
    const rows = rankPulls([author, review, readyNew, failing, approvedConflict, queued2, readyOld, approvedRed, reviewOlder, queued1], []);
    expect(rows.map((r) => r.pr.number)).toEqual([2, 1, 4, 3, 6, 5, 8, 7, 10, 9]);
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(rows.map((r) => r.stage)).toEqual([
      "in-queue", "in-queue", "ready", "ready", "approved-blocked", "approved-blocked", "awaiting-review", "awaiting-review", "waiting-on-author", "waiting-on-author",
    ]);
    expect(rows.every((r) => r.band === "auto")).toBe(true);
  });

  it("waits are measured from the approval / last push for ready PRs, from creation otherwise", () => {
    // Approved 1h ago but pushed 5h ago: ready since 1h ago (the later). The other: since 30h ago.
    const rows = rankPulls([readyNew, readyOld], []);
    expect(rows.map((r) => r.since)).toEqual([iso(30), iso(1)]);
    expect(rankPulls([review], [])[0].since).toBe(iso(10));
  });

  it("puts prioritized PRs first, in the manual order, whatever their stage", () => {
    const rows = rankPulls([readyOld, author, review, queued1], [item("PR_7"), item("PR_9")]);
    expect(rows.map((r) => [r.pr.number, r.band])).toEqual([
      [7, "prioritized"],
      [9, "prioritized"],
      [2, "auto"],
      [4, "auto"],
    ]);
    expect(rows[0].priority?.reason).toBe("Customers are blocked on this one");
  });

  it("keeps native merge-queue rows where GitHub put them, even when prioritized", () => {
    const rows = rankPulls([review, queued2, queued1], [item("PR_1"), item("PR_7")]);
    expect(rows.map((r) => [r.pr.number, r.band])).toEqual([
      [7, "prioritized"],
      [2, "auto"],
      [1, "auto"],
    ]);
    expect(rows[2].priority?.prId).toBe("PR_1"); // its reason still shows
  });

  it("leaves out merged, closed (absent) and draft PRs", () => {
    const rows = rankPulls([merged, draft, review], [item("PR_11"), item("PR_99")]);
    expect(rows.map((r) => r.pr.number)).toEqual([7]);
    expect(stageOf(failing)).toBe("waiting-on-author");
  });
});

const NOW = "2026-12-04T12:00:00.000Z";
const bump = (prId: string, placement: Placement, baseRev: number, reason = "Unblocks the release train this week"): RankChange => ({
  action: "bump",
  prId,
  repo: "encom/grid",
  number: Number(prId.split("_")[1]),
  title: prId,
  author: "sam",
  reason,
  placement,
  baseRev,
});
const anyone = { login: "quorra", approver: false };

describe("applyRankChange", () => {
  it("first bump moves a PR into Prioritized; later bumps reorder, each with its reason", () => {
    let s: Priorities = EMPTY_PRIORITIES;
    s = applyRankChange(s, bump("PR_1", { top: true }, 0), anyone, NOW);
    s = applyRankChange(s, bump("PR_2", { top: true }, 1), anyone, NOW);
    s = applyRankChange(s, bump("PR_3", { above: "PR_1" }, 2), anyone, NOW);
    expect(s.items.map((i) => i.prId)).toEqual(["PR_2", "PR_3", "PR_1"]);
    s = applyRankChange(s, bump("PR_1", { top: true }, 3, "Security fix, needs to ship today"), { login: "alan", approver: false }, NOW);
    expect(s.items.map((i) => i.prId)).toEqual(["PR_1", "PR_2", "PR_3"]);
    expect(s.items[0]).toMatchObject({ by: "alan", reason: "Security fix, needs to ship today" });
    expect(s.items[0].history.map((e) => e.by)).toEqual(["quorra", "alan"]);
    expect(s.rev).toBe(4);
    expect(s.audit).toHaveLength(4);
  });

  it("refuses a stale rev, moving down via bump, and a missing anchor", () => {
    const s = applyRankChange(applyRankChange(EMPTY_PRIORITIES, bump("PR_1", { top: true }, 0), anyone, NOW), bump("PR_2", { top: true }, 1), anyone, NOW);
    const err = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e as RankError;
      }
      throw new Error("expected a RankError");
    };
    expect(err(() => applyRankChange(s, bump("PR_3", { top: true }, 1), anyone, NOW)).status).toBe(409);
    // Order is PR_2, PR_1.
    expect(err(() => applyRankChange(s, bump("PR_2", { above: "PR_1" }, 2), anyone, NOW)).message).toMatch(/already there/);
    const three = applyRankChange(s, bump("PR_3", { top: true }, 2), anyone, NOW); // PR_3, PR_2, PR_1
    expect(err(() => applyRankChange(three, bump("PR_3", { above: "PR_1" }, 3), anyone, NOW)).message).toMatch(/move it down/);
    expect(err(() => applyRankChange(s, bump("PR_3", { above: "PR_9" }, 2), anyone, NOW)).status).toBe(400);
  });

  it("move down swaps with the next one; remove drops it", () => {
    let s = applyRankChange(EMPTY_PRIORITIES, bump("PR_1", { top: true }, 0), anyone, NOW);
    s = applyRankChange(s, bump("PR_2", { above: "PR_1" }, 1), anyone, NOW);
    s = applyRankChange(s, { action: "move-down", prId: "PR_2", reason: "can wait", baseRev: 2 }, anyone, NOW);
    expect(s.items.map((i) => i.prId)).toEqual(["PR_1", "PR_2"]);
    s = applyRankChange(s, { action: "remove", prId: "PR_1", reason: "shipped differently", baseRev: 3 }, anyone, NOW);
    expect(s.items.map((i) => i.prId)).toEqual(["PR_2"]);
    expect(s.audit.map((a) => a.action)).toEqual(["bump", "bump", "move-down", "remove"]);
  });
});

describe("validation and storage", () => {
  it("reasons are trimmed and must be 15–500 characters", () => {
    expect(reasonError("   ")).toMatch(/Write why/);
    expect(reasonError("too short")).toMatch(/at least 15/);
    expect(reasonError("  exactly fifteen ".padEnd(20))).toBeNull();
    expect(reasonError("x".repeat(501))).toMatch(/under 500/);
    expect(parseRankChange({ action: "bump", prId: "PR_1", repo: "encom/grid", number: 1, reason: "fine reason here!!", placement: { side: 1 }, baseRev: 0 })).toEqual({
      error: expect.stringMatching(/placement/),
    });
  });

  it("parses old or junk docs without throwing", () => {
    expect(parsePriorities(undefined)).toEqual(EMPTY_PRIORITIES);
    const parsed = parsePriorities({ rev: 4, items: [item("PR_1"), item("PR_1"), { prId: "x" }, null], recent: [{ ...item("PR_2"), state: "MERGED", finishedAt: NOW }], audit: [{ nope: 1 }] });
    expect(parsed.rev).toBe(4);
    expect(parsed.items.map((i) => i.prId)).toEqual(["PR_1"]);
    expect(parsed.recent).toHaveLength(1);
    expect(parsed.audit).toEqual([]);
  });

  it("prunes finished PRs into Recently merged, and finds candidates from page data", () => {
    const s: Priorities = { ...EMPTY_PRIORITIES, rev: 2, items: [item("PR_1"), item("PR_2"), item("PR_3", { repo: "encom/other" })] };
    const next = prunePriorities(s, [{ prId: "PR_1", state: "MERGED" }], "flynn", NOW);
    expect(next.items.map((i) => i.prId)).toEqual(["PR_2", "PR_3"]);
    expect(next.recent[0]).toMatchObject({ prId: "PR_1", state: "MERGED", reason: "Customers are blocked on this one" });
    expect(next.audit[0]).toMatchObject({ action: "prune", pr: "encom/grid#1", reason: "merged" });
    expect(prunePriorities(s, [], "flynn", NOW)).toBe(s);
    // PR_1 merged; PR_2 is still open; PR_3's repo isn't loaded, so we can't tell.
    expect(pruneCandidates(s.items, [p(2)], [p(1)], ["encom/grid"])).toEqual(["PR_1"]);
  });
});
