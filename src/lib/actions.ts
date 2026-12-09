// "What do I need to do?": one list of action items for a person (or a team), shared by
// the MCP tool `my_action_items`, GET /api/v1/me/actions and the `jetwall todo` CLI.
// Pure: no I/O, so the CLI can bundle it.
//
//   review   review requested from you (or your team); new commits since you reviewed
//   respond  your PRs: changes requested, or review threads where a reviewer spoke last
//   update   your PRs: merge conflicts, failing CI, branch behind, evicted from the queue
//   ship     your PRs: approved and green, not merged or queued yet
//
// A PR can be in more than one bucket (e.g. respond to comments *and* fix CI).

import { hasChangesRequested, isAuthoredBy, isReviewRequestedFrom, type Perspective } from "./sections";
import { isCiFailing, isReadyToLand, unaddressedThreads } from "./triage";
import type { PullRequest } from "./types";

export const BUCKETS = ["review", "respond", "update", "ship"] as const;
export type Bucket = (typeof BUCKETS)[number];

export const BUCKET_LABEL: Record<Bucket, string> = {
  review: "Review",
  respond: "Respond",
  update: "Update",
  ship: "Ship",
};

export const BUCKET_HINT: Record<Bucket, string> = {
  review: "PRs waiting on your review",
  respond: "Your PRs with feedback to answer",
  update: "Your PRs that need a fix before they can merge",
  ship: "Your PRs that are approved and green",
};

export interface ActionItem {
  bucket: Bucket;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  isDraft: boolean;
  /** Why it's here, in words. */
  reasons: string[];
  /** The one thing to do about it. */
  nextStep: string;
  /** Waiting since (ISO): oldest first within a bucket. */
  since: string;
}

export interface ActionList {
  counts: Record<Bucket, number>;
  total: number;
  items: Record<Bucket, ActionItem[]>;
}

const lc = (s: string) => s.toLowerCase();
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const latest = (xs: (string | null | undefined)[]) => xs.filter((x): x is string => !!x).sort().pop() ?? null;

function item(pr: PullRequest, bucket: Bucket, reasons: string[], nextStep: string, since: string): ActionItem {
  return { bucket, repo: pr.repo, number: pr.number, title: pr.title, url: pr.url, author: pr.author.login, isDraft: pr.isDraft, reasons, nextStep, since };
}

/** Reviews someone in the perspective submitted (not the author's own). */
function myReviews(pr: PullRequest, p: Perspective) {
  return pr.reviews.filter((r) => r.state !== "PENDING" && r.submittedAt && p.logins.has(lc(r.author)) && lc(r.author) !== lc(pr.author.login));
}

function reviewItem(pr: PullRequest, p: Perspective): ActionItem | null {
  if (pr.isDraft || pr.mergedAt) return null;
  if (isReviewRequestedFrom(pr, p)) {
    const teams = pr.reviewRequests.filter((r) => r.kind === "team" && p.teams.has(lc(`${r.org}/${r.slug}`))).map((r) => (r.kind === "team" ? `${r.org}/${r.slug}` : ""));
    const people = pr.reviewRequests.filter((r) => r.kind === "user" && p.logins.has(lc(r.login))).map((r) => (r.kind === "user" ? r.login : ""));
    const from = p.isTeam ? [...people, ...teams].join(", ") || p.label : teams.length && !people.length ? `your team ${teams.join(", ")}` : "you";
    const reviewed = myReviews(pr, p).length > 0;
    return item(pr, "review", [`Review requested from ${from}`], reviewed ? "Re-review the latest changes" : "Review it", pr.lastCommitAt || pr.createdAt);
  }
  if (isAuthoredBy(pr, p) && !p.isTeam) return null;
  // Reviewed before, and the author pushed since: worth another look.
  const mine = myReviews(pr, p);
  const lastReview = latest(mine.map((r) => r.submittedAt));
  if (lastReview && pr.lastCommitAt > lastReview && !isAuthoredBy(pr, p)) {
    return item(pr, "review", ["New commits since your review"], "Look at what changed since your review", pr.lastCommitAt);
  }
  return null;
}

function respondItem(pr: PullRequest): ActionItem | null {
  const reasons: string[] = [];
  const steps: string[] = [];
  let since: string | null = null;
  if (hasChangesRequested(pr)) {
    const blocking = pr.reviews.filter((r) => r.state === "CHANGES_REQUESTED" && r.submittedAt);
    const at = latest(blocking.map((r) => r.submittedAt));
    // Pushed since the last "changes requested": the ball is back with the reviewers.
    if (!at || pr.lastCommitAt <= at) {
      const who = [...new Set(blocking.map((r) => r.author))];
      reasons.push(`Changes requested${who.length ? ` by ${who.join(", ")}` : ""}`);
      steps.push("make the requested changes and push");
      since = at;
    }
  }
  const threads = unaddressedThreads(pr);
  if (threads.length) {
    const paths = [...new Set(threads.map((t) => t.path).filter((x): x is string => !!x))];
    reasons.push(`${plural(threads.length, "review thread")} waiting on your reply`);
    steps.push(`reply to ${plural(threads.length, "thread")}${paths.length ? ` (${paths.slice(0, 2).join(", ")}${paths.length > 2 ? ", …" : ""})` : ""}`);
    const oldest = threads.map((t) => t.comments[t.comments.length - 1].createdAt).sort()[0];
    since = since && since < oldest ? since : oldest;
  }
  if (!reasons.length) return null;
  const next = steps.join(", then ");
  return item(pr, "respond", reasons, next[0].toUpperCase() + next.slice(1), since ?? pr.updatedAt);
}

function updateItem(pr: PullRequest): ActionItem | null {
  const reasons: string[] = [];
  const steps: string[] = [];
  if (pr.mergeable === "CONFLICTING") {
    reasons.push(`Merge conflicts with ${pr.baseRefName}`);
    steps.push(`resolve the conflicts with ${pr.baseRefName}`);
  }
  if (isCiFailing(pr)) {
    reasons.push("CI is failing");
    steps.push("fix the failing checks");
  }
  if (pr.mergeStateStatus === "BEHIND" && pr.mergeable !== "CONFLICTING") {
    reasons.push(`Branch is behind ${pr.baseRefName}`);
    steps.push(`update the branch from ${pr.baseRefName}`);
  }
  const evicted = !pr.mergeQueueEntry && pr.lastEvictedAt && pr.lastEvictedAt >= pr.lastCommitAt;
  if (evicted) {
    reasons.push(`Removed from the merge queue${pr.lastEvictionReason ? `: ${pr.lastEvictionReason}` : ""}`);
    steps.push("fix it and add it back to the queue");
  }
  if (!reasons.length) return null;
  const next = steps.join(", then ");
  return item(pr, "update", reasons, next[0].toUpperCase() + next.slice(1), (evicted ? pr.lastEvictedAt : null) ?? pr.lastCommitAt ?? pr.updatedAt);
}

function shipItem(pr: PullRequest): ActionItem | null {
  if (!isReadyToLand(pr) || pr.mergeStateStatus === "BEHIND") return null;
  const approvedAt = latest(pr.reviews.filter((r) => r.state === "APPROVED").map((r) => r.submittedAt));
  return item(pr, "ship", ["Approved, CI green, no conflicts"], "Merge it, or add it to the merge queue", approvedAt ?? pr.updatedAt);
}

/** Everything `p` (you, or a team) should do next, by bucket, longest-waiting first. */
export function actionItems(pulls: readonly PullRequest[], p: Perspective): ActionList {
  const items: Record<Bucket, ActionItem[]> = { review: [], respond: [], update: [], ship: [] };
  for (const pr of pulls) {
    if (pr.mergedAt) continue;
    const r = reviewItem(pr, p);
    if (r) items.review.push(r);
    if (!isAuthoredBy(pr, p)) continue;
    const resp = respondItem(pr);
    if (resp) items.respond.push(resp);
    const up = updateItem(pr);
    if (up) items.update.push(up);
    if (!resp && !up) {
      const s = shipItem(pr);
      if (s) items.ship.push(s);
    }
  }
  for (const b of BUCKETS) items[b].sort((x, y) => x.since.localeCompare(y.since) || x.repo.localeCompare(y.repo) || x.number - y.number);
  const counts = Object.fromEntries(BUCKETS.map((b) => [b, items[b].length])) as Record<Bucket, number>;
  return { counts, total: BUCKETS.reduce((n, b) => n + counts[b], 0), items };
}

/** The API / CLI JSON shape (versioned: fields are only ever added). */
export interface ActionsPayload extends ActionList {
  version: 1;
  login: string;
  /** Set when viewing as a Jetwall team. */
  team?: string;
  generatedAt: string;
  /** Repos still loading or not visible to this token, and GitHub errors. */
  warnings?: string[];
}

/** Only the requested bucket(s), with counts recomputed. */
export function onlyBuckets(list: ActionList, buckets: readonly Bucket[] | null): ActionList {
  if (!buckets?.length) return list;
  const items = Object.fromEntries(BUCKETS.map((b) => [b, buckets.includes(b) ? list.items[b] : []])) as Record<Bucket, ActionItem[]>;
  const counts = Object.fromEntries(BUCKETS.map((b) => [b, items[b].length])) as Record<Bucket, number>;
  return { items, counts, total: BUCKETS.reduce((n, b) => n + counts[b], 0) };
}

export function parseBuckets(v: unknown): Bucket[] | null {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  const out = list.map((x) => String(x).trim().toLowerCase()).filter((x): x is Bucket => (BUCKETS as readonly string[]).includes(x));
  return out.length ? [...new Set(out)] : null;
}
