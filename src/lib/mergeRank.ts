// The Merge Queue page's single ranked list: "what should merge next, in order".
//
// Two bands:
//   1. Prioritized: PRs someone moved up, with a written reason, in the order the
//      team arranged them.
//   2. Auto-ranked: everything else, by stage, then by how long it has waited.
//
// PRs already in GitHub's native merge queue are merging: they stay where GitHub
// puts them (first stage of the auto band, by queue position) and can't be moved.
//
// Everything here is pure: the server applies changes to the shared registry doc
// with it, Demo Mode applies them in memory, and the page ranks with the PRs it
// already has (no extra GitHub requests).
import { isApproved, isCiFailing, isReadyToLand } from "./triage";
import type { PullRequest } from "./types";

export const REASON_MIN = 15;
export const REASON_MAX = 500;
/** Moving a PR down or removing its priority needs a reason too, a shorter one. */
export const SHORT_REASON_MIN = 3;
export const PRIORITIES_MAX = 100;
export const PRIORITY_HISTORY_MAX = 10;
export const RANK_AUDIT_MAX = 200;
export const RECENT_MAX = 10;

export type RankAction = "bump" | "move-down" | "remove";

export interface PriorityEvent {
  action: RankAction;
  by: string;
  at: string;
  reason: string;
}

export interface PriorityItem {
  /** GraphQL node id. */
  prId: string;
  repo: string;
  number: number;
  title: string;
  /** The PR's author (from GitHub when it was first moved up). */
  author: string;
  /** Who moved it up most recently, when, and why. */
  by: string;
  at: string;
  reason: string;
  /** Every move, newest last (capped). */
  history: PriorityEvent[];
}

/** A prioritized PR that left the list because it merged or closed. */
export interface FinishedPriority extends PriorityItem {
  state: "MERGED" | "CLOSED";
  finishedAt: string;
}

export interface RankAuditEntry {
  at: string;
  by: string;
  action: RankAction | "prune";
  prId: string;
  /** "owner/repo#123" */
  pr: string;
  reason: string;
}

export interface Priorities {
  /** Bumped on every write; writes name the rev they were based on. */
  rev: number;
  /** Array order is the prioritized order. */
  items: PriorityItem[];
  /** The last few prioritized PRs that merged or closed, newest first. */
  recent: FinishedPriority[];
  /** The last RANK_AUDIT_MAX changes, oldest first. */
  audit: RankAuditEntry[];
}

export const EMPTY_PRIORITIES: Priorities = { rev: 0, items: [], recent: [], audit: [] };

// ── Parsing (old docs, and anything a browser sends) ─────────────────────────

const str = (v: unknown, max = 300) => (typeof v === "string" ? v.slice(0, max) : "");
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ACTIONS: readonly string[] = ["bump", "move-down", "remove", "prune"];

function parseEvent(raw: unknown): PriorityEvent | null {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || !ACTIONS.includes(String(o.action)) || o.action === "prune") return null;
  return { action: o.action as RankAction, by: str(o.by, 60), at: str(o.at, 40), reason: str(o.reason, REASON_MAX) };
}

function parseItem(raw: unknown): PriorityItem | null {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return null;
  const prId = str(o.prId, 200);
  const repo = str(o.repo, 200);
  const number = Number(o.number);
  if (!prId || !REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) return null;
  const history = Array.isArray(o.history) ? o.history.map(parseEvent).filter((e): e is PriorityEvent => !!e).slice(-PRIORITY_HISTORY_MAX) : [];
  return {
    prId,
    repo,
    number,
    title: str(o.title),
    author: str(o.author, 60),
    by: str(o.by, 60),
    at: str(o.at, 40),
    reason: str(o.reason, REASON_MAX),
    history,
  };
}

/** Accepts anything (older docs have no `priorities`): never throws. */
export function parsePriorities(raw: unknown): Priorities {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const seen = new Set<string>();
  const items = (Array.isArray(o.items) ? o.items : [])
    .map(parseItem)
    .filter((i): i is PriorityItem => !!i && !seen.has(i.prId) && !!seen.add(i.prId))
    .slice(0, PRIORITIES_MAX);
  const recent = (Array.isArray(o.recent) ? o.recent : [])
    .map((r) => {
      const item = parseItem(r);
      const x = r as Record<string, unknown>;
      return item && (x.state === "MERGED" || x.state === "CLOSED") ? { ...item, state: x.state, finishedAt: str(x.finishedAt, 40) } : null;
    })
    .filter((r): r is FinishedPriority => !!r)
    .slice(0, RECENT_MAX);
  const audit = (Array.isArray(o.audit) ? o.audit : [])
    .filter((e): e is RankAuditEntry => {
      const a = e as RankAuditEntry | null;
      return !!a && typeof a.at === "string" && typeof a.by === "string" && ACTIONS.includes(a.action) && typeof a.prId === "string";
    })
    .slice(-RANK_AUDIT_MAX);
  const rev = Number(o.rev);
  return { rev: Number.isInteger(rev) && rev >= 0 ? rev : 0, items, recent, audit };
}

/** Why a reason isn't acceptable, or null. Trimmed; whitespace-only is empty. */
export function reasonError(raw: unknown, min = REASON_MIN): string | null {
  const r = typeof raw === "string" ? raw.trim() : "";
  if (!r) return "Write why this should merge sooner";
  if (r.length < min) return `Say a little more: at least ${min} characters`;
  if (r.length > REASON_MAX) return `Keep it under ${REASON_MAX} characters`;
  return null;
}

export type Placement = { top: true } | { above: string };

export type RankChange =
  | { action: "bump"; prId: string; repo: string; number: number; title: string; author: string; reason: string; placement: Placement; baseRev: number }
  | { action: "move-down" | "remove"; prId: string; reason: string; baseRev: number };

/** A browser's request body, validated. `author` is filled in by the server from GitHub. */
export function parseRankChange(body: unknown): RankChange | { error: string } {
  const o = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const baseRev = o.baseRev;
  const prId = str(o.prId, 200).trim();
  if (o.action !== "bump" && o.action !== "move-down" && o.action !== "remove") return { error: "Expected { action: bump|move-down|remove }" };
  if (!prId) return { error: "Expected a prId" };
  if (!Number.isInteger(baseRev) || (baseRev as number) < 0) return { error: "Expected the list's baseRev. Reload and try again." };
  const bad = reasonError(o.reason, o.action === "bump" ? REASON_MIN : SHORT_REASON_MIN);
  if (bad) return { error: bad };
  const reason = String(o.reason).trim();
  if (o.action !== "bump") return { action: o.action, prId, reason, baseRev: baseRev as number };
  const repo = str(o.repo, 200).trim();
  const number = Number(o.number);
  if (!REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) return { error: "Expected the PR's repo and number" };
  const p = o.placement as Record<string, unknown> | null;
  let placement: Placement;
  if (p && p.top === true) placement = { top: true };
  else if (p && typeof p.above === "string" && p.above) placement = { above: p.above.slice(0, 200) };
  else return { error: "Expected placement: { top: true } or { above: prId }" };
  return { action: "bump", prId, repo, number, title: str(o.title).trim(), author: str(o.author, 60), reason, placement, baseRev: baseRev as number };
}

// ── Applying changes ─────────────────────────────────────────────────────────

export class RankError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 409,
  ) {
    super(message);
    this.name = "RankError";
  }
}

export const STALE_RANK = "The priority list changed since you loaded it";

/** Who may move a prioritized PR down or remove it: its latest bumper, its author, or an approver. */
export function canManageItem(item: Pick<PriorityItem, "by" | "author">, login: string | null, approver: boolean): boolean {
  if (approver) return true;
  if (!login) return false;
  const l = login.toLowerCase();
  return item.by.toLowerCase() === l || item.author.toLowerCase() === l;
}

const prLabel = (i: Pick<PriorityItem, "repo" | "number">) => `${i.repo}#${i.number}`;

function withAudit(p: Priorities, items: PriorityItem[], entry: RankAuditEntry, recent = p.recent): Priorities {
  return { rev: p.rev + 1, items, recent, audit: [...p.audit, entry].slice(-RANK_AUDIT_MAX) };
}

/**
 * Applies one change. Throws RankError: 409 for a stale baseRev, 403 for a move
 * the actor may not make, 400 for anything that doesn't make sense.
 */
export function applyRankChange(p: Priorities, c: RankChange, actor: { login: string; approver: boolean }, now: string): Priorities {
  if (c.baseRev !== p.rev) throw new RankError(STALE_RANK, 409);
  const idx = p.items.findIndex((i) => i.prId === c.prId);
  const event: PriorityEvent = { action: c.action, by: actor.login, at: now, reason: c.reason };

  if (c.action === "bump") {
    const cur = idx >= 0 ? p.items[idx] : null;
    const rest = p.items.filter((i) => i.prId !== c.prId);
    let at = 0;
    if ("above" in c.placement) {
      if (c.placement.above === c.prId) throw new RankError("A PR can't go above itself", 400);
      at = rest.findIndex((i) => i.prId === (c.placement as { above: string }).above);
      if (at < 0) throw new RankError("That PR is no longer prioritized. Reload and pick again.", 400);
    }
    if (cur && at === idx) throw new RankError("It's already there", 400);
    if (cur && at > idx) throw new RankError("That would move it down. Use Move down instead.", 400);
    if (!cur && p.items.length >= PRIORITIES_MAX) throw new RankError(`At most ${PRIORITIES_MAX} PRs can be prioritized. Remove some first.`, 400);
    const item: PriorityItem = {
      prId: c.prId,
      repo: c.repo,
      number: c.number,
      title: c.title || cur?.title || "",
      author: cur?.author || c.author,
      by: actor.login,
      at: now,
      reason: c.reason,
      history: [...(cur?.history ?? []), event].slice(-PRIORITY_HISTORY_MAX),
    };
    const items = [...rest.slice(0, at), item, ...rest.slice(at)];
    return withAudit(p, items, { at: now, by: actor.login, action: "bump", prId: c.prId, pr: prLabel(item), reason: c.reason });
  }

  if (idx < 0) throw new RankError("That PR isn't prioritized (anymore). Reload to see the current list.", 400);
  const cur = p.items[idx];
  if (!canManageItem(cur, actor.login, actor.approver)) {
    throw new RankError(`Only ${cur.by} (who moved it up), the PR's author or an approver can ${c.action === "remove" ? "remove its priority" : "move it down"}`, 403);
  }
  const entry: RankAuditEntry = { at: now, by: actor.login, action: c.action, prId: c.prId, pr: prLabel(cur), reason: c.reason };
  if (c.action === "remove") return withAudit(p, p.items.filter((i) => i.prId !== c.prId), entry);
  if (idx === p.items.length - 1) throw new RankError("It's already last among the prioritized PRs. Remove its priority instead.", 400);
  const moved = { ...cur, history: [...cur.history, event].slice(-PRIORITY_HISTORY_MAX) };
  const items = [...p.items];
  items.splice(idx, 1);
  items.splice(idx + 1, 0, moved);
  return withAudit(p, items, entry);
}

/** Drops prioritized PRs that GitHub reports merged or closed; they go to `recent`. No rev check: it's idempotent. */
export function prunePriorities(p: Priorities, finished: { prId: string; state: "MERGED" | "CLOSED" }[], by: string, now: string): Priorities {
  const done = new Map(finished.map((f) => [f.prId, f.state]));
  const gone = p.items.filter((i) => done.has(i.prId));
  if (!gone.length) return p;
  const recent = [...gone.map((i) => ({ ...i, state: done.get(i.prId)!, finishedAt: now })), ...p.recent].slice(0, RECENT_MAX);
  const audit = [
    ...p.audit,
    ...gone.map((i): RankAuditEntry => ({ at: now, by, action: "prune", prId: i.prId, pr: prLabel(i), reason: done.get(i.prId) === "MERGED" ? "merged" : "closed" })),
  ].slice(-RANK_AUDIT_MAX);
  return { rev: p.rev + 1, items: p.items.filter((i) => !done.has(i.prId)), recent, audit };
}

/**
 * Prioritized PRs that look finished from the data the page already has: in
 * `recentlyMerged`, or missing from a fully loaded repo's open PRs. The server
 * confirms with GitHub before pruning anything.
 */
export function pruneCandidates(items: PriorityItem[], open: PullRequest[], recentlyMerged: PullRequest[], loadedRepos: readonly string[]): string[] {
  const openIds = new Set(open.map((p) => p.id));
  const mergedIds = new Set(recentlyMerged.map((p) => p.id));
  const loaded = new Set(loadedRepos.map((r) => r.toLowerCase()));
  return items.filter((i) => !openIds.has(i.prId) && (mergedIds.has(i.prId) || loaded.has(i.repo.toLowerCase()))).map((i) => i.prId);
}

// ── Ranking ──────────────────────────────────────────────────────────────────

export type MergeStage = "in-queue" | "ready" | "approved-blocked" | "awaiting-review" | "waiting-on-author";

export const STAGE_ORDER: MergeStage[] = ["in-queue", "ready", "approved-blocked", "awaiting-review", "waiting-on-author"];

export const STAGE_META: Record<MergeStage, { label: string; tone: "cyan" | "amber" | "emerald" | "red" | "slate" }> = {
  "in-queue": { label: "In merge queue", tone: "emerald" },
  ready: { label: "Ready to merge", tone: "emerald" },
  "approved-blocked": { label: "Approved · blocked", tone: "amber" },
  "awaiting-review": { label: "Awaiting review", tone: "cyan" },
  "waiting-on-author": { label: "Waiting on author", tone: "red" },
};

export function stageOf(pr: PullRequest): MergeStage {
  if (pr.mergeQueueEntry) return "in-queue";
  if (isReadyToLand(pr)) return "ready";
  if (isApproved(pr)) return "approved-blocked";
  if (pr.reviewDecision === "CHANGES_REQUESTED" || isCiFailing(pr)) return "waiting-on-author";
  return "awaiting-review";
}

function latestApproval(pr: PullRequest): string | null {
  let best: string | null = null;
  for (const r of pr.reviews) {
    if (r.state === "APPROVED" && r.submittedAt && r.author.toLowerCase() !== pr.author.login.toLowerCase() && (!best || r.submittedAt > best)) best = r.submittedAt;
  }
  return best;
}

/**
 * When the PR started waiting in its stage. Ready: since the later of its last
 * approval and its last push (CI ran on that push). Approved but blocked: since
 * the approval. Otherwise (GitHub doesn't give us review-request times) since it
 * was opened.
 */
export function waitingSince(pr: PullRequest, stage = stageOf(pr)): string {
  if (stage === "in-queue") return pr.mergeQueueEntry!.enqueuedAt;
  const approved = latestApproval(pr);
  if (stage === "ready" && approved) return approved > pr.lastCommitAt ? approved : pr.lastCommitAt;
  if (stage === "approved-blocked" && approved) return approved;
  return pr.createdAt;
}

export interface RankedRow {
  pr: PullRequest;
  /** 1-based position in the whole list. */
  rank: number;
  band: "prioritized" | "auto";
  stage: MergeStage;
  since: string;
  /** Set when someone moved it up (also on in-queue rows, which stay where GitHub puts them). */
  priority: PriorityItem | null;
}

/**
 * The ranked list. Merged, closed and draft PRs are left out. Prioritized PRs
 * come first in their manual order, except ones already in GitHub's merge queue,
 * which stay with the queue. Then the rest by stage, oldest wait first.
 */
export function rankPulls(pulls: readonly PullRequest[], priorities: readonly PriorityItem[]): RankedRow[] {
  const order = new Map(priorities.map((p, i) => [p.prId, i]));
  const byId = new Map(priorities.map((p) => [p.prId, p]));
  const rows = pulls
    .filter((p) => !p.mergedAt && !p.isDraft)
    .map((pr) => {
      const stage = stageOf(pr);
      const priority = byId.get(pr.id) ?? null;
      const band: RankedRow["band"] = priority && stage !== "in-queue" ? "prioritized" : "auto";
      return { pr, rank: 0, band, stage, since: waitingSince(pr, stage), priority };
    });
  const stageIdx = (s: MergeStage) => STAGE_ORDER.indexOf(s);
  rows.sort((a, b) => {
    if (a.band !== b.band) return a.band === "prioritized" ? -1 : 1;
    if (a.band === "prioritized") return order.get(a.pr.id)! - order.get(b.pr.id)!;
    if (a.stage !== b.stage) return stageIdx(a.stage) - stageIdx(b.stage);
    if (a.stage === "in-queue") {
      // GitHub's order: by queue position (each repo has its own queue).
      const d = a.pr.mergeQueueEntry!.position - b.pr.mergeQueueEntry!.position;
      if (d) return d;
    } else if (a.since !== b.since) {
      return a.since < b.since ? -1 : 1;
    }
    return a.pr.repo === b.pr.repo ? a.pr.number - b.pr.number : a.pr.repo < b.pr.repo ? -1 : 1;
  });
  rows.forEach((r, i) => (r.rank = i + 1));
  return rows;
}

/** Plain text (Slack workflows don't render markdown). */
export function bumpMessage(login: string, item: Pick<PriorityItem, "repo" | "number">, rank: number, reason: string): string {
  return `${login} prioritized ${item.repo}#${item.number} to #${rank}: ${reason}`;
}
