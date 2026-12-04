import type { PullRequest, Viewer } from "../types";

export const T0 = Date.parse("2026-12-01T12:00:00Z");
export const iso = (hoursAgo: number) => new Date(T0 - hoursAgo * 3_600_000).toISOString();

export const viewer: Viewer = { login: "flynn", avatarUrl: "", name: "Kevin", teams: ["encom/grid"] };

export function pr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    id: "PR_1",
    number: 1,
    title: "Add lightcycle physics",
    url: "https://github.com/encom/grid/pull/1",
    repo: "encom/grid",
    headRefName: "feat/lightcycle",
    baseRefName: "main",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    reviewDecision: "REVIEW_REQUIRED",
    createdAt: iso(48),
    updatedAt: iso(2),
    mergedAt: null,
    additions: 10,
    deletions: 2,
    author: { login: "sam", avatarUrl: "" },
    reviewRequests: [],
    reviews: [],
    ciState: "SUCCESS",
    headOid: "head2",
    lastCommitAt: iso(10),
    reviewThreads: [],
    mergeQueueEntry: null,
    lastEvictedAt: null,
    lastEvictionReason: null,
    ...overrides,
  };
}
