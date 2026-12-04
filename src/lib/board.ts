// Sprint board (Jira / ADO style) over pull requests. Columns are derived
// from live PR state, so the board can never drift from GitHub. Moving a card
// performs the matching GitHub mutation (ready for review, back to draft,
// enqueue / merge); moves without a GitHub equivalent are refused.
import { teamFilter, type ScopedPull } from "./teamRepos";
import type { BoardColumnId, Team } from "./config";
import { sizeBucket, type SizeBucket } from "./analytics";
import type { Sprint } from "./sprint";
import { isApproved, isCiFailing, isStale, unaddressedThreads } from "./triage";
import type { CiState, MergedPullRequest, PullRequest } from "./types";

export const COLUMN_META: Record<BoardColumnId, { label: string; hint: string; tone: "slate" | "cyan" | "amber" | "emerald" }> = {
  draft: { label: "Draft", hint: "Work in progress", tone: "slate" },
  needs_review: { label: "Needs Review", hint: "Waiting for a first review", tone: "cyan" },
  in_review: { label: "In Review", hint: "Reviews or threads in progress", tone: "amber" },
  approved: { label: "Approved", hint: "Ready to land once green", tone: "emerald" },
  merging: { label: "Merging", hint: "On the merge train", tone: "emerald" },
  done: { label: "Done", hint: "Merged this sprint", tone: "emerald" },
};

export type BoardFlag = "ci_failing" | "conflicts" | "queue_blocked" | "stale" | "changes_requested" | "evicted";

export const FLAG_LABEL: Record<BoardFlag, string> = {
  ci_failing: "CI failing",
  conflicts: "Merge conflicts",
  queue_blocked: "Blocking the merge queue",
  stale: "Stale",
  changes_requested: "Changes requested",
  evicted: "Evicted from queue",
};

export interface BoardCard {
  id: string;
  key: string; // "api#812"
  number: number;
  title: string;
  url: string;
  repo: string;
  author: string;
  avatarUrl: string;
  column: BoardColumnId;
  enteredAt: string;
  size: SizeBucket;
  additions: number;
  deletions: number;
  ciState: CiState;
  reviewers: string[];
  flags: BoardFlag[];
  /** Opened before the sprint started (Jira's carried-over marker). */
  carriedOver: boolean;
  queuePosition: number | null;
  unresolved: number;
  pr: PullRequest | null; // null for merged history cards
}

const lc = (s: string) => s.toLowerCase();

function nonAuthorReviews(pr: PullRequest) {
  return pr.reviews.filter((r) => r.submittedAt && r.state !== "PENDING" && r.state !== "DISMISSED" && lc(r.author) !== lc(pr.author.login));
}

export function columnOf(pr: PullRequest): BoardColumnId {
  if (pr.mergedAt) return "done";
  if (pr.mergeQueueEntry) return "merging";
  if (pr.isDraft) return "draft";
  if (isApproved(pr)) return "approved";
  if (nonAuthorReviews(pr).length || pr.reviewThreads.some((t) => !t.isResolved && t.comments.length)) return "in_review";
  return "needs_review";
}

/** Best estimate of when the PR entered its current column (from GitHub timestamps). */
export function enteredColumnAt(pr: PullRequest, col: BoardColumnId): string {
  const reviews = nonAuthorReviews(pr).map((r) => r.submittedAt!).sort();
  switch (col) {
    case "merging":
      return pr.mergeQueueEntry?.enqueuedAt ?? pr.updatedAt;
    case "approved":
      return nonAuthorReviews(pr).filter((r) => r.state === "APPROVED").map((r) => r.submittedAt!).sort().pop() ?? pr.updatedAt;
    case "in_review": {
      const threadStarts = pr.reviewThreads.map((t) => t.comments[0]?.createdAt).filter(Boolean) as string[];
      return [...reviews, ...threadStarts].sort()[0] ?? pr.createdAt;
    }
    case "done":
      return pr.mergedAt ?? pr.updatedAt;
    default:
      return pr.createdAt;
  }
}

export function cardFlags(pr: PullRequest, staleAfterHours: number, now: number): BoardFlag[] {
  const f: BoardFlag[] = [];
  if (pr.mergeQueueEntry?.state === "UNMERGEABLE") f.push("queue_blocked");
  if (isCiFailing(pr)) f.push("ci_failing");
  if (pr.mergeable === "CONFLICTING") f.push("conflicts");
  if (!pr.mergeQueueEntry && pr.lastEvictedAt) f.push("evicted");
  if (pr.reviewDecision === "CHANGES_REQUESTED") f.push("changes_requested");
  if (!pr.isDraft && !pr.mergeQueueEntry && isStale(pr, staleAfterHours, now)) f.push("stale");
  return f;
}

export const BLOCKING_FLAGS: BoardFlag[] = ["ci_failing", "conflicts", "queue_blocked", "evicted"];

export function toCard(pr: PullRequest, sprint: Sprint, staleAfterHours: number, now: number): BoardCard {
  const column = columnOf(pr);
  const reviewers = [
    ...new Set([
      ...nonAuthorReviews(pr).map((r) => r.author),
      ...pr.reviewRequests.flatMap((r) => (r.kind === "user" ? [r.login] : [`@${r.slug}`])),
    ]),
  ];
  return {
    id: pr.id,
    key: `${pr.repo.split("/")[1]}#${pr.number}`,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    repo: pr.repo,
    author: pr.author.login,
    avatarUrl: pr.author.avatarUrl,
    column,
    enteredAt: enteredColumnAt(pr, column),
    size: sizeBucket(pr.additions + pr.deletions),
    additions: pr.additions,
    deletions: pr.deletions,
    ciState: pr.ciState,
    reviewers,
    flags: cardFlags(pr, staleAfterHours, now),
    carriedOver: Date.parse(pr.createdAt) < sprint.start,
    queuePosition: pr.mergeQueueEntry?.position ?? null,
    unresolved: unaddressedThreads(pr).length,
    pr,
  };
}

export function mergedToCard(m: MergedPullRequest, sprint: Sprint): BoardCard {
  return {
    id: m.id,
    key: `${m.repo.split("/")[1]}#${m.number}`,
    number: m.number,
    title: m.title,
    url: m.url,
    repo: m.repo,
    author: m.author,
    avatarUrl: "",
    column: "done",
    enteredAt: m.mergedAt,
    size: sizeBucket(m.additions + m.deletions),
    additions: m.additions,
    deletions: m.deletions,
    ciState: "SUCCESS",
    reviewers: [...new Set(m.reviews.map((r) => r.author).filter((a) => lc(a) !== lc(m.author)))],
    flags: [],
    carriedOver: Date.parse(m.createdAt) < sprint.start,
    queuePosition: null,
    unresolved: 0,
    pr: null,
  };
}

export type Swimlane = "none" | "assignee" | "repo";

export interface BoardModel {
  columns: Record<BoardColumnId, BoardCard[]>;
  lanes: { id: string; label: string; cards: Record<BoardColumnId, BoardCard[]> }[];
  total: number;
  done: number;
  blocked: number;
}

function emptyColumns(): Record<BoardColumnId, BoardCard[]> {
  return { draft: [], needs_review: [], in_review: [], approved: [], merging: [], done: [] };
}

export interface BuildBoardInput {
  open: PullRequest[];
  merged: MergedPullRequest[];
  sprint: Sprint;
  team: Team | null;
  staleAfterHours: number;
  now: number;
  swimlane: Swimlane;
  quick: { mineOnly?: string | null; blockedOnly?: boolean; search?: string };
  /** Which PRs belong on this board. Default: the team filter (its repos, members and their reviews). */
  scope?: (p: ScopedPull) => boolean;
}

export function buildBoard(input: BuildBoardInput): BoardModel {
  const { open, merged, sprint, team, staleAfterHours, now, swimlane, quick } = input;
  const inTeam = input.scope ?? teamFilter(team);

  const cards = [
    ...open.filter((p) => !p.mergedAt && inTeam(p)).map((p) => toCard(p, sprint, staleAfterHours, now)),
    ...merged
      .filter((m) => inTeam(m) && Date.parse(m.mergedAt) >= sprint.start && Date.parse(m.mergedAt) < sprint.end)
      .map((m) => mergedToCard(m, sprint)),
  ].filter((c) => {
    if (quick.mineOnly && lc(c.author) !== lc(quick.mineOnly)) return false;
    if (quick.blockedOnly && !c.flags.some((f) => BLOCKING_FLAGS.includes(f))) return false;
    if (quick.search) {
      const q = quick.search.toLowerCase();
      if (!`${c.title} ${c.key} ${c.author}`.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  const order = (a: BoardCard, b: BoardCard) =>
    a.column === "merging"
      ? (a.queuePosition ?? 99) - (b.queuePosition ?? 99)
      : a.column === "done"
        ? b.enteredAt.localeCompare(a.enteredAt)
        : a.enteredAt.localeCompare(b.enteredAt); // longest-waiting first
  const columns = emptyColumns();
  for (const c of cards) columns[c.column].push(c);
  for (const k of Object.keys(columns) as BoardColumnId[]) columns[k].sort(order);

  const laneKey = (c: BoardCard) => (swimlane === "assignee" ? c.author : swimlane === "repo" ? c.repo : "all");
  const laneIds = swimlane === "none" ? ["all"] : [...new Set(cards.map(laneKey))].sort((a, b) => a.localeCompare(b));
  if (swimlane === "assignee" && team) {
    // Team members first in roster order, then anyone else.
    laneIds.sort((a, b) => {
      const ia = team.members.findIndex((m) => lc(m) === lc(a));
      const ib = team.members.findIndex((m) => lc(m) === lc(b));
      return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.localeCompare(b);
    });
  }
  const lanes = laneIds.map((id) => {
    const lc2 = emptyColumns();
    for (const k of Object.keys(columns) as BoardColumnId[]) lc2[k] = columns[k].filter((c) => laneKey(c) === id);
    return { id, label: id === "all" ? "All work" : id, cards: lc2 };
  });

  return {
    columns,
    lanes,
    total: cards.length,
    done: columns.done.length,
    blocked: cards.filter((c) => c.flags.some((f) => BLOCKING_FLAGS.includes(f))).length,
  };
}

export type BoardMove = "ready_for_review" | "convert_to_draft" | "enqueue" | "merge";

/** The GitHub action a drag from one column to another performs, or null if not allowed. */
export function moveFor(from: BoardColumnId, to: BoardColumnId, hasNativeQueue: boolean): BoardMove | null {
  if (from === to) return null;
  if (from === "draft" && to === "needs_review") return "ready_for_review";
  if ((from === "needs_review" || from === "in_review" || from === "approved") && to === "draft") return "convert_to_draft";
  if (from === "approved" && to === "merging") return hasNativeQueue ? "enqueue" : "merge";
  if (from === "approved" && to === "done" && !hasNativeQueue) return "merge";
  return null;
}

export function daysSince(iso: string, now: number) {
  return Math.max(0, Math.floor((now - Date.parse(iso)) / 86_400_000));
}
