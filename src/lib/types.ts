import type { RateLimit } from "./rateLimit";
// Normalized domain types. Everything GitHub returns is mapped into these
// shapes once (see lib/github/mappers.ts) so the triage engine, analytics,
// demo fixtures and UI never touch raw GraphQL payloads.

export type RepoSlug = `${string}/${string}`;

export interface Actor {
  login: string;
  avatarUrl: string;
  email?: string | null;
}

export type ReviewState = "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";

export interface Review {
  author: string;
  state: ReviewState;
  submittedAt: string | null;
  commitOid: string | null;
}

export type ReviewRequest =
  | { kind: "user"; login: string }
  | { kind: "team"; org: string; slug: string };

export interface ThreadComment {
  author: string;
  createdAt: string;
  body: string;
  path: string | null;
  url: string;
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  comments: ThreadComment[];
}

/** GitHub's StatusState for the head commit's check rollup. */
export type CiState = "SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED" | null;

export type MergeQueueEntryState = "QUEUED" | "AWAITING_CHECKS" | "MERGEABLE" | "UNMERGEABLE" | "LOCKED";

export interface PrQueueEntry {
  position: number;
  state: MergeQueueEntryState;
  estimatedTimeToMerge: number | null; // seconds
  enqueuedAt: string;
}

export interface PullRequest {
  id: string; // GraphQL node id (used for mutations)
  number: number;
  title: string;
  url: string;
  repo: RepoSlug;
  headRefName: string;
  baseRefName: string;
  isDraft: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus: string;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  additions: number;
  deletions: number;
  author: Actor;
  reviewRequests: ReviewRequest[];
  reviews: Review[];
  ciState: CiState;
  headOid: string;
  lastCommitAt: string;
  reviewThreads: ReviewThread[];
  mergeQueueEntry: PrQueueEntry | null;
  /** Most recent eviction from the merge queue, if any. */
  lastEvictedAt: string | null;
  lastEvictionReason: string | null;
}

export interface Viewer {
  login: string;
  avatarUrl: string;
  name: string | null;
  /** "org/team-slug" identifiers the viewer belongs to. */
  teams: string[];
}

export interface QueueEntry {
  id: string;
  position: number;
  state: MergeQueueEntryState;
  enqueuedAt: string;
  estimatedTimeToMerge: number | null;
  solo: boolean;
  headOid: string | null;
  ciState: CiState;
  enqueuer: string | null;
  pullRequest: {
    id: string;
    number: number;
    title: string;
    url: string;
    headRefName: string;
    additions: number;
    deletions: number;
    author: Actor;
  };
}

export interface RepoMergeQueue {
  repo: RepoSlug;
  branch: string;
  /** false when the repo has no native merge queue: the UI falls back to a virtual "Ready to Land" lane. */
  enabled: boolean;
  url: string | null;
  configuration: {
    mergeMethod: string;
    maximumEntriesToBuild: number;
    minimumEntriesToMerge: number;
    checkResponseTimeout: number;
  } | null;
  entries: QueueEntry[];
}

/** A merged PR with just enough history to compute cycle-time analytics. */
export interface MergedPullRequest {
  id: string;
  number: number;
  title: string;
  url: string;
  repo: RepoSlug;
  author: string;
  createdAt: string;
  /** When the PR left draft (last ReadyForReviewEvent) or createdAt. */
  readyAt: string;
  mergedAt: string;
  additions: number;
  deletions: number;
  reviews: { author: string; submittedAt: string; state: ReviewState; comments: number }[];
  /** Last time the PR was added to the merge queue, if it went through one. */
  enqueuedAt: string | null;
}

export interface PullsPayload {
  /** Null when GitHub couldn't return the signed-in user (see `errors`). */
  viewer: Viewer | null;
  pulls: PullRequest[];
  /** Configured repos not loaded yet: a cold start is spread out to stay under GitHub's per-minute limits. */
  pending?: number;
  /** Configured repos this user's token can't see: left out, since repo data is shared across users. */
  hidden?: number;
  /** Recently merged PRs (last few per repo) for "Merging and recently merged". */
  recentlyMerged: PullRequest[];
  errors: string[];
  /** Latest GitHub GraphQL budget seen for this token (null when no call was made). */
  rateLimit?: RateLimit | null;
  /** GitHub refused recent calls for rate-limit reasons: this is cached data until `resumesAt`. */
  rateLimited?: boolean;
  /** ISO time the server will call GitHub again. */
  resumesAt?: string | null;
  /** Which feature's GitHub call was refused, when `rateLimited`. */
  limitedBy?: GitHubFeature | null;
}

export interface QueuesPayload {
  queues: RepoMergeQueue[];
  errors: string[];
  /** Latest GitHub GraphQL budget seen for this token (null when no call was made). */
  rateLimit?: RateLimit | null;
  /** GitHub refused recent calls for rate-limit reasons: this is cached data until `resumesAt`. */
  rateLimited?: boolean;
  /** ISO time the server will call GitHub again. */
  resumesAt?: string | null;
  /** Which feature's GitHub call was refused, when `rateLimited`. */
  limitedBy?: GitHubFeature | null;
}

/** The parts of jetwall that call GitHub, for naming the one that hit a rate limit. */
export type GitHubFeature = "pulls" | "queues" | "history";

export interface HistoryPayload {
  merged: MergedPullRequest[];
  /** Repos whose history for this range didn't load (yet): retried on the next request. */
  missingRepos?: string[];
  /** ISO time a retry of `missingRepos` is expected to succeed. */
  retryAt?: string | null;
  /** Requested repos this user's token can't see: left out. */
  hidden?: number;
  errors: string[];
  /** Latest GitHub GraphQL budget seen for this token (null when no call was made). */
  rateLimit?: RateLimit | null;
  /** GitHub refused recent calls for rate-limit reasons: this is cached data until `resumesAt`. */
  rateLimited?: boolean;
  /** ISO time the server will call GitHub again. */
  resumesAt?: string | null;
  /** Which feature's GitHub call was refused, when `rateLimited`. */
  limitedBy?: GitHubFeature | null;
}

/** GET/POST /api/repos: the instance's shared repo list, as this user sees it. */
export interface SharedReposPayload {
  /** "none" when there's no shared store: repos live in each browser. */
  backend: "kubernetes" | "file" | "none";
  /** Shared repos this user's token can see (canonical names). */
  repos: RepoSlug[];
  /** Each visible repo with the team that owns it (null: no team yet). */
  owners?: { repo: RepoSlug; ownerTeamId: string | null; ownerTeamName: string | null }[];
  /** Shared repos this user can't see. */
  hidden: number;
  /** Shared repos whose access couldn't be checked yet (e.g. rate limited). */
  unchecked: number;
  /** May remove shared repos (JETWALL_ADMINS; everyone when unset). */
  canRemove: boolean;
  location: string | null;
  /** POST: requested repos that weren't added because this user can't see them (or they don't exist). */
  rejected?: RepoSlug[];
}
