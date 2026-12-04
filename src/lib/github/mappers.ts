/* eslint-disable @typescript-eslint/no-explicit-any */
// Raw GraphQL -> domain mapping. Kept loose on input (`any`) because GitHub's
// payload is validated by shape here rather than by generated types.
import type {
  CiState,
  MergedPullRequest,
  PullRequest,
  QueueEntry,
  RepoMergeQueue,
  RepoSlug,
  ReviewRequest,
} from "../types";

const GHOST = { login: "ghost", avatarUrl: "https://github.com/ghost.png" };

function nodes<T = any>(conn: any): T[] {
  return (conn?.nodes ?? []).filter(Boolean);
}

export function mapPullRequest(raw: any, repo: RepoSlug): PullRequest {
  const lastCommit = nodes(raw.commits)[0]?.commit;
  const reviewRequests: ReviewRequest[] = nodes(raw.reviewRequests)
    .map((n: any) => n.requestedReviewer)
    .filter(Boolean)
    .map((r: any): ReviewRequest | null =>
      r.__typename === "Team"
        ? { kind: "team", org: r.organization?.login ?? repo.split("/")[0], slug: r.slug }
        : r.login
          ? { kind: "user", login: r.login }
          : null,
    )
    .filter((r): r is ReviewRequest => r !== null);

  const evictions = nodes(raw.timelineItems).filter((n: any) => n.createdAt);
  const lastEviction = evictions[evictions.length - 1] ?? null;

  return {
    id: raw.id,
    number: raw.number,
    title: raw.title,
    url: raw.url,
    repo,
    headRefName: raw.headRefName,
    baseRefName: raw.baseRefName,
    isDraft: !!raw.isDraft,
    mergeable: raw.mergeable ?? "UNKNOWN",
    mergeStateStatus: raw.mergeStateStatus ?? "UNKNOWN",
    reviewDecision: raw.reviewDecision ?? null,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    mergedAt: raw.mergedAt ?? null,
    additions: raw.additions ?? 0,
    deletions: raw.deletions ?? 0,
    author: raw.author
      ? { login: raw.author.login, avatarUrl: raw.author.avatarUrl, email: raw.author.email ?? null }
      : GHOST,
    reviewRequests,
    reviews: nodes(raw.reviews).map((r: any) => ({
      author: r.author?.login ?? "ghost",
      state: r.state,
      submittedAt: r.submittedAt ?? null,
      commitOid: r.commit?.oid ?? null,
    })),
    ciState: (lastCommit?.statusCheckRollup?.state ?? null) as CiState,
    headOid: lastCommit?.oid ?? "",
    lastCommitAt: lastCommit?.committedDate ?? raw.createdAt,
    reviewThreads: nodes(raw.reviewThreads).map((t: any) => ({
      id: t.id,
      isResolved: !!t.isResolved,
      isOutdated: !!t.isOutdated,
      path: t.path ?? null,
      comments: nodes(t.comments).map((c: any) => ({
        author: c.author?.login ?? "ghost",
        createdAt: c.createdAt,
        body: c.body ?? "",
        path: c.path ?? null,
        url: c.url,
      })),
    })),
    mergeQueueEntry: raw.mergeQueueEntry
      ? {
          position: raw.mergeQueueEntry.position,
          state: raw.mergeQueueEntry.state,
          estimatedTimeToMerge: raw.mergeQueueEntry.estimatedTimeToMerge ?? null,
          enqueuedAt: raw.mergeQueueEntry.enqueuedAt,
        }
      : null,
    lastEvictedAt: lastEviction?.createdAt ?? null,
    lastEvictionReason: lastEviction?.reason ?? null,
  };
}

export function mapMergeQueue(raw: any, repo: RepoSlug): RepoMergeQueue {
  const mq = raw?.mergeQueue;
  const branch = raw?.defaultBranchRef?.name ?? "main";
  if (!mq) {
    return { repo, branch, enabled: false, url: null, configuration: null, entries: [] };
  }
  const entries: QueueEntry[] = nodes(mq.entries)
    .filter((e: any) => e.pullRequest)
    .map((e: any) => ({
      id: e.id,
      position: e.position,
      state: e.state,
      enqueuedAt: e.enqueuedAt,
      estimatedTimeToMerge: e.estimatedTimeToMerge ?? null,
      solo: !!e.solo,
      headOid: e.headCommit?.oid ?? null,
      ciState: (e.headCommit?.statusCheckRollup?.state ?? null) as CiState,
      enqueuer: e.enqueuer?.login ?? null,
      pullRequest: {
        id: e.pullRequest.id,
        number: e.pullRequest.number,
        title: e.pullRequest.title,
        url: e.pullRequest.url,
        headRefName: e.pullRequest.headRefName,
        additions: e.pullRequest.additions ?? 0,
        deletions: e.pullRequest.deletions ?? 0,
        author: e.pullRequest.author
          ? { login: e.pullRequest.author.login, avatarUrl: e.pullRequest.author.avatarUrl }
          : GHOST,
      },
    }))
    .sort((a, b) => a.position - b.position);
  return {
    repo,
    branch,
    enabled: true,
    url: mq.url ?? null,
    configuration: mq.configuration ?? null,
    entries,
  };
}

export function mapMergedPullRequest(raw: any): MergedPullRequest | null {
  if (!raw?.mergedAt) return null;
  const timeline = nodes(raw.timelineItems);
  const lastOf = (type: string) =>
    timeline.filter((n: any) => n.__typename === type).map((n: any) => n.createdAt as string).pop() ?? null;
  return {
    id: raw.id,
    number: raw.number,
    title: raw.title,
    url: raw.url,
    repo: raw.repository.nameWithOwner as RepoSlug,
    author: raw.author?.login ?? "ghost",
    createdAt: raw.createdAt,
    readyAt: lastOf("ReadyForReviewEvent") ?? raw.createdAt,
    mergedAt: raw.mergedAt,
    additions: raw.additions ?? 0,
    deletions: raw.deletions ?? 0,
    reviews: nodes(raw.reviews)
      .filter((r: any) => r.submittedAt && r.state !== "PENDING")
      .map((r: any) => ({
        author: r.author?.login ?? "ghost",
        submittedAt: r.submittedAt,
        state: r.state,
        comments: r.comments?.totalCount ?? 0,
      })),
    enqueuedAt: lastOf("AddedToMergeQueueEvent"),
  };
}
