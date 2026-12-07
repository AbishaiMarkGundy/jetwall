// Demo Mode: realistic, self-consistent data so anyone can explore jetwall
// without GitHub or Slack tokens. All timestamps are relative to "now", and a
// tiny in-memory store lets enqueue / dequeue / merge actually change state.
import { newTeam, type Team } from "./config";
import { applyRankChange, parseRankChange, prunePriorities, RankError, type Priorities, type PriorityItem } from "./mergeRank";
import type { MergeRankPayload, MergeRankRequest } from "./mergeRankApi";
import { applyIdentityChange, IdentityError, importIdentities, parseIdentityChange, teammatesOf, type SlackIdentities } from "./slackIdentity";
import type { SlackIdentitiesPayload, SlackIdentityImportResult, SlackIdentityRequest } from "./slackIdentityApi";
import { REDACTED_BOT_TOKEN } from "./teamRegistry";
import snapshotMeta from "./demo-snapshot/meta.json";
import type {
  MergedPullRequest,
  PullRequest,
  PullsPayload,
  QueuesPayload,
  RepoMergeQueue,
  RepoSlug,
  ReviewThread,
  Viewer,
} from "./types";

/** The made-up sample workspace: drives "You", the merge train and the sample teams. */
export const SAMPLE_REPOS: RepoSlug[] = ["gridworks/api", "gridworks/web", "gridworks/infra"];
/**
 * Real public repos from a read-only snapshot (scripts/demo-snapshot.ts). Shown as-is,
 * with times shifted so the snapshot reads as current; nothing is ever sent to them.
 */
export const SNAPSHOT_REPOS = snapshotMeta.repos as RepoSlug[];
export const SNAPSHOT_CAPTURED_AT: string = snapshotMeta.capturedAt;
export const DEMO_REPOS: RepoSlug[] = [...SAMPLE_REPOS, ...SNAPSHOT_REPOS];
/** Repos with GitHub's native merge queue enabled; infra uses the virtual lane. */
const QUEUE_ENABLED = new Set<string>(["gridworks/api", "gridworks/web"]);

export const DEMO_TEAM = ["mira", "dex", "noor", "kai", "rhea", "omar", "lena"];

/** The example Slack workspace in Demo Mode (Platform's verified Slack app). */
export const DEMO_SLACK_WORKSPACE = { id: "T0DEMOGRID", name: "Gridworks", botUserId: "U0DEMOBOT1" };

/** Two demo teams so team inboxes, sprint boards and digests have data. */
export const DEMO_TEAMS: Team[] = [
  {
    ...newTeam("Platform", ["you", "mira", "dex", "noor", "rhea"]),
    id: "demo-platform",
    githubTeam: "gridworks/platform",
    slackChannel: "#platform-eng",
    // Platform connected its own Slack app (the token itself never reaches a browser).
    slackBotToken: REDACTED_BOT_TOKEN,
    slackWorkspace: { ...DEMO_SLACK_WORKSPACE },
    sprint: { lengthDays: 14, anchor: "2026-01-05", namePrefix: "Platform" },
    wipLimits: { needs_review: 3, in_review: 4, approved: 3 },
    repos: ["gridworks/api", "gridworks/infra"],
  },
  {
    ...newTeam("Web", ["kai", "rhea", "omar", "lena"]),
    id: "demo-web",
    slackChannel: "#web-team",
    sprint: { lengthDays: 10, anchor: "2026-01-12", namePrefix: "Web" },
    wipLimits: { needs_review: 4, in_review: 3 },
    repos: ["gridworks/web"],
  },
  {
    // A grouping, not a real team: everyone who authored a PR in the snapshot.
    ...newTeam("Open source (public PRs)", snapshotMeta.authors),
    id: "demo-open-source",
    sprint: { lengthDays: 14, anchor: "2026-01-05", namePrefix: "Open source" },
    wipLimits: {},
  },
];

export const DEMO_VIEWER: Viewer = {
  login: "you",
  avatarUrl: avatar("you"),
  name: "You (demo)",
  teams: ["gridworks/platform"],
};

// Empty avatar URLs render as initials (see components/ui/Avatar.tsx): demo
// mode makes no outbound requests at all.
function avatar(login: string) {
  void login;
  return "";
}

const H = 3_600_000;
const ago = (h: number, now: number) => new Date(now - h * H).toISOString();

let seq = 0;
function oid() {
  seq++;
  return ((seq * 2654435761) >>> 0).toString(16).padStart(8, "0") + "c0ffee";
}

interface ThreadSpec {
  path: string;
  by: [string, number, string][]; // [author, hoursAgo, body]
  resolved?: boolean;
}

interface Spec {
  repo: RepoSlug;
  number: number;
  title: string;
  branch: string;
  author: string;
  createdH: number;
  updatedH: number;
  commitH: number;
  add: number;
  del: number;
  ci?: PullRequest["ciState"];
  decision?: PullRequest["reviewDecision"];
  draft?: boolean;
  conflict?: boolean;
  requests?: (string | { team: string })[];
  reviews?: [string, PullRequest["reviews"][number]["state"], number, "head" | "old"][];
  threads?: ThreadSpec[];
  queue?: { position: number; state: NonNullable<PullRequest["mergeQueueEntry"]>["state"]; eta: number | null; enqueuedH: number };
  evictedH?: number;
  base?: string;
}

function build(s: Spec, now: number): PullRequest {
  const head = oid();
  const old = oid();
  const url = `https://github.com/${s.repo}/pull/${s.number}`;
  const threads: ReviewThread[] = (s.threads ?? []).map((t, i) => ({
    id: `demo-thread-${s.number}-${i}`,
    isResolved: !!t.resolved,
    isOutdated: false,
    path: t.path,
    comments: t.by.map(([author, h, body], j) => ({
      author,
      createdAt: ago(h, now),
      body,
      path: t.path,
      url: `${url}#discussion_r${s.number}${i}${j}`,
    })),
  }));
  return {
    id: `demo-${s.repo}-${s.number}`,
    number: s.number,
    title: s.title,
    url,
    repo: s.repo,
    headRefName: s.branch,
    baseRefName: s.base ?? "main",
    isDraft: !!s.draft,
    mergeable: s.conflict ? "CONFLICTING" : "MERGEABLE",
    mergeStateStatus: s.conflict ? "DIRTY" : s.decision === "APPROVED" ? "CLEAN" : "BLOCKED",
    reviewDecision: s.decision ?? "REVIEW_REQUIRED",
    createdAt: ago(s.createdH, now),
    updatedAt: ago(s.updatedH, now),
    mergedAt: null,
    additions: s.add,
    deletions: s.del,
    author: { login: s.author, avatarUrl: avatar(s.author) },
    reviewRequests: (s.requests ?? []).map((r) =>
      typeof r === "string" ? { kind: "user" as const, login: r } : { kind: "team" as const, org: "gridworks", slug: r.team },
    ),
    reviews: (s.reviews ?? []).map(([author, state, h, which]) => ({
      author,
      state,
      submittedAt: ago(h, now),
      commitOid: which === "head" ? head : old,
    })),
    ciState: s.ci === undefined ? "SUCCESS" : s.ci,
    headOid: head,
    lastCommitAt: ago(s.commitH, now),
    reviewThreads: threads,
    mergeQueueEntry: s.queue
      ? { position: s.queue.position, state: s.queue.state, estimatedTimeToMerge: s.queue.eta, enqueuedAt: ago(s.queue.enqueuedH, now) }
      : null,
    lastEvictedAt: s.evictedH !== undefined ? ago(s.evictedH, now) : null,
    lastEvictionReason: s.evictedH !== undefined ? "FAILED_CHECKS" : null,
  };
}

function specs(): Spec[] {
  return [
    // ── The 4-PR merge train on gridworks/api ────────────────────────────
    { repo: "gridworks/api", number: 812, title: "Rate-limit the webhook ingestion endpoint", branch: "mira/webhook-ratelimit", author: "mira", createdH: 30, updatedH: 0.3, commitH: 6, add: 142, del: 38, decision: "APPROVED",
      reviews: [["dex", "APPROVED", 5, "head"]], queue: { position: 1, state: "MERGEABLE", eta: 240, enqueuedH: 0.6 } },
    { repo: "gridworks/api", number: 815, title: "Add cursor pagination to /v2/events", branch: "you/events-cursor", author: "you", createdH: 26, updatedH: 0.4, commitH: 4, add: 311, del: 97, decision: "APPROVED",
      reviews: [["noor", "APPROVED", 3, "head"]], queue: { position: 2, state: "AWAITING_CHECKS", eta: 780, enqueuedH: 0.5 } },
    { repo: "gridworks/api", number: 818, title: "Migrate session store to signed cookies", branch: "dex/signed-sessions", author: "dex", createdH: 50, updatedH: 0.3, commitH: 9, add: 488, del: 230, decision: "APPROVED",
      reviews: [["you", "APPROVED", 2, "head"], ["rhea", "APPROVED", 2.5, "head"]], queue: { position: 3, state: "AWAITING_CHECKS", eta: 1320, enqueuedH: 0.35 } },
    { repo: "gridworks/api", number: 820, title: "Bump grpc-tools to 1.13", branch: "kai/bump-grpc", author: "kai", createdH: 8, updatedH: 0.1, commitH: 7, add: 12, del: 12, decision: "APPROVED",
      reviews: [["omar", "APPROVED", 1, "head"]], queue: { position: 4, state: "QUEUED", eta: 1860, enqueuedH: 0.1 } },

    // ── Queue blocker on gridworks/web ───────────────────────────────────
    { repo: "gridworks/web", number: 2290, title: "Lazy-load the analytics bundle", branch: "rhea/lazy-analytics", author: "rhea", createdH: 20, updatedH: 0.2, commitH: 3, add: 76, del: 41, decision: "APPROVED", ci: "FAILURE",
      reviews: [["kai", "APPROVED", 2, "head"]], queue: { position: 1, state: "UNMERGEABLE", eta: null, enqueuedH: 0.9 } },
    { repo: "gridworks/web", number: 2293, title: "Dark-mode tokens for charts", branch: "lena/chart-tokens", author: "lena", createdH: 12, updatedH: 0.2, commitH: 5, add: 58, del: 20, decision: "APPROVED",
      reviews: [["you", "APPROVED", 1.5, "head"]], queue: { position: 2, state: "QUEUED", eta: null, enqueuedH: 0.4 } },

    // ── Needs your review ────────────────────────────────────────────────
    { repo: "gridworks/api", number: 806, title: "Idempotency keys for payment retries", branch: "noor/idempotency", author: "noor", createdH: 46, updatedH: 40, commitH: 41, add: 264, del: 31, ci: "SUCCESS",
      requests: ["you", "dex"] },
    { repo: "gridworks/infra", number: 431, title: "Terraform: split prod VPC into per-region modules", branch: "omar/vpc-modules", author: "omar", createdH: 7, updatedH: 6, commitH: 6, add: 1204, del: 870, ci: "PENDING",
      requests: [{ team: "platform" }] },
    { repo: "gridworks/web", number: 2287, title: "Command palette: fuzzy match on repo names", branch: "kai/palette-fuzzy", author: "kai", createdH: 3, updatedH: 2.5, commitH: 2.5, add: 96, del: 14,
      requests: ["you"] },

    // ── Ball in your court (you reviewed, author responded) ──────────────
    { repo: "gridworks/web", number: 2271, title: "Virtualize the PR table for 1k+ rows", branch: "lena/virtual-table", author: "lena", createdH: 70, updatedH: 3, commitH: 20, add: 402, del: 188, ci: "SUCCESS",
      reviews: [["you", "CHANGES_REQUESTED", 22, "head"]],
      threads: [{ path: "src/table/VirtualRows.tsx", by: [["you", 22, "Can we keep row height dynamic? Long titles wrap."], ["lena", 3, "Switched to measured rows. Mind taking another look?"]] },
                { path: "src/table/useScroll.ts", by: [["you", 22, "Nit: debounce this."]], resolved: true }] },
    { repo: "gridworks/api", number: 799, title: "Structured logging for the job runner", branch: "rhea/structured-logs", author: "rhea", createdH: 90, updatedH: 5, commitH: 5, add: 220, del: 160, ci: "SUCCESS",
      reviews: [["you", "COMMENTED", 30, "old"]] },

    // ── Your PRs, waiting on you ─────────────────────────────────────────
    { repo: "gridworks/web", number: 2280, title: "Inbox: keyboard navigation and focus rings", branch: "you/inbox-keys", author: "you", createdH: 52, updatedH: 26, commitH: 30, add: 187, del: 44, ci: "FAILURE", decision: "CHANGES_REQUESTED",
      reviews: [["mira", "CHANGES_REQUESTED", 27, "head"]],
      threads: [{ path: "src/inbox/useHotkeys.ts", by: [["mira", 27, "This swallows `/` inside inputs. Guard on event target."]] },
                { path: "src/inbox/Row.tsx", by: [["mira", 26.5, "Focus ring is invisible on the amber rows."]] }] },
    { repo: "gridworks/api", number: 809, title: "Drop the legacy v1 auth middleware", branch: "you/drop-v1-auth", base: "you/org-cache", author: "you", createdH: 60, updatedH: 9, commitH: 33, add: 35, del: 612, ci: "SUCCESS",
      requests: ["dex"], reviews: [["noor", "COMMENTED", 20, "head"]],
      threads: [{ path: "src/middleware/auth.ts", by: [["noor", 20, "Are any partners still on v1 tokens?"], ["you", 9, "Checked the logs: zero v1 traffic in 30 days."]] }] },
    { repo: "gridworks/web", number: 2276, title: "WIP: settings import/export", branch: "you/settings-io", author: "you", createdH: 10, updatedH: 4, commitH: 4, add: 130, del: 8, draft: true, ci: "PENDING" },
    { repo: "gridworks/api", number: 803, title: "Retry webhook delivery with jitter", branch: "you/webhook-jitter", author: "you", createdH: 40, updatedH: 1, commitH: 2, add: 64, del: 18, ci: "SUCCESS", evictedH: 1,
      decision: "APPROVED", conflict: true, reviews: [["mira", "APPROVED", 6, "head"]] },

    // ── Ready to queue / merge ───────────────────────────────────────────
    { repo: "gridworks/infra", number: 428, title: "Bump node base image to 22.12", branch: "you/node-22-12", author: "you", createdH: 20, updatedH: 2, commitH: 18, add: 4, del: 4, decision: "APPROVED",
      reviews: [["omar", "APPROVED", 2, "head"]] },
    { repo: "gridworks/api", number: 811, title: "Cache org lookups for 60s", branch: "you/org-cache", author: "you", createdH: 15, updatedH: 1.2, commitH: 12, add: 48, del: 6, decision: "APPROVED",
      reviews: [["rhea", "APPROVED", 1.2, "head"]] },
    { repo: "gridworks/infra", number: 425, title: "Alerting: page on queue depth > 50", branch: "noor/queue-alerts", author: "noor", createdH: 30, updatedH: 4, commitH: 22, add: 80, del: 3, decision: "APPROVED",
      reviews: [["omar", "APPROVED", 4, "head"]] },

    // ── Watching ─────────────────────────────────────────────────────────
    { repo: "gridworks/web", number: 2284, title: "Replace moment with date-fns", branch: "dex/date-fns", author: "dex", createdH: 18, updatedH: 6, commitH: 12, add: 340, del: 410, ci: "PENDING",
      reviews: [["you", "APPROVED", 6, "head"]], requests: ["lena"] },
    { repo: "gridworks/infra", number: 430, title: "Rotate CI deploy keys", branch: "rhea/rotate-keys", author: "rhea", createdH: 28, updatedH: 7, commitH: 26, add: 22, del: 19,
      reviews: [["you", "COMMENTED", 7, "head"]], requests: ["omar"],
      threads: [{ path: "ci/deploy.yml", by: [["you", 7, "Should we also revoke the old key in the same PR?"]] }] },

    // ── Open on the Grid (team, not involving you) ───────────────────────
    { repo: "gridworks/web", number: 2291, title: "Onboarding checklist v2", branch: "omar/onboarding-v2", author: "omar", createdH: 5, updatedH: 4, commitH: 4, add: 260, del: 90, ci: "PENDING", requests: ["lena"] },
    { repo: "gridworks/api", number: 821, title: "OpenAPI: document error envelopes", branch: "lena/openapi-errors", author: "lena", createdH: 34, updatedH: 31, commitH: 33, add: 155, del: 12, requests: ["mira"],
      threads: [{ path: "openapi.yaml", by: [["mira", 31, "`code` should be an enum."]] }] },
  ];
}

// ── In-memory store (lives for the browser session) ───────────────────────

interface DemoState {
  pulls: PullRequest[];
  merged: MergedPullRequest[];
}

let state: DemoState | null = null;

interface Snapshot {
  capturedAt: string;
  pulls: PullRequest[];
  merged: MergedPullRequest[];
}

// Loaded on first use, as its own chunk, so it never weighs on non-demo pages.
let snapshot: Snapshot | null = null;
async function loadSnapshot(): Promise<Snapshot> {
  snapshot ??= (await import("./demo-snapshot/data.json")).default as Snapshot;
  return snapshot;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
/** Deep copy with every timestamp moved forward by `ms`, so a snapshot taken days ago reads as now. */
function shiftTimes<T>(v: T, ms: number): T {
  if (typeof v === "string") return (ISO.test(v) ? new Date(Date.parse(v) + ms).toISOString() : v) as T;
  if (Array.isArray(v)) return v.map((x) => shiftTimes(x, ms)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shiftTimes(x, ms)])) as T;
  return v;
}

function init(now = Date.now()): DemoState {
  seq = 0;
  const shift = snapshot ? now - Date.parse(snapshot.capturedAt) : 0;
  return {
    pulls: [...specs().map((s) => build(s, now)), ...(snapshot ? shiftTimes(snapshot.pulls, shift) : [])],
    merged: [...generateHistory(now, 90), ...(snapshot ? shiftTimes(snapshot.merged, shift) : [])].sort((a, b) => a.mergedAt.localeCompare(b.mergedAt)),
  };
}

async function store(): Promise<DemoState> {
  if (!state) {
    await loadSnapshot();
    state ??= init();
  }
  return state;
}

export async function resetDemo() {
  await loadSnapshot();
  state = init();
  rank = null;
  identities = null;
}

const delay = <T,>(v: T, ms = 220) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));

function mergedAsPull(m: MergedPullRequest): PullRequest {
  return {
    id: m.id, number: m.number, title: m.title, url: m.url, repo: m.repo,
    headRefName: `${m.author}/${m.title.toLowerCase().replace(/\W+/g, "-").slice(0, 24)}`, baseRefName: "main",
    isDraft: false, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", reviewDecision: "APPROVED",
    createdAt: m.createdAt, updatedAt: m.mergedAt, mergedAt: m.mergedAt, additions: m.additions, deletions: m.deletions,
    author: { login: m.author, avatarUrl: "" }, reviewRequests: [],
    reviews: m.reviews.map((r) => ({ author: r.author, state: r.state, submittedAt: r.submittedAt, commitOid: null })),
    ciState: "SUCCESS", headOid: "", lastCommitAt: m.createdAt, reviewThreads: [], mergeQueueEntry: null,
    lastEvictedAt: null, lastEvictionReason: null,
  };
}

export async function demoPulls(repos?: string[]): Promise<PullsPayload> {
  const s = await store();
  const inRepos = (r: string) => !repos?.length || repos.includes(r);
  const pulls = s.pulls.filter((p) => inRepos(p.repo));
  const since = Date.now() - 3 * 86_400_000;
  const recentlyMerged = s
    .merged.filter((m) => inRepos(m.repo) && Date.parse(m.mergedAt) >= since)
    .map(mergedAsPull);
  return delay({ viewer: DEMO_VIEWER, pulls, recentlyMerged, errors: [] });
}

export async function demoQueues(repos?: string[]): Promise<QueuesPayload> {
  const s = await store();
  const list = DEMO_REPOS.filter((r) => !repos?.length || repos.includes(r));
  const queues: RepoMergeQueue[] = list.map((repo) => {
    const enabled = QUEUE_ENABLED.has(repo);
    const entries = enabled
      ? s
          .pulls.filter((p) => p.repo === repo && p.mergeQueueEntry)
          .sort((a, b) => a.mergeQueueEntry!.position - b.mergeQueueEntry!.position)
          .map((p) => ({
            id: `mqe-${p.id}`,
            position: p.mergeQueueEntry!.position,
            state: p.mergeQueueEntry!.state,
            enqueuedAt: p.mergeQueueEntry!.enqueuedAt,
            estimatedTimeToMerge: p.mergeQueueEntry!.estimatedTimeToMerge,
            solo: false,
            headOid: p.headOid,
            ciState: p.mergeQueueEntry!.state === "UNMERGEABLE" ? ("FAILURE" as const) : p.mergeQueueEntry!.state === "MERGEABLE" ? ("SUCCESS" as const) : ("PENDING" as const),
            enqueuer: p.author.login,
            pullRequest: {
              id: p.id,
              number: p.number,
              title: p.title,
              url: p.url,
              headRefName: p.headRefName,
              additions: p.additions,
              deletions: p.deletions,
              author: p.author,
            },
          }))
      : [];
    return {
      repo,
      branch: "main",
      enabled,
      url: enabled ? `https://github.com/${repo}/queue/main` : null,
      configuration: enabled ? { mergeMethod: "SQUASH", maximumEntriesToBuild: 5, minimumEntriesToMerge: 1, checkResponseTimeout: 60 } : null,
      entries,
    };
  });
  return delay({ queues, errors: [] });
}

export async function demoHistory(range: number | { from: number; to: number }, repos?: string[]) {
  const { from, to } = typeof range === "number" ? { from: Date.now() - range * 86_400_000, to: Date.now() } : range;
  const merged = (await store()).merged.filter((m) => {
    const t = Date.parse(m.mergedAt);
    return t >= from && t <= to && (!repos?.length || repos.includes(m.repo));
  });
  return delay({ merged, errors: [] as string[] }, 350);
}

function renumber(s: DemoState, repo: string) {
  s
    .pulls.filter((p) => p.repo === repo && p.mergeQueueEntry)
    .sort((a, b) => a.mergeQueueEntry!.position - b.mergeQueueEntry!.position)
    .forEach((p, i) => (p.mergeQueueEntry!.position = i + 1));
}

export async function demoAction(
  action: "enqueue" | "dequeue" | "merge" | "ready_for_review" | "convert_to_draft",
  pullRequestId: string,
) {
  const s = await store();
  const pr = s.pulls.find((p) => p.id === pullRequestId);
  if (!pr) throw new Error("PR not found in demo data");
  if (action === "enqueue") {
    if (!QUEUE_ENABLED.has(pr.repo)) throw new Error(`${pr.repo} has no merge queue: use Merge instead`);
    const tail = s.pulls.filter((p) => p.repo === pr.repo && p.mergeQueueEntry).length;
    pr.mergeQueueEntry = { position: tail + 1, state: "QUEUED", estimatedTimeToMerge: 600 * (tail + 1), enqueuedAt: new Date().toISOString() };
    pr.lastEvictedAt = null;
  } else if (action === "dequeue") {
    pr.mergeQueueEntry = null;
    renumber(s, pr.repo);
  } else if (action === "ready_for_review") {
    pr.isDraft = false;
    pr.updatedAt = new Date().toISOString();
  } else if (action === "convert_to_draft") {
    pr.isDraft = true;
    pr.updatedAt = new Date().toISOString();
  } else {
    s.pulls = s.pulls.filter((p) => p.id !== pr.id);
    s.merged.push({
      id: pr.id,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      repo: pr.repo,
      author: pr.author.login,
      createdAt: pr.createdAt,
      readyAt: pr.createdAt,
      mergedAt: new Date().toISOString(),
      additions: pr.additions,
      deletions: pr.deletions,
      reviews: pr.reviews.filter((r) => r.submittedAt).map((r) => ({ author: r.author, submittedAt: r.submittedAt!, state: r.state, comments: 1 })),
      enqueuedAt: null,
    });
  }
  return delay({ ok: true }, 300);
}

// ── Merge Queue priorities (in memory, like the rest of Demo Mode) ─────────

let rank: Priorities | null = null;

function seedPriorities(now = Date.now()): Priorities {
  const item = (prId: string, repo: string, number: number, title: string, author: string, by: string, h: number, reason: string): PriorityItem => ({
    prId, repo, number, title, author, by, at: ago(h, now), reason, history: [{ action: "bump", by, at: ago(h, now), reason }],
  });
  const items = [
    item("demo-gridworks/api-806", "gridworks/api", 806, "Idempotency keys for payment retries", "noor", "mira", 5,
      "Retries are double-charging a handful of customers. Support has 14 open tickets and finance wants it fixed before month end."),
    item("demo-gridworks/infra-425", "gridworks/infra", 425, "Alerting: page on queue depth > 50", "noor", "omar", 3,
      "We had no page during Tuesday's backlog. This needs to be live before Friday's load test."),
  ];
  const finishedAt = ago(20, now);
  const recent = [{
    ...item("demo-gridworks/web-2262", "gridworks/web", 2262, "Fix sign-in redirect loop on Safari", "kai", "lena", 30,
      "Safari users can't sign in at all after the cookie change. This is blocking the release."),
    state: "MERGED" as const, finishedAt,
  }];
  const audit = [...recent, ...items].map((i) => ({ at: i.at, by: i.by, action: "bump" as const, prId: i.prId, pr: `${i.repo}#${i.number}`, reason: i.reason }));
  return { rev: 3, items, recent, audit: [...audit, { at: finishedAt, by: "you", action: "prune", prId: recent[0].prId, pr: "gridworks/web#2262", reason: "merged" }] };
}

const rankStore = () => (rank ??= seedPriorities());
const rankPayload = (p: Priorities): MergeRankPayload => ({ priorities: p.items, recent: p.recent, rev: p.rev, canManage: true, login: DEMO_VIEWER.login, backend: "demo" });

export async function demoMergeRank(): Promise<MergeRankPayload> {
  return delay(rankPayload(rankStore()), 120);
}

/** Same rules as the server. In Demo Mode you're an approver. Throws RankError. */
export async function demoMergeRankChange(body: MergeRankRequest): Promise<MergeRankPayload> {
  const s = await store();
  const now = new Date().toISOString();
  if (body.action === "prune") {
    const merged = new Set(s.merged.map((m) => m.id));
    const open = new Set(s.pulls.map((p) => p.id));
    const finished = body.prIds.filter((id) => !open.has(id)).map((id) => ({ prId: id, state: merged.has(id) ? ("MERGED" as const) : ("CLOSED" as const) }));
    rank = prunePriorities(rankStore(), finished, DEMO_VIEWER.login, now);
    return delay(rankPayload(rank), 120);
  }
  const c = parseRankChange(body);
  if ("error" in c) throw new RankError(c.error, 400);
  if (c.action === "bump") {
    const pr = s.pulls.find((p) => p.id === c.prId);
    if (!pr) throw new RankError("That PR isn't open anymore", 400);
    if (pr.mergeQueueEntry) throw new RankError(`Already in GitHub's merge queue (#${pr.mergeQueueEntry.position}). GitHub decides that order.`, 400);
    c.author = pr.author.login;
    c.title = pr.title;
  }
  rank = applyRankChange(rankStore(), c, { login: DEMO_VIEWER.login, approver: true }, now);
  return delay(rankPayload(rank), 200);
}

// ── Slack identities (in memory) ──────────────────────────────────────────

let identities: SlackIdentities | null = null;


function seedIdentities(now = Date.now()): SlackIdentities {
  // Most sample people have a member ID; kai, omar and you don't yet, so the
  // "won't be tagged" hints have something to show.
  const ids: [string, string, string][] = [
    ["mira", "U0DEMOMIRA", "mira.k"],
    ["dex", "U0DEMODEX1", "dex"],
    ["noor", "U0DEMONOOR", "noor.h"],
    ["rhea", "U0DEMORHEA", "rhea"],
    ["lena", "U0DEMOLENA", "lena.w"],
  ];
  const at = ago(72, now);
  return {
    rev: ids.length,
    members: Object.fromEntries(ids.map(([login, slackId, handle]) => [login, { [DEMO_SLACK_WORKSPACE.id]: { slackId, handle, updatedBy: login, updatedAt: at } }])),
    // rhea is on Platform and Web: her PRs in repos no team owns go to Web.
    primaryTeams: { rhea: "demo-web" },
    audit: ids.map(([login]) => ({ at, by: login, login, field: "slackId (set)" })),
  };
}

const identityStore = () => (identities ??= seedIdentities());
const sampleTeams = () => DEMO_TEAMS.filter((t) => t.id !== "demo-open-source");
const identityPayload = (s: SlackIdentities): SlackIdentitiesPayload => ({
  identities: Object.fromEntries(
    Object.entries(s.members).map(([k, byWs]) => [
      k,
      Object.fromEntries(Object.entries(byWs).map(([ws, v]) => [ws, { slackId: v.slackId, ...(v.handle ? { handle: v.handle } : {}), updatedAt: v.updatedAt, updatedBy: v.updatedBy }])),
    ]),
  ),
  // The demo's "shared Slack app" lives in the same workspace as Platform's own app.
  serverWorkspace: { id: DEMO_SLACK_WORKSPACE.id, name: DEMO_SLACK_WORKSPACE.name },
  primaryTeams: s.primaryTeams,
  rev: s.rev,
  login: DEMO_VIEWER.login,
  canEdit: { approver: true, logins: [...teammatesOf(DEMO_VIEWER.login, sampleTeams())] },
  backend: "demo",
});

export async function demoSlackIdentities(): Promise<SlackIdentitiesPayload> {
  return delay(identityPayload(identityStore()), 100);
}

/** Same rules as the server; in Demo Mode you're an approver. Throws IdentityError. */
export async function demoSlackIdentityChange(body: SlackIdentityRequest): Promise<SlackIdentitiesPayload | SlackIdentityImportResult> {
  const who = { login: DEMO_VIEWER.login, approver: true };
  const now = new Date().toISOString();
  if ("import" in body) {
    const r = importIdentities(identityStore(), body.import, body.baseRev, who, sampleTeams(), now);
    identities = r.next;
    return delay({ ...identityPayload(r.next), imported: r.imported, rejected: r.rejected }, 150);
  }
  const c = parseIdentityChange(body);
  if ("error" in c) throw new IdentityError(c.error, 400);
  identities = applyIdentityChange(identityStore(), c, who, sampleTeams(), now);
  return delay(identityPayload(identities), 150);
}

// ── Seeded merge history for Team Insights ────────────────────────────────

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TITLES = [
  "Fix flaky retry test", "Add tracing spans to ingest", "Refactor auth guards", "Paginate audit log",
  "Tighten CSP headers", "Upgrade to React 19.3", "Cache feature flags", "Batch webhook writes",
  "Improve empty states", "Speed up CI with sharding", "Add queue depth metric", "Remove dead experiments",
  "Harden input validation", "Split billing service", "Typed GraphQL client", "Docs: local setup",
];

export function generateHistory(now = Date.now(), days = 30): MergedPullRequest[] {
  const rnd = mulberry32(42);
  const people = ["you", ...DEMO_TEAM];
  const out: MergedPullRequest[] = [];
  let n = 1000;
  for (let d = days; d >= 0; d--) {
    const weekday = new Date(now - d * 86_400_000).getUTCDay();
    const count = weekday === 0 || weekday === 6 ? Math.floor(rnd() * 2) : 2 + Math.floor(rnd() * 4);
    for (let i = 0; i < count; i++) {
      const repo = SAMPLE_REPOS[Math.floor(rnd() * SAMPLE_REPOS.length)];
      const author = people[Math.floor(rnd() * people.length)];
      const mergedAt = now - d * 86_400_000 - rnd() * 10 * H;
      const waitReview = 0.3 + rnd() ** 2 * 26; // long tail of slow first reviews
      const active = 0.5 + rnd() ** 1.6 * 30;
      const queued = QUEUE_ENABLED.has(repo) && rnd() > 0.2;
      const transit = queued ? 0.1 + rnd() * 0.9 : 0;
      const enqueuedAt = mergedAt - transit * H;
      const firstReview = enqueuedAt - active * H;
      const readyAt = firstReview - waitReview * H;
      const reviewers = people.filter((p) => p !== author).sort(() => rnd() - 0.5).slice(0, 1 + Math.floor(rnd() * 2.2));
      const size = Math.floor(5 + rnd() ** 2.4 * 1400);
      out.push({
        id: `demo-merged-${n}`,
        number: n,
        title: TITLES[Math.floor(rnd() * TITLES.length)],
        url: `https://github.com/${repo}/pull/${n}`,
        repo,
        author,
        createdAt: new Date(readyAt - rnd() * 4 * H).toISOString(),
        readyAt: new Date(readyAt).toISOString(),
        mergedAt: new Date(mergedAt).toISOString(),
        additions: Math.round(size * (0.55 + rnd() * 0.4)),
        deletions: Math.round(size * rnd() * 0.45),
        reviews: reviewers.map((r, j) => ({
          author: r,
          submittedAt: new Date(firstReview + j * rnd() * active * 0.6 * H).toISOString(),
          state: j === reviewers.length - 1 ? "APPROVED" : rnd() > 0.5 ? "CHANGES_REQUESTED" : "COMMENTED",
          comments: Math.floor(rnd() ** 1.5 * 9),
        })),
        enqueuedAt: queued ? new Date(enqueuedAt).toISOString() : null,
      });
      n++;
    }
  }
  return out.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
}
