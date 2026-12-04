// Graphite-style inbox sections, evaluated from a *perspective*: either you
// (your login + your GitHub teams) or a jetwall team (its members + its GitHub
// team). Unlike the exclusive triage classifier, sections are filters and a
// PR may appear in several of them, exactly like Graphite's inbox.
import type { InboxSection, SectionStatus, Team } from "./config";
import { isApproved, isCiFailing, isReadyToLand, isStale, unaddressedThreads } from "./triage";
import type { PullRequest, Viewer } from "./types";

export interface Perspective {
  /** "me" or "team:<id>" */
  id: string;
  label: string;
  isTeam: boolean;
  logins: Set<string>; // lowercase
  teams: Set<string>; // lowercase "org/slug"
  /** A team's own repos (lowercase): their PRs count as the team's. Empty for "me". */
  repos: Set<string>;
}

export function viewerPerspective(viewer: Viewer): Perspective {
  return {
    id: "me",
    label: "You",
    isTeam: false,
    logins: new Set([viewer.login.toLowerCase()]),
    teams: new Set(viewer.teams.map((t) => t.toLowerCase())),
    repos: new Set(),
  };
}

export function teamPerspective(team: Team): Perspective {
  return {
    id: `team:${team.id}`,
    label: team.name,
    isTeam: true,
    logins: new Set(team.members.map((m) => m.toLowerCase())),
    teams: new Set(team.githubTeam ? [team.githubTeam.toLowerCase()] : []),
    repos: new Set(team.repos),
  };
}

/** "Needs your review" -> "Needs Platform's review" when viewing as a team. */
export function sectionLabel(name: string, p: Perspective): string {
  if (!p.isTeam) return name;
  return name
    .replace(/\bYour\b/g, p.label)
    .replace(/\byour\b/g, `${p.label}'s`)
    .replace(/\byou\b/g, p.label);
}

const lc = (s: string) => s.toLowerCase();
const inP = (p: Perspective, login: string) => p.logins.has(lc(login));

/** Authored by someone in the perspective, or (for a team) a PR in one of its repos. */
export function isAuthoredBy(pr: PullRequest, p: Perspective) {
  return inP(p, pr.author.login) || p.repos.has(lc(pr.repo));
}

/** Review requested from someone in the perspective who hasn't reviewed the head commit. */
export function isReviewRequestedFrom(pr: PullRequest, p: Perspective) {
  if (isAuthoredBy(pr, p) && !p.isTeam) return false;
  return pr.reviewRequests.some((r) => {
    if (r.kind === "team") return p.teams.has(lc(`${r.org}/${r.slug}`));
    if (!inP(p, r.login) || lc(r.login) === lc(pr.author.login)) return false;
    return !pr.reviews.some((rv) => lc(rv.author) === lc(r.login) && rv.commitOid === pr.headOid && rv.state !== "PENDING");
  });
}

function reviewersIn(pr: PullRequest, p: Perspective) {
  const author = lc(pr.author.login);
  const fromReviews = pr.reviews.filter((r) => r.state !== "PENDING" && lc(r.author) !== author && inP(p, r.author)).map((r) => lc(r.author));
  const fromThreads = pr.reviewThreads.flatMap((t) => t.comments.map((c) => lc(c.author))).filter((a) => a !== author && p.logins.has(a));
  return new Set([...fromReviews, ...fromThreads]);
}

export function isReviewedBy(pr: PullRequest, p: Perspective) {
  return reviewersIn(pr, p).size > 0;
}

export function isInvolvedWith(pr: PullRequest, p: Perspective) {
  return isAuthoredBy(pr, p) || isReviewRequestedFrom(pr, p) || isReviewedBy(pr, p) ||
    pr.reviewRequests.some((r) => (r.kind === "user" ? inP(p, r.login) : p.teams.has(lc(`${r.org}/${r.slug}`))));
}

export function hasChangesRequested(pr: PullRequest) {
  if (pr.reviewDecision === "CHANGES_REQUESTED") return true;
  const latest = new Map<string, string>();
  for (const r of [...pr.reviews].sort((a, b) => (a.submittedAt ?? "").localeCompare(b.submittedAt ?? ""))) {
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "DISMISSED") latest.set(lc(r.author), r.state);
  }
  return [...latest.values()].includes("CHANGES_REQUESTED");
}

export interface StatusContext {
  perspective: Perspective;
  staleAfterHours: number;
  now: number;
  recentlyMergedDays?: number;
}

export function hasStatus(pr: PullRequest, status: SectionStatus, ctx: StatusContext): boolean {
  if (pr.mergedAt) {
    return status === "recently_merged" && ctx.now - Date.parse(pr.mergedAt) < (ctx.recentlyMergedDays ?? 7) * 86_400_000;
  }
  switch (status) {
    case "draft":
      return pr.isDraft;
    case "approved":
      return isApproved(pr);
    case "changes_requested":
      return hasChangesRequested(pr);
    case "ci_failing":
      return isCiFailing(pr);
    case "in_queue":
      return !!pr.mergeQueueEntry;
    case "recently_merged":
      return false;
    case "ready_to_merge":
      return isReadyToLand(pr);
    case "stale":
      return isStale(pr, ctx.staleAfterHours, ctx.now);
    case "returned":
      return hasChangesRequested(pr) || unaddressedThreads(pr).length > 0;
    case "needs_review":
      return !pr.isDraft && !isApproved(pr) && !hasChangesRequested(pr) && unaddressedThreads(pr).length === 0 && !pr.mergeQueueEntry;
    case "waiting_on_author": {
      // The perspective reviewed; the author owes a response and hasn't pushed since.
      const reviewers = reviewersIn(pr, ctx.perspective);
      if (!reviewers.size || !hasStatus(pr, "returned", ctx)) return false;
      const lastReviewAt = pr.reviews
        .filter((r) => reviewers.has(lc(r.author)) && r.submittedAt)
        .map((r) => r.submittedAt!)
        .sort()
        .pop();
      if (lastReviewAt && pr.lastCommitAt > lastReviewAt) return false;
      const authorRepliedLast = pr.reviewThreads.some(
        (t) => !t.isResolved && reviewers.has(lc(t.comments[0]?.author ?? "")) && lc(t.comments[t.comments.length - 1].author) === lc(pr.author.login),
      );
      return !authorRepliedLast;
    }
  }
}

function matchesRole(pr: PullRequest, section: InboxSection, p: Perspective) {
  switch (section.role) {
    case "any":
      return true;
    case "authored":
      return isAuthoredBy(pr, p);
    case "review_requested":
      return isReviewRequestedFrom(pr, p);
    case "reviewed":
      return isReviewedBy(pr, p) && !isAuthoredBy(pr, p);
    case "involved":
      return isInvolvedWith(pr, p);
  }
}

export function matchesSection(pr: PullRequest, section: InboxSection, ctx: StatusContext): boolean {
  if (section.repos.length && !section.repos.includes(pr.repo)) return false;
  if (!matchesRole(pr, section, ctx.perspective)) return false;
  if (pr.mergedAt && !section.include.includes("recently_merged")) return false;
  if (section.include.length && !section.include.some((s) => hasStatus(pr, s, ctx))) return false;
  if (section.exclude.some((s) => hasStatus(pr, s, ctx))) return false;
  return true;
}

export function sortPulls(prs: PullRequest[], sort: InboxSection["sort"]): PullRequest[] {
  const out = [...prs];
  switch (sort) {
    case "updated":
      return out.sort((a, b) => (b.mergedAt ?? b.updatedAt).localeCompare(a.mergedAt ?? a.updatedAt));
    case "oldest":
      return out.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    case "created":
      return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    case "size":
      return out.sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions));
  }
}

export function evaluateSections(
  sections: InboxSection[],
  open: PullRequest[],
  merged: PullRequest[],
  ctx: StatusContext,
): { section: InboxSection; prs: PullRequest[] }[] {
  const all = [...open, ...merged];
  return sections.map((section) => ({
    section,
    prs: sortPulls(all.filter((pr) => matchesSection(pr, section, ctx)), section.sort),
  }));
}

export const STATUS_LABEL: Record<SectionStatus, string> = {
  draft: "Draft",
  needs_review: "Needs review",
  changes_requested: "Changes requested",
  approved: "Approved",
  ci_failing: "CI failing",
  in_queue: "In merge queue",
  recently_merged: "Merged (last 7 days)",
  returned: "Returned to author",
  waiting_on_author: "Waiting on author",
  ready_to_merge: "Ready to merge",
  stale: "Stale (past SLA)",
};

export const ROLE_LABEL: Record<InboxSection["role"], string> = {
  any: "Any PR",
  authored: "Authored by",
  review_requested: "Review requested from",
  reviewed: "Reviewed by",
  involved: "Involving",
};
