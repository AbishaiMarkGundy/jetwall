import "server-only";
// Jetwall's MCP tools. Each runs as the calling GitHub user: their token reads PRs (so an
// agent sees only repos that user can see) and their login is checked for approvals.
// Results never include Slack tokens, webhook URLs or GitHub tokens.

import { parseConfig, type Team, type WorkspaceConfig } from "@/lib/config";
import { buildDigestPlainText, buildTeamDigest } from "@/lib/digest";
import { createGitHubClient, fetchMergedHistory, parseRepos } from "@/lib/github/fetchers";
import { parseRankChange, RankError } from "@/lib/mergeRank";
import { followUpNudges, NUDGE_LABEL, queueBlockerNudge, stalePrNudge, suggestNudge, unaddressedNudge, type Nudge, type NudgeKind } from "@/lib/nudges";
import { hasChangesRequested, isAuthoredBy, isReviewRequestedFrom, teamPerspective, viewerPerspective } from "@/lib/sections";
import { explainRoute, pickTeam, teamFilter } from "@/lib/teamRepos";
import { isReadyToLand, isStale, unaddressedThreads } from "@/lib/triage";
import type { PullRequest, Viewer } from "@/lib/types";
import { bumpPriority } from "@/lib/server/bump";
import { expandDigestTeams } from "@/lib/server/digests";
import { githubState } from "@/lib/server/githubState";
import { sendManualNudge } from "@/lib/server/nudgeService";
import { isApprover, registryBackend, registryPrimaryTeams } from "@/lib/server/registry";
import { cronWorkspace } from "@/lib/server/workspace";
import { ToolError, type ToolDef } from "./protocol";
import { BUCKETS, parseBuckets } from "@/lib/actions";
import { ActionsError, loadActions } from "@/lib/server/myActions";

export interface McpContext {
  login: string;
  /** The caller's GitHub token (null in a local run without GITHUB_TOKEN). */
  token: string | null;
  /** How the caller proved who they are. "local" = no sign-in configured on this instance. */
  source: "bearer" | "session" | "local";
  appUrl: string;
}

const H = 3_600_000;
const REPO = { type: "string", description: "owner/repo", pattern: "^[\\w.-]+/[\\w.-]+$" } as const;
const NUMBER = { type: "integer", description: "PR number", minimum: 1 } as const;
const TEAM = { type: "string", description: "A Jetwall team's name or id (see list_teams)", maxLength: 200 } as const;
const KIND = { type: "string", enum: ["STALE_PR", "UNADDRESSED_COMMENTS", "REVIEWER_FOLLOW_UP", "QUEUE_BLOCKER"], description: "Which nudge; default: the one Jetwall suggests" } as const;
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// ── Shared loading ──────────────────────────────────────────────────────────

async function workspace(): Promise<WorkspaceConfig> {
  return (await cronWorkspace(null)) ?? parseConfig({ demoMode: false });
}

function needToken(ctx: McpContext): string {
  if (!ctx.token) throw new ToolError("No GitHub token: connect with `Authorization: Bearer $(gh auth token)`, or set GITHUB_TOKEN on a local instance.");
  return ctx.token;
}

async function openPulls(ctx: McpContext, config: WorkspaceConfig) {
  const repos = parseRepos(config.repos);
  if (!repos.length) throw new ToolError("This Jetwall has no repositories configured yet (Settings → Repositories).");
  const payload = await githubState.getPulls(needToken(ctx), repos);
  return { ...payload, pulls: payload.pulls.filter((p) => !p.mergedAt) };
}

function findTeam(teams: readonly Team[], q: string): Team {
  const l = q.trim().toLowerCase();
  const t = teams.find((x) => x.id.toLowerCase() === l || x.name.toLowerCase() === l);
  if (!t) throw new ToolError(`No team "${q}". Teams: ${teams.map((x) => x.name).join(", ") || "none yet"}`);
  return t;
}

function findPull(pulls: readonly PullRequest[], repo: string, number: number): PullRequest {
  const pr = pulls.find((p) => p.repo.toLowerCase() === repo.toLowerCase() && p.number === number);
  if (!pr) throw new ToolError(`${repo}#${number} isn't an open PR in Jetwall's repositories (or this GitHub account can't see it).`);
  return pr;
}

const fallbackViewer = (login: string): Viewer => ({ login, avatarUrl: "", name: null, teams: [] });

function summarize(pr: PullRequest, staleAfterHours: number, now = Date.now()) {
  return {
    repo: pr.repo,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    author: pr.author.login,
    draft: pr.isDraft,
    updatedHoursAgo: Math.round((now - Date.parse(pr.updatedAt)) / H),
    stale: !pr.isDraft && isStale(pr, staleAfterHours, now),
    review: pr.reviewDecision ?? "NONE",
    ci: pr.ciState,
    requestedReviewers: pr.reviewRequests.flatMap((r) => (r.kind === "user" ? [r.login] : [])),
    requestedTeams: pr.reviewRequests.flatMap((r) => (r.kind === "team" ? [`${r.org}/${r.slug}`] : [])),
    unaddressedThreads: unaddressedThreads(pr).length,
    readyToMerge: isReadyToLand(pr),
    mergeQueuePosition: pr.mergeQueueEntry?.position ?? null,
  };
}

function nudgeFor(pr: PullRequest, viewer: Viewer, kind?: NudgeKind): Nudge {
  const pick = (): Nudge | null => {
    switch (kind) {
      case undefined:
        return suggestNudge(pr, viewer);
      case "STALE_PR":
        return stalePrNudge(pr);
      case "UNADDRESSED_COMMENTS":
        return unaddressedNudge(pr);
      case "QUEUE_BLOCKER":
        return queueBlockerNudge(pr);
      case "REVIEWER_FOLLOW_UP": {
        const f = followUpNudges(pr);
        return f.length ? { ...f[0], recipients: [...new Set(f.flatMap((n) => n.recipients))], threads: f.flatMap((n) => n.threads ?? []).slice(0, 5) } : null;
      }
    }
  };
  const n = pick();
  if (!n) throw new ToolError(`Nothing to nudge about on ${pr.repo}#${pr.number}${kind ? ` for ${kind}` : ""}: no one is waiting on anyone there.`);
  return n;
}

// Agents can loop: one nudge per PR and kind per cooldown, server-side (per instance).
const sentAt = new Map<string, number>();
export function resetMcpCooldowns() {
  sentAt.clear();
}

/** What Slack would get (and who), or what it got. Only descriptions: no token or webhook leaves. */
async function runNudge(ctx: McpContext, args: Record<string, unknown>, dryRun: boolean) {
  const config = await workspace();
  const { pulls, viewer } = await openPulls(ctx, config);
  const pr = findPull(pulls, String(args.repo), Number(args.number));
  const nudge = nudgeFor(pr, viewer ?? fallbackViewer(ctx.login), args.kind as NudgeKind | undefined);
  const key = `${pr.repo.toLowerCase()}#${pr.number}:${nudge.kind}`;
  const cooldownMs = config.sla.nudgeCooldownHours * H;
  if (!dryRun) {
    const last = sentAt.get(key);
    if (last && Date.now() - last < cooldownMs) {
      const mins = Math.ceil((cooldownMs - (Date.now() - last)) / 60_000);
      throw new ToolError(`${pr.repo}#${pr.number} was already nudged (${NUDGE_LABEL[nudge.kind]}) recently. Try again in ${mins} min.`);
    }
  }
  const out = await sendManualNudge({
    nudge,
    githubToken: ctx.token,
    slack: { mode: "server", botToken: "", webhookUrl: "" },
    slackMembers: null,
    dryRun,
    appUrl: ctx.appUrl,
    requireServerAuth: async () =>
      process.env.NODE_ENV === "production" && ctx.source === "local" ? "Sending needs a verified GitHub identity: connect with Authorization: Bearer $(gh auth token)." : null,
  });
  const body = out.body as Record<string, unknown> & {
    nudge?: Nudge;
    preview?: { text?: string; plainText?: string };
    deliveries?: { recipient: string; ok: boolean; error?: string; mentioned?: boolean }[];
  };
  if (out.status === 401) throw new ToolError(String(body.error));
  if (out.status >= 400 && out.status !== 207) throw new ToolError(String(body.error ?? `Failed (${out.status})`));
  const sent = !dryRun && !body.skipped && (body.deliveries ?? []).some((d) => d.ok);
  if (sent) {
    sentAt.set(key, Date.now());
    console.info(`[jetwall] nudge via mcp by ${ctx.login}: ${pr.repo}#${pr.number} ${nudge.kind}`);
  }
  const final = body.nudge ?? nudge;
  const [teams, primaryTeams] = [config.teams, await registryPrimaryTeams()];
  return {
    pr: `${pr.repo}#${pr.number}`,
    kind: final.kind,
    reason: final.reason,
    tags: final.recipients,
    ...(final.teamNote ? { note: final.teamNote } : {}),
    teamExpansion: body.teamExpansion,
    route: body.route,
    why: explainRoute(pickTeam({ repo: pr.repo, author: pr.author.login }, teams, primaryTeams), { repo: pr.repo, author: pr.author.login }),
    ...(dryRun
      ? { message: body.preview?.plainText ?? body.preview?.text ?? null, cooldownHours: config.sla.nudgeCooldownHours }
      : { sent, ...(body.skipped ? { skipped: true, reason: body.reason } : {}), deliveries: (body.deliveries ?? []).map((d) => ({ recipient: d.recipient, ok: d.ok, ...(d.error ? { error: d.error } : {}) })) }),
  };
}

// ── Tools ───────────────────────────────────────────────────────────────────

export const TOOLS: ToolDef<McpContext>[] = [
  {
    name: "whoami",
    title: "Who am I",
    description: "The GitHub user this connection acts as, whether they're a Jetwall approver, and which Jetwall teams they're on.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ,
    run: async (_a, ctx) => {
      const config = await workspace();
      const l = ctx.login.toLowerCase();
      return { login: ctx.login, via: ctx.source, approver: isApprover(ctx.login), teams: config.teams.filter((t) => t.members.some((m) => m.toLowerCase() === l)).map((t) => t.name) };
    },
  },
  {
    name: "my_action_items",
    title: "My action items",
    description:
      "Call this for \"what should I do next?\": everything waiting on the user (or a team), in four buckets, longest-waiting first. " +
      "review: reviews requested from them or their GitHub team, and PRs with new commits since their review. " +
      "respond: their PRs with changes requested or review threads where a reviewer spoke last. " +
      "update: their PRs with merge conflicts, failing CI, a branch behind its base, or evicted from the merge queue. " +
      "ship: their PRs that are approved and green but not merged or queued. Each item has the reasons and the next step.",
    inputSchema: {
      type: "object",
      properties: {
        team: TEAM,
        bucket: { type: "string", enum: ["review", "respond", "update", "ship"], description: "Only this bucket" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Per bucket; default 25" },
      },
      additionalProperties: false,
    },
    annotations: READ,
    run: async (a, ctx) => {
      try {
        const out = await loadActions(ctx, { team: typeof a.team === "string" ? a.team : null, buckets: parseBuckets(a.bucket) });
        const limit = typeof a.limit === "number" ? a.limit : 25;
        return { ...out, items: Object.fromEntries(BUCKETS.map((b) => [b, out.items[b].slice(0, limit)])) };
      } catch (err) {
        if (err instanceof ActionsError) throw new ToolError(err.message);
        throw err;
      }
    },
  },
  {
    name: "list_teams",
    title: "List teams",
    description: "Jetwall's teams: members, GitHub team, the repos each owns, where its Slack posts go (kind only), and its notification settings.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ,
    run: async () => {
      const { teams } = await workspace();
      return teams.map((t) => ({
        id: t.id,
        name: t.name,
        members: t.members,
        githubTeam: t.githubTeam || null,
        repos: t.repos,
        slack: t.slackBotToken ? "team's own Slack app" : t.slackChannel ? `channel ${t.slackChannel}` : t.slackWebhookUrl ? "team webhook" : "none (server default)",
        notify: t.notify,
      }));
    },
  },
  {
    name: "list_pull_requests",
    title: "List pull requests",
    description:
      "Open PRs in Jetwall's repositories, oldest activity first. Filter by team (its repos, or its members' PRs), repo, and section: review_requested (waiting on you, or on the team), authored, stale, changes_requested, ready_to_merge, in_queue.",
    inputSchema: {
      type: "object",
      properties: {
        team: TEAM,
        repo: REPO,
        section: { type: "string", enum: ["review_requested", "authored", "stale", "changes_requested", "ready_to_merge", "in_queue"] },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 25" },
      },
      additionalProperties: false,
    },
    annotations: READ,
    run: async (a, ctx) => {
      const config = await workspace();
      const { pulls, viewer, errors, pending, hidden } = await openPulls(ctx, config);
      const team = typeof a.team === "string" ? findTeam(config.teams, a.team) : null;
      const perspective = team ? teamPerspective(team) : viewerPerspective(viewer ?? fallbackViewer(ctx.login));
      const now = Date.now();
      const inTeam = team ? teamFilter(team) : () => true;
      const matches = (p: PullRequest) => {
        switch (a.section) {
          case "review_requested":
            return isReviewRequestedFrom(p, perspective);
          case "authored":
            return isAuthoredBy(p, perspective);
          case "stale":
            return !p.isDraft && !p.mergeQueueEntry && isStale(p, config.sla.staleAfterHours, now);
          case "changes_requested":
            return hasChangesRequested(p);
          case "ready_to_merge":
            return isReadyToLand(p);
          case "in_queue":
            return !!p.mergeQueueEntry;
          default:
            return true;
        }
      };
      const hits = pulls
        .filter((p) => inTeam(p) && (!a.repo || p.repo.toLowerCase() === String(a.repo).toLowerCase()) && matches(p))
        .sort((x, y) => x.updatedAt.localeCompare(y.updatedAt));
      const limit = typeof a.limit === "number" ? a.limit : 25;
      return {
        total: hits.length,
        shown: Math.min(limit, hits.length),
        pulls: hits.slice(0, limit).map((p) => summarize(p, config.sla.staleAfterHours, now)),
        ...(pending ? { stillLoadingRepos: pending } : {}),
        ...(hidden ? { reposThisAccountCantSee: hidden } : {}),
        ...(errors.length ? { errors } : {}),
      };
    },
  },
  {
    name: "get_pull_request",
    title: "Get a pull request",
    description: "One open PR: review and CI state, who's requested, unresolved threads, merge-queue state, and the nudge Jetwall would suggest (call preview_nudge to see the message).",
    inputSchema: { type: "object", properties: { repo: REPO, number: NUMBER }, required: ["repo", "number"], additionalProperties: false },
    annotations: READ,
    run: async (a, ctx) => {
      const config = await workspace();
      const { pulls, viewer } = await openPulls(ctx, config);
      const pr = findPull(pulls, String(a.repo), Number(a.number));
      const suggested = suggestNudge(pr, viewer ?? fallbackViewer(ctx.login));
      return {
        ...summarize(pr, config.sla.staleAfterHours),
        reviews: pr.reviews.map((r) => ({ author: r.author, state: r.state, at: r.submittedAt })),
        threads: unaddressedThreads(pr).map((t) => ({ path: t.path, by: t.comments[0]?.author ?? null, lastBy: t.comments[t.comments.length - 1]?.author ?? null, url: t.comments[0]?.url ?? null })),
        suggestedNudge: suggested ? { kind: suggested.kind, recipients: suggested.recipients, teams: suggested.teams, reason: suggested.reason } : null,
      };
    },
  },
  {
    name: "get_merge_queue",
    title: "Get the merge queue",
    description: "Jetwall's shared priority list (PRs moved up, with who and why) and GitHub's native merge queues for Jetwall's repositories. Optionally one team's slice.",
    inputSchema: { type: "object", properties: { team: TEAM }, additionalProperties: false },
    annotations: READ,
    run: async (a, ctx) => {
      const config = await workspace();
      const team = typeof a.team === "string" ? findTeam(config.teams, a.team) : null;
      const inTeam = team ? teamFilter(team) : () => true;
      const backend = registryBackend();
      const priorities = backend ? await backend.readPriorities() : null;
      const repos = parseRepos(config.repos);
      const queues = repos.length ? await githubState.getQueues(needToken(ctx), repos) : { queues: [], errors: [] };
      return {
        prioritized: (priorities?.items ?? [])
          .map((i, idx) => ({ rank: idx + 1, repo: i.repo, number: i.number, title: i.title, author: i.author, movedUpBy: i.by, at: i.at, reason: i.reason }))
          .filter((i) => inTeam({ repo: i.repo, author: i.author })),
        githubQueues: queues.queues
          .filter((q) => q.enabled && (!team || inTeam({ repo: q.repo, author: "" }) || q.entries.length))
          .map((q) => ({
            repo: q.repo,
            branch: q.branch,
            entries: q.entries.map((e) => ({ position: e.position, state: e.state, number: e.pullRequest.number, title: e.pullRequest.title, url: e.pullRequest.url, ci: e.ciState })),
          }))
          .filter((q) => !team || team.repos.length === 0 || team.repos.some((r) => r.toLowerCase() === q.repo.toLowerCase())),
        ...(queues.errors.length ? { errors: queues.errors } : {}),
        ...(backend ? {} : { note: "No shared store on this instance, so there's no shared priority list." }),
      };
    },
  },
  {
    name: "team_digest",
    title: "Team digest",
    description: "A team's daily digest as plain text: sprint progress, PRs needing review (and who's asked), blockers, ready to merge, and WIP-limit breaches. Nothing is posted.",
    inputSchema: { type: "object", properties: { team: TEAM }, required: ["team"], additionalProperties: false },
    annotations: READ,
    run: async (a, ctx) => {
      const config = await workspace();
      const team = findTeam(config.teams, String(a.team));
      const token = needToken(ctx);
      const { pulls } = await openPulls(ctx, config);
      const history = await fetchMergedHistory(createGitHubClient(token), parseRepos(config.repos), Math.min(30, Math.max(team.sprint.lengthDays, 7)));
      const digest = await expandDigestTeams(buildTeamDigest(team, pulls, history.merged, config.sla), token, team.members);
      return buildDigestPlainText(digest, (l) => `@${l}`, ctx.appUrl);
    },
  },
  {
    name: "preview_nudge",
    title: "Preview a nudge",
    description:
      "What a Slack nudge for a PR would say and who it would tag (requested GitHub teams are expanded into people), where it would post and why. Sends nothing. Call this before send_nudge and show the user the message.",
    inputSchema: { type: "object", properties: { repo: REPO, number: NUMBER, kind: KIND }, required: ["repo", "number"], additionalProperties: false },
    annotations: READ,
    run: (a, ctx) => runNudge(ctx, a, true),
  },
  {
    name: "send_nudge",
    title: "Send a nudge",
    description:
      "Posts a Slack nudge for a PR, exactly as preview_nudge showed it, through Jetwall's server Slack setup (the PR's team's channel, app or webhook). Requires confirm: true; only send after the user agreed to the preview. One nudge per PR and kind per cooldown.",
    inputSchema: {
      type: "object",
      properties: { repo: REPO, number: NUMBER, kind: KIND, confirm: { type: "boolean", description: "Must be true: the user saw the preview and wants it sent" } },
      required: ["repo", "number", "confirm"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: async (a, ctx) => {
      if (a.confirm !== true) throw new ToolError("Not sent: pass confirm: true once the user has seen preview_nudge's message and wants it sent.");
      return runNudge(ctx, a, false);
    },
  },
  {
    name: "prioritize_pr",
    title: "Prioritize a PR",
    description:
      "Moves an open PR up Jetwall's shared merge priority list, to the top or just above another prioritized PR, with a reason everyone sees (15–500 characters). Not for PRs already in GitHub's merge queue. The PR's team may get a Slack note.",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO,
        number: NUMBER,
        reason: { type: "string", minLength: 15, maxLength: 500, description: "Why it should go first (shown to everyone)" },
        above: { type: "string", pattern: "^[\\w.-]+/[\\w.-]+#\\d+$", description: "owner/repo#123 of a prioritized PR to place it just above; default: the top" },
      },
      required: ["repo", "number", "reason"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: async (a, ctx) => {
      const backend = registryBackend();
      if (!backend) throw new ToolError("No shared store is configured on this instance (JETWALL_TEAM_STORE=none), so there's no shared priority list.");
      const token = needToken(ctx);
      const config = await workspace();
      const { pulls } = await openPulls(ctx, config);
      const pr = findPull(pulls, String(a.repo), Number(a.number));
      const attempt = async () => {
        const cur = await backend.readPriorities();
        let placement: { top: true } | { above: string } = { top: true };
        if (typeof a.above === "string") {
          const [repo, n] = a.above.split("#");
          const target = cur.items.find((i) => i.repo.toLowerCase() === repo.toLowerCase() && i.number === Number(n));
          if (!target) throw new ToolError(`${a.above} isn't on the priority list (see get_merge_queue).`);
          placement = { above: target.prId };
        }
        const change = parseRankChange({ action: "bump", prId: pr.id, repo: pr.repo, number: pr.number, title: pr.title, reason: a.reason, placement, baseRev: cur.rev });
        if ("error" in change) throw new ToolError(change.error);
        if (change.action !== "bump") throw new ToolError("Unexpected change");
        return bumpPriority({ login: ctx.login, token: ctx.token }, token, change);
      };
      let p;
      try {
        p = await attempt().catch((err) => (err instanceof RankError && err.status === 409 ? attempt() : Promise.reject(err)));
      } catch (err) {
        if (err instanceof RankError) throw new ToolError(err.message);
        throw err;
      }
      const rank = p.items.findIndex((i) => i.prId === pr.id) + 1;
      console.info(`[jetwall] prioritized via mcp by ${ctx.login}: ${pr.repo}#${pr.number} → #${rank}`);
      return { prioritized: `${pr.repo}#${pr.number}`, rank, of: p.items.length, list: p.items.map((i, idx) => `${idx + 1}. ${i.repo}#${i.number} ${i.title}`) };
    },
  },
];
