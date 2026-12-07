// Nudge engine. Two entry points:
//  - suggestNudge(): what the "n" key / Nudge button does for a PR row.
//  - dueNudges(): what the scheduled cron run should send right now.
//
// Cron dedup is stateless: a nudge is "due" only when its SLA threshold was
// crossed inside the current schedule window (e.g. the last 60 minutes), and
// it repeats every `repeatEveryHours` after that. Running the cron once per
// window therefore sends each alert once per repeat period without storing
// anything anywhere.
import { pickTeam } from "./teamRepos";
import { type SlaRules, type Team, type TeamNotify } from "./config";
import {
  authorRepliedThreads,
  isCiFailing,
  unaddressedThreads,
} from "./triage";
import type { PullRequest, ReviewThread, Viewer } from "./types";

export type NudgeKind = "STALE_PR" | "UNADDRESSED_COMMENTS" | "REVIEWER_FOLLOW_UP" | "QUEUE_BLOCKER";

export const NUDGE_LABEL: Record<NudgeKind, string> = {
  STALE_PR: "Stale PR alert",
  UNADDRESSED_COMMENTS: "Unaddressed comments",
  REVIEWER_FOLLOW_UP: "Reviewer follow-up",
  QUEUE_BLOCKER: "Merge queue blocker",
};

export interface NudgeThread {
  url: string;
  path: string | null;
  excerpt: string;
  author: string;
}

export interface Nudge {
  kind: NudgeKind;
  prId: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  /** GitHub logins to ping. */
  recipients: string[];
  /**
   * Requested GitHub teams ("org/slug"). Shown in Jetwall's UI only: Slack never
   * gets a team handle. The server expands them into `recipients` (see mergeTeamMembers).
   */
  teams: string[];
  /** A plain line for the Slack post about the requested team(s), set by expansion (no handles). */
  teamNote?: string;
  reason: string;
  idleHours?: number;
  threads?: NudgeThread[];
  queue?: { position: number | null; state: string; reason?: string | null };
}

const H = 3_600_000;
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const uniq = (xs: string[]) => [...new Map(xs.map((x) => [x.toLowerCase(), x])).values()];

function excerpt(body: string, max = 140) {
  const one = body.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function threadSummary(t: ReviewThread): NudgeThread {
  const last = t.comments[t.comments.length - 1];
  return { url: last.url, path: t.path, excerpt: excerpt(last.body), author: last.author };
}

/** Latest human activity on the PR: commits, reviews and thread comments. */
export function lastActivityAt(pr: PullRequest): string {
  const times = [
    pr.createdAt,
    pr.lastCommitAt,
    ...pr.reviews.map((r) => r.submittedAt ?? ""),
    ...pr.reviewThreads.flatMap((t) => t.comments.map((c) => c.createdAt)),
  ].filter(Boolean);
  return times.sort().pop()!;
}

function base(pr: PullRequest) {
  return { prId: pr.id, repo: pr.repo, number: pr.number, title: pr.title, url: pr.url, author: pr.author.login };
}

export function stalePrNudge(pr: PullRequest, now = Date.now()): Nudge | null {
  const users = pr.reviewRequests.flatMap((r) => (r.kind === "user" ? [r.login] : []));
  const teams = pr.reviewRequests.flatMap((r) => (r.kind === "team" ? [`${r.org}/${r.slug}`] : []));
  if (!users.length && !teams.length) return null;
  const idle = (now - Date.parse(lastActivityAt(pr))) / H;
  return {
    kind: "STALE_PR",
    ...base(pr),
    recipients: users,
    teams,
    idleHours: Math.round(idle),
    reason: `Waiting on review for ${Math.round(idle)}h`,
  };
}

export function unaddressedNudge(pr: PullRequest): Nudge | null {
  const threads = unaddressedThreads(pr);
  if (!threads.length) return null;
  return {
    kind: "UNADDRESSED_COMMENTS",
    ...base(pr),
    recipients: [pr.author.login],
    teams: [],
    threads: threads.slice(0, 5).map(threadSummary),
    reason: `${threads.length} unresolved review thread${threads.length === 1 ? "" : "s"} awaiting your reply`,
  };
}

/** One follow-up per reviewer whose thread has an unanswered author reply. */
export function followUpNudges(pr: PullRequest): Nudge[] {
  const byReviewer = new Map<string, ReviewThread[]>();
  for (const t of authorRepliedThreads(pr)) {
    const starter = t.comments[0].author;
    if (eq(starter, pr.author.login)) continue;
    byReviewer.set(starter, [...(byReviewer.get(starter) ?? []), t]);
  }
  return [...byReviewer.entries()].map(([reviewer, threads]) => ({
    kind: "REVIEWER_FOLLOW_UP" as const,
    ...base(pr),
    recipients: [reviewer],
    teams: [],
    threads: threads.slice(0, 5).map(threadSummary),
    reason: `${pr.author.login} replied on ${threads.length} of your thread${threads.length === 1 ? "" : "s"}`,
  }));
}

export function queueBlockerNudge(pr: PullRequest): Nudge | null {
  const e = pr.mergeQueueEntry;
  if (e && (e.state === "UNMERGEABLE" || isCiFailing(pr))) {
    return {
      kind: "QUEUE_BLOCKER",
      ...base(pr),
      recipients: [pr.author.login],
      teams: [],
      queue: { position: e.position, state: e.state },
      reason: `Queued PR #${pr.number} is ${e.state === "UNMERGEABLE" ? "unmergeable" : "failing CI"} at position #${e.position}`,
    };
  }
  if (!e && pr.lastEvictedAt) {
    return {
      kind: "QUEUE_BLOCKER",
      ...base(pr),
      recipients: [pr.author.login],
      teams: [],
      queue: { position: null, state: "EVICTED", reason: pr.lastEvictionReason },
      reason: `Evicted from the merge queue${pr.lastEvictionReason ? ` (${pr.lastEvictionReason.toLowerCase().replace(/_/g, " ")})` : ""}`,
    };
  }
  return null;
}

/**
 * The nudge a viewer most plausibly wants when pressing "n" on a row.
 * Authors chase reviewers; reviewers chase authors; queue blockers first.
 */
export function suggestNudge(pr: PullRequest, viewer: Viewer, now = Date.now()): Nudge | null {
  const blocker = queueBlockerNudge(pr);
  if (blocker && (pr.mergeQueueEntry || !eq(pr.author.login, viewer.login))) return blocker;

  if (eq(pr.author.login, viewer.login)) {
    const followUps = followUpNudges(pr);
    if (followUps.length) {
      return {
        ...followUps[0],
        recipients: uniq(followUps.flatMap((n) => n.recipients)),
        threads: followUps.flatMap((n) => n.threads ?? []).slice(0, 5),
        reason: `You replied on ${followUps.reduce((a, n) => a + (n.threads?.length ?? 0), 0)} unresolved thread(s)`,
      };
    }
    return stalePrNudge(pr, now);
  }
  return unaddressedNudge(pr) ?? stalePrNudge(pr, now);
}

/** Did `eventAt + threshold (+ k * repeat)` fall within the last `windowMs`? */
export function crossedInWindow(
  eventAt: string,
  thresholdHours: number,
  now: number,
  windowMs: number,
  repeatEveryHours: number,
): boolean {
  const elapsed = now - Date.parse(eventAt) - thresholdHours * H;
  if (elapsed < 0) return false;
  const repeat = repeatEveryHours * H;
  return repeat > 0 ? elapsed % repeat < windowMs : elapsed < windowMs;
}

export interface DueOptions {
  now?: number;
  windowMinutes?: number;
  repeatEveryHours?: number;
  /** Only these kinds (default: all). */
  kinds?: NudgeKind[];
  /** Never these kinds. */
  excludeKinds?: NudgeKind[];
  /**
   * "window" (default): a stale nudge when the SLA is crossed inside the window (and
   * every repeatEveryHours after). "all": every PR that's stale right now (a daily reminder).
   */
  staleMode?: "window" | "all";
}

export function dueNudges(pulls: PullRequest[], sla: SlaRules, opts: DueOptions = {}): Nudge[] {
  const now = opts.now ?? Date.now();
  const windowMs = (opts.windowMinutes ?? 60) * 60_000;
  const repeat = opts.repeatEveryHours ?? 24;
  const staleAfter = sla.staleAfterHours * H;
  const out: Nudge[] = [];

  for (const pr of pulls) {
    if (pr.isDraft) continue;

    // 4. Merge queue blockers: evictions are sent once (inside the window they
    // happened); a failing head-of-queue entry re-alerts every 2h.
    const blocker = queueBlockerNudge(pr);
    if (blocker) {
      const evictedNow = !pr.mergeQueueEntry && pr.lastEvictedAt && now - Date.parse(pr.lastEvictedAt) < windowMs;
      const stuck = pr.mergeQueueEntry && crossedInWindow(pr.mergeQueueEntry.enqueuedAt, 0, now, windowMs, 2);
      if (evictedNow || stuck) out.push(blocker);
    }
    if (pr.mergeQueueEntry) continue;

    // 1. Stale PR: no human activity for staleAfterHours.
    const stale = stalePrNudge(pr, now);
    if (stale) {
      const idleMs = now - Date.parse(lastActivityAt(pr));
      const due = opts.staleMode === "all" ? idleMs >= staleAfter : crossedInWindow(lastActivityAt(pr), sla.staleAfterHours, now, windowMs, repeat);
      if (due) out.push(stale);
    }

    // 2. Unaddressed comments: oldest reviewer-last-word thread crosses SLA.
    const unaddressed = unaddressedNudge(pr);
    if (unaddressed) {
      const oldest = unaddressedThreads(pr)
        .map((t) => t.comments[t.comments.length - 1].createdAt)
        .sort()[0];
      if (crossedInWindow(oldest, sla.unaddressedAfterHours, now, windowMs, repeat)) out.push(unaddressed);
    }

    // 3. Reviewer follow-up: per reviewer, oldest unanswered author reply.
    for (const n of followUpNudges(pr)) {
      const reviewer = n.recipients[0];
      const oldest = authorRepliedThreads(pr)
        .filter((t) => eq(t.comments[0].author, reviewer))
        .map((t) => t.comments[t.comments.length - 1].createdAt)
        .sort()[0];
      if (crossedInWindow(oldest, sla.followUpAfterHours, now, windowMs, repeat)) out.push(n);
    }
  }
  return out.filter((n) => (!opts.kinds || opts.kinds.includes(n.kind)) && !opts.excludeKinds?.includes(n.kind));
}

/** Stable key used for manual-nudge cooldowns in localStorage. */
export function nudgeKey(n: Pick<Nudge, "kind" | "prId" | "recipients">): string {
  return `${n.kind}:${n.prId}:${[...n.recipients].sort().join(",")}`;
}

const PREF: Record<NudgeKind, keyof TeamNotify> = {
  STALE_PR: "stale",
  UNADDRESSED_COMMENTS: "unaddressed",
  REVIEWER_FOLLOW_UP: "followUp",
  QUEUE_BLOCKER: "queueBlocker",
};

/** Team messages that aren't nudges: "<login> prioritized repo#N" from the Merge Queue page. */
export type TeamMessageKind = NudgeKind | "PRIORITIZED";

/** Whether a team wants this kind of nudge or message (its notify toggles). */
export const teamWants = (team: Team, kind: TeamMessageKind) => team.notify[kind === "PRIORITIZED" ? "prioritized" : PREF[kind]];

/** Drop nudges the PR's team (see pickTeam) has switched off. PRs outside every team keep all nudges. */
export function applyTeamPreferences(nudges: Nudge[], teams: Team[], primaryTeams?: Record<string, string> | null): Nudge[] {
  return nudges.filter((n) => {
    const { team } = pickTeam(n, teams, primaryTeams);
    return !team || teamWants(team, n.kind);
  });
}

// ── Requested teams → people ─────────────────────────────────────────────────

/** Most people a nudge tags after expanding requested teams. */
export const TEAM_TAG_CAP = 15;
export const NO_TEAM_MEMBERS_NOTE = "Review requested from a GitHub team; no members could be resolved.";

const isBot = (login: string) => /\[bot\]$/i.test(login);

/**
 * Who a nudge tags once its requested teams are expanded. Pure.
 * - Individually requested reviewers first, then team members; once each (case-insensitive).
 * - The PR author and bot accounts are never tagged.
 * - If some team members are on the routed Jetwall team, only those are tagged.
 * - At most TEAM_TAG_CAP people; past it, a "+N more" note with no handles.
 * - Nobody at all: a note saying the team couldn't be resolved.
 */
export function mergeTeamMembers(
  nudge: Pick<Nudge, "recipients" | "teams" | "author">,
  members: readonly string[],
  routedTeamMembers: readonly string[] | null | undefined,
  cap = TEAM_TAG_CAP,
): { recipients: string[]; teamNote?: string } {
  const author = nudge.author.toLowerCase();
  const keep = (l: string) => l.toLowerCase() !== author && !isBot(l);
  const individuals = uniq(nudge.recipients.filter(keep));
  const taken = new Set(individuals.map((l) => l.toLowerCase()));
  let fromTeams = uniq(members.filter(keep)).filter((l) => !taken.has(l.toLowerCase()));
  const ours = new Set((routedTeamMembers ?? []).map((l) => l.toLowerCase()));
  const known = fromTeams.filter((l) => ours.has(l.toLowerCase()));
  if (known.length) fromTeams = known;
  const room = Math.max(0, cap - individuals.length);
  const tagged = fromTeams.slice(0, room);
  const extra = fromTeams.length - tagged.length;
  const recipients = [...individuals, ...tagged];
  if (!recipients.length && nudge.teams.length) return { recipients, teamNote: NO_TEAM_MEMBERS_NOTE };
  return extra > 0 ? { recipients, teamNote: `+${extra} more on the requested team${nudge.teams.length === 1 ? "" : "s"}` } : { recipients };
}
