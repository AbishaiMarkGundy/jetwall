import { describe, expect, it } from "vitest";
import { classifyPR, isApproved, isInvolved, triage, unaddressedThreads, authorRepliedThreads } from "../triage";
import { iso, pr, viewer } from "./fixtures";

const thread = (authors: string[], isResolved = false) => ({
  id: `T_${authors.join("_")}`,
  isResolved,
  isOutdated: false,
  path: "src/grid.ts",
  comments: authors.map((a, i) => ({ author: a, createdAt: iso(20 - i), body: "...", path: "src/grid.ts", url: "u" })),
});

describe("classifyPR", () => {
  it("IN_MERGE_QUEUE wins over everything", () => {
    const p = pr({
      author: { login: "flynn", avatarUrl: "" },
      mergeQueueEntry: { position: 2, state: "AWAITING_CHECKS", estimatedTimeToMerge: 600, enqueuedAt: iso(1) },
    });
    expect(classifyPR(p, viewer)).toBe("IN_MERGE_QUEUE");
  });

  it("NEEDS_REVIEW when the viewer is directly requested", () => {
    expect(classifyPR(pr({ reviewRequests: [{ kind: "user", login: "flynn" }] }), viewer)).toBe("NEEDS_REVIEW");
  });

  it("NEEDS_REVIEW when one of the viewer's teams is requested", () => {
    const p = pr({ reviewRequests: [{ kind: "team", org: "encom", slug: "grid" }] });
    expect(classifyPR(p, viewer)).toBe("NEEDS_REVIEW");
  });

  it("not NEEDS_REVIEW if the viewer already reviewed the head commit", () => {
    const p = pr({
      reviewRequests: [{ kind: "team", org: "encom", slug: "grid" }],
      reviews: [{ author: "flynn", state: "COMMENTED", submittedAt: iso(1), commitOid: "head2" }],
    });
    expect(classifyPR(p, viewer)).toBe("WATCHING");
  });

  it("REVIEWER_COURT when the author replied last on the viewer's unresolved thread", () => {
    const p = pr({
      reviews: [{ author: "flynn", state: "CHANGES_REQUESTED", submittedAt: iso(20), commitOid: "head2" }],
      lastCommitAt: iso(30),
      reviewThreads: [thread(["flynn", "sam"])],
    });
    expect(classifyPR(p, viewer)).toBe("REVIEWER_COURT");
  });

  it("REVIEWER_COURT when the author pushed commits after the viewer's review", () => {
    const p = pr({
      reviews: [{ author: "flynn", state: "CHANGES_REQUESTED", submittedAt: iso(20), commitOid: "head1" }],
      lastCommitAt: iso(5),
    });
    expect(classifyPR(p, viewer)).toBe("REVIEWER_COURT");
  });

  it("WATCHING when the viewer reviewed and nothing changed", () => {
    const p = pr({
      reviews: [{ author: "flynn", state: "APPROVED", submittedAt: iso(5), commitOid: "head2" }],
      reviewThreads: [thread(["flynn", "sam"], true), thread(["flynn"])],
    });
    expect(classifyPR(p, viewer)).toBe("WATCHING");
  });

  it("WAITING_ON_AUTHOR for the viewer's own PR with unresolved threads / failing CI", () => {
    const p = pr({ author: { login: "flynn", avatarUrl: "" }, ciState: "FAILURE", reviewThreads: [thread(["sam"])] });
    expect(classifyPR(p, viewer)).toBe("WAITING_ON_AUTHOR");
  });

  it("READY_TO_MERGE for the viewer's approved, green PR", () => {
    const p = pr({ author: { login: "flynn", avatarUrl: "" }, reviewDecision: "APPROVED" });
    expect(classifyPR(p, viewer)).toBe("READY_TO_MERGE");
  });

  it("own PR approved but conflicting stays WAITING_ON_AUTHOR", () => {
    const p = pr({ author: { login: "flynn", avatarUrl: "" }, reviewDecision: "APPROVED", mergeable: "CONFLICTING" });
    expect(classifyPR(p, viewer)).toBe("WAITING_ON_AUTHOR");
  });

  it("drafts by the viewer are never READY_TO_MERGE", () => {
    const p = pr({ author: { login: "flynn", avatarUrl: "" }, reviewDecision: "APPROVED", isDraft: true });
    expect(classifyPR(p, viewer)).toBe("WAITING_ON_AUTHOR");
  });

  it("uninvolved PRs are READY_TO_MERGE when landable, else OTHER", () => {
    expect(classifyPR(pr({ reviewDecision: "APPROVED" }), viewer)).toBe("READY_TO_MERGE");
    expect(classifyPR(pr(), viewer)).toBe("OTHER");
  });

  it("is case-insensitive on logins", () => {
    expect(classifyPR(pr({ reviewRequests: [{ kind: "user", login: "FLYNN" }] }), viewer)).toBe("NEEDS_REVIEW");
  });
});

describe("helpers", () => {
  it("isApproved falls back to latest-review-per-reviewer when no review policy", () => {
    const base = { reviewDecision: null } as const;
    expect(isApproved(pr({ ...base, reviews: [{ author: "a", state: "APPROVED", submittedAt: iso(3), commitOid: "x" }] }))).toBe(true);
    expect(
      isApproved(
        pr({
          ...base,
          reviews: [
            { author: "a", state: "APPROVED", submittedAt: iso(3), commitOid: "x" },
            { author: "b", state: "CHANGES_REQUESTED", submittedAt: iso(2), commitOid: "x" },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      isApproved(
        pr({
          ...base,
          reviews: [
            { author: "b", state: "CHANGES_REQUESTED", submittedAt: iso(3), commitOid: "x" },
            { author: "b", state: "APPROVED", submittedAt: iso(1), commitOid: "y" },
          ],
        }),
      ),
    ).toBe(true);
  });

  it("splits unresolved threads by who spoke last", () => {
    const p = pr({ reviewThreads: [thread(["flynn"]), thread(["flynn", "sam"]), thread(["x", "sam"], true)] });
    expect(unaddressedThreads(p)).toHaveLength(1);
    expect(authorRepliedThreads(p)).toHaveLength(1);
  });

  it("isInvolved covers author, requested, reviewer and thread participant", () => {
    expect(isInvolved(pr(), viewer)).toBe(false);
    expect(isInvolved(pr({ reviewThreads: [thread(["flynn"])] }), viewer)).toBe(true);
  });

  it("triage places every PR exactly once and sorts the queue by position", () => {
    const q = (n: number, pos: number) =>
      pr({ id: `q${n}`, number: n, mergeQueueEntry: { position: pos, state: "QUEUED", estimatedTimeToMerge: null, enqueuedAt: iso(1) } });
    const pulls = [q(1, 3), q(2, 1), pr({ id: "x" }), q(3, 2)];
    const t = triage(pulls, viewer);
    expect(t.IN_MERGE_QUEUE.map((p) => p.number)).toEqual([2, 3, 1]);
    expect(Object.values(t).flat()).toHaveLength(pulls.length);
  });
});
