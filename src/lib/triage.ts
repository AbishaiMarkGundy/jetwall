// Deterministic PR triage classifier. Every PR lands in exactly one section,
// decided relative to the viewer. Precedence (first match wins):
//
//   1. IN_MERGE_QUEUE    – the PR has a merge queue entry
//   2. (viewer authored)  READY_TO_MERGE if approved + green CI + mergeable,
//                         else WAITING_ON_AUTHOR
//   3. NEEDS_REVIEW      – viewer (or one of their teams) is requested and
//                         hasn't reviewed the head commit
//   4. REVIEWER_COURT    – viewer reviewed, then the author replied last on an
//                         unresolved thread the viewer is in, or pushed commits
//   5. WATCHING          – viewer reviewed / commented, nothing new since
//   6. READY_TO_MERGE    – uninvolved but approved + green + mergeable
//   7. OTHER             – uninvolved (only shown in team / repo scopes)
import type { PullRequest, ReviewThread, Viewer } from "./types";

export type TriageSection =
  | "IN_MERGE_QUEUE"
  | "NEEDS_REVIEW"
  | "REVIEWER_COURT"
  | "WAITING_ON_AUTHOR"
  | "READY_TO_MERGE"
  | "WATCHING"
  | "OTHER";

export const SECTION_ORDER: TriageSection[] = [
  "IN_MERGE_QUEUE",
  "NEEDS_REVIEW",
  "REVIEWER_COURT",
  "WAITING_ON_AUTHOR",
  "READY_TO_MERGE",
  "WATCHING",
  "OTHER",
];

export const SECTION_META: Record<TriageSection, { label: string; hint: string; tone: "cyan" | "amber" | "emerald" | "slate" }> = {
  IN_MERGE_QUEUE: { label: "In Merge Queue", hint: "Riding the train into the default branch", tone: "emerald" },
  NEEDS_REVIEW: { label: "Needs Your Review", hint: "You or your team are requested", tone: "cyan" },
  REVIEWER_COURT: { label: "Ball in Your Court", hint: "Author replied or pushed since your review", tone: "cyan" },
  WAITING_ON_AUTHOR: { label: "Your PRs · Waiting on Author", hint: "Unresolved threads, failing CI or pending review", tone: "amber" },
  READY_TO_MERGE: { label: "Ready to Queue / Merge", hint: "Approved with green CI", tone: "emerald" },
  WATCHING: { label: "Already Reviewed / Watching", hint: "No action needed yet", tone: "slate" },
  OTHER: { label: "Open on the Grid", hint: "Not involving you", tone: "slate" },
};

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function isCiGreen(pr: Pick<PullRequest, "ciState">): boolean {
  // No checks configured counts as green: nothing blocks the merge.
  return pr.ciState === "SUCCESS" || pr.ciState === null;
}

export function isCiFailing(pr: Pick<PullRequest, "ciState">): boolean {
  return pr.ciState === "FAILURE" || pr.ciState === "ERROR";
}

export function isApproved(pr: PullRequest): boolean {
  if (pr.reviewDecision === "APPROVED") return true;
  if (pr.reviewDecision === "CHANGES_REQUESTED") return false;
  // reviewDecision is null when the branch has no required reviews: treat the
  // latest review per reviewer and require at least one approval, no blocks.
  if (pr.reviewDecision === null) {
    const latest = latestReviewByAuthor(pr);
    const states = [...latest.values()].map((r) => r.state);
    return states.includes("APPROVED") && !states.includes("CHANGES_REQUESTED");
  }
  return false;
}

export function isReadyToLand(pr: PullRequest): boolean {
  return (
    !pr.mergedAt &&
    !pr.isDraft &&
    !pr.mergeQueueEntry &&
    pr.mergeable !== "CONFLICTING" &&
    isApproved(pr) &&
    isCiGreen(pr)
  );
}

function latestReviewByAuthor(pr: PullRequest) {
  const map = new Map<string, PullRequest["reviews"][number]>();
  for (const r of pr.reviews) {
    if (r.state === "PENDING" || r.state === "DISMISSED" || !r.submittedAt) continue;
    if (eq(r.author, pr.author.login)) continue;
    const prev = map.get(r.author.toLowerCase());
    if (!prev || (prev.submittedAt ?? "") <= r.submittedAt) map.set(r.author.toLowerCase(), r);
  }
  return map;
}

export function isRequested(pr: PullRequest, viewer: Viewer): boolean {
  return pr.reviewRequests.some((r) =>
    r.kind === "user"
      ? eq(r.login, viewer.login)
      : viewer.teams.some((t) => eq(t, `${r.org}/${r.slug}`)),
  );
}

export function viewerReviews(pr: PullRequest, viewer: Viewer) {
  return pr.reviews.filter((r) => eq(r.author, viewer.login) && r.state !== "PENDING" && r.submittedAt);
}

function viewerThreads(pr: PullRequest, viewer: Viewer): ReviewThread[] {
  return pr.reviewThreads.filter((t) => t.comments.some((c) => eq(c.author, viewer.login)));
}

export function unresolvedThreads(pr: PullRequest): ReviewThread[] {
  return pr.reviewThreads.filter((t) => !t.isResolved && t.comments.length > 0);
}

/** Unresolved threads where a reviewer spoke last: the author owes a response. */
export function unaddressedThreads(pr: PullRequest): ReviewThread[] {
  return unresolvedThreads(pr).filter((t) => !eq(t.comments[t.comments.length - 1].author, pr.author.login));
}

/** Unresolved threads where the author replied last: a reviewer owes a response. */
export function authorRepliedThreads(pr: PullRequest): ReviewThread[] {
  return unresolvedThreads(pr).filter(
    (t) => t.comments.length > 1 && eq(t.comments[t.comments.length - 1].author, pr.author.login),
  );
}

export function isInvolved(pr: PullRequest, viewer: Viewer): boolean {
  return (
    eq(pr.author.login, viewer.login) ||
    isRequested(pr, viewer) ||
    viewerReviews(pr, viewer).length > 0 ||
    viewerThreads(pr, viewer).length > 0
  );
}

export function classifyPR(pr: PullRequest, viewer: Viewer): TriageSection {
  if (pr.mergeQueueEntry) return "IN_MERGE_QUEUE";

  if (eq(pr.author.login, viewer.login)) {
    return isReadyToLand(pr) ? "READY_TO_MERGE" : "WAITING_ON_AUTHOR";
  }

  const reviews = viewerReviews(pr, viewer);
  const reviewedHead = reviews.some((r) => r.commitOid && r.commitOid === pr.headOid);

  if (isRequested(pr, viewer) && !reviewedHead) return "NEEDS_REVIEW";

  const threads = viewerThreads(pr, viewer);
  if (reviews.length > 0 || threads.length > 0) {
    const authorReplied = threads.some(
      (t) => !t.isResolved && eq(t.comments[t.comments.length - 1].author, pr.author.login),
    );
    const lastReviewAt = reviews.map((r) => r.submittedAt!).sort().pop();
    const pushedSince = !!lastReviewAt && pr.lastCommitAt > lastReviewAt && !reviewedHead;
    if (authorReplied || pushedSince) return "REVIEWER_COURT";
    return "WATCHING";
  }

  if (isReadyToLand(pr)) return "READY_TO_MERGE";
  return "OTHER";
}

export type Triaged = Record<TriageSection, PullRequest[]>;

export function triage(pulls: PullRequest[], viewer: Viewer): Triaged {
  const out = Object.fromEntries(SECTION_ORDER.map((s) => [s, [] as PullRequest[]])) as Triaged;
  for (const pr of pulls) out[classifyPR(pr, viewer)].push(pr);
  // Queue sorted by position; everything else oldest-idle first.
  out.IN_MERGE_QUEUE.sort((a, b) => a.mergeQueueEntry!.position - b.mergeQueueEntry!.position);
  for (const s of SECTION_ORDER) {
    if (s !== "IN_MERGE_QUEUE") out[s].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  }
  return out;
}

export function isStale(pr: Pick<PullRequest, "updatedAt">, staleAfterHours: number, now = Date.now()): boolean {
  return now - Date.parse(pr.updatedAt) > staleAfterHours * 3_600_000;
}
