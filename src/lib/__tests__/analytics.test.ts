import { describe, expect, it } from "vitest";
import { computeInsights, median, phases, sizeBucket, weekStart } from "../analytics";
import type { MergedPullRequest } from "../types";
import { iso, T0 } from "./fixtures";

function merged(o: Partial<MergedPullRequest> & { readyH: number; mergedH: number }): MergedPullRequest {
  return {
    id: Math.random().toString(36),
    number: 1,
    title: "t",
    url: "u",
    repo: "encom/grid",
    author: "sam",
    createdAt: iso(o.readyH),
    readyAt: iso(o.readyH),
    mergedAt: iso(o.mergedH),
    additions: 40,
    deletions: 5,
    reviews: [],
    enqueuedAt: null,
    ...o,
  };
}

describe("analytics", () => {
  it("median handles odd/even/empty", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it("buckets sizes and weeks", () => {
    expect(sizeBucket(9)).toBe("XS");
    expect(sizeBucket(10)).toBe("S");
    expect(sizeBucket(1000)).toBe("XL");
    expect(weekStart("2026-12-03T10:00:00Z")).toBe("2026-11-30"); // Thursday -> Monday
    expect(weekStart("2026-11-30T00:00:00Z")).toBe("2026-11-30");
  });

  it("splits a PR's life into review wait, active review and queue transit", () => {
    const p = merged({
      readyH: 30,
      mergedH: 0,
      reviews: [{ author: "alan", submittedAt: iso(20), state: "APPROVED", comments: 2 }],
      enqueuedAt: iso(2),
    });
    const ph = phases(p)!;
    expect(ph.waitingForReview).toBeCloseTo(10);
    expect(ph.activeReview).toBeCloseTo(18);
    expect(ph.queueTransit).toBeCloseTo(2);
  });

  it("ignores self-reviews when finding the first review", () => {
    const p = merged({ readyH: 10, mergedH: 0, reviews: [{ author: "sam", submittedAt: iso(9), state: "COMMENTED", comments: 0 }] });
    expect(phases(p)).toBeNull();
  });

  it("computes KPIs, leaderboard and throughput", () => {
    const prs = [
      merged({ readyH: 10, mergedH: 2, reviews: [{ author: "alan", submittedAt: iso(8), state: "APPROVED", comments: 3 }], enqueuedAt: iso(3) }),
      merged({ readyH: 20, mergedH: 4, author: "alan", additions: 600, reviews: [{ author: "lora", submittedAt: iso(16), state: "APPROVED", comments: 1 }] }),
      merged({ readyH: 50, mergedH: 30, reviews: [
        { author: "alan", submittedAt: iso(44), state: "COMMENTED", comments: 4 },
        { author: "alan", submittedAt: iso(40), state: "APPROVED", comments: 0 },
      ] }),
      merged({ readyH: 24 * 40, mergedH: 24 * 35 }), // outside a 30d range
    ];
    const r = computeInsights(prs, 30, T0);
    expect(r.totalMerged).toBe(3);
    expect(r.medianTimeToFirstReview).toBeCloseTo(4); // 2, 4, 6
    expect(r.medianTimeToMerge).toBeCloseTo(16); // 8, 16, 20
    expect(r.avgQueueWait).toBeCloseTo(1);
    expect(r.queuedShare).toBeCloseTo(1 / 3);
    expect(r.leaderboard[0]).toMatchObject({ login: "alan", reviewsGiven: 2, reviewComments: 7, prsAuthored: 1 });
    expect(r.sizeDistribution.find((b) => b.bucket === "S")?.count).toBe(2);
    expect(r.sizeDistribution.find((b) => b.bucket === "L")?.count).toBe(1);
    expect(r.throughput.reduce((a, w) => a + w.merged, 0)).toBe(3);
    expect(r.throughput.length).toBeGreaterThanOrEqual(5);
  });
});
