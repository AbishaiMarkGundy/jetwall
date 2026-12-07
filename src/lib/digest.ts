// Daily team digest for Slack: the team's sprint progress, review backlog,
// blockers and WIP-limit breaches in one channel post. Pure: computed from
// live PR data, no storage.
import { BLOCKING_FLAGS, buildBoard, COLUMN_META, FLAG_LABEL, type BoardCard } from "./board";
import { BOARD_COLUMNS, type BoardColumnId, type SlaRules, type Team } from "./config";
import { sprintAt, sprintProgress, fmtSprintRange, type Sprint } from "./sprint";
import { isReadyToLand, isStale } from "./triage";
import type { MergedPullRequest, PullRequest } from "./types";
import type { SlackMessage } from "./slack/blocks";
import { digestFilter } from "./teamRepos";

export interface TeamDigest {
  team: Pick<Team, "id" | "name" | "slackChannel">;
  /** What the digest counts: the team's repos, or (owning none) its members' PRs. */
  scope: { kind: "repos" | "members"; count: number };
  sprint: Sprint & { day: number; daysLeft: number; range: string };
  progress: { done: number; total: number };
  /**
   * `requested` = people (GitHub logins). `teams` = requested GitHub teams ("org/slug") not yet
   * expanded to people; they're never printed as handles, only as "a GitHub team".
   * `more` = people left off after the tag cap.
   */
  needsReview: { pr: PullRequest; requested: string[]; teams: string[]; more?: number; stale: boolean }[];
  blockers: { card: BoardCard; reasons: string[] }[];
  readyToMerge: PullRequest[];
  wipBreaches: { column: BoardColumnId; count: number; limit: number }[];
}

const lc = (s: string) => s.toLowerCase();

export function buildTeamDigest(team: Team, open: PullRequest[], merged: MergedPullRequest[], sla: SlaRules, now = Date.now()): TeamDigest {
  const sp = sprintAt(team.sprint, now);
  const prog = sprintProgress(sp, now);
  // A team that owns repos gets a digest of exactly those repos; otherwise its members' PRs.
  const scope = digestFilter(team);
  const board = buildBoard({ open, merged, sprint: sp, team, staleAfterHours: sla.staleAfterHours, now, swimlane: "none", quick: {}, scope: scope.test });
  const members = new Set(team.members.map(lc));
  const githubTeam = lc(team.githubTeam);
  const byRepo = scope.kind === "repos";
  const live = open.filter((p) => !p.mergedAt && !p.isDraft && (!byRepo || scope.test(p)));

  const needsReview = live
    .filter((p) => !p.mergeQueueEntry)
    .map((p) => ({
      pr: p,
      // Repo scope: everyone asked to review the team's PRs. Member scope: the team's members (and GitHub team).
      requested: p.reviewRequests.flatMap((r) => (r.kind === "user" && (byRepo || members.has(lc(r.login))) ? [r.login] : [])),
      teams: p.reviewRequests.flatMap((r) => (r.kind === "team" && (byRepo || lc(`${r.org}/${r.slug}`) === githubTeam) ? [`${r.org}/${r.slug}`] : [])),
      stale: isStale(p, sla.staleAfterHours, now),
    }))
    .filter((x) => x.requested.length > 0 || x.teams.length > 0)
    .sort((a, b) => a.pr.updatedAt.localeCompare(b.pr.updatedAt));

  const blockers = BOARD_COLUMNS.flatMap((c) => board.columns[c])
    .filter((c) => c.flags.some((f) => BLOCKING_FLAGS.includes(f)))
    .map((card) => ({ card, reasons: card.flags.filter((f) => BLOCKING_FLAGS.includes(f)).map((f) => FLAG_LABEL[f]) }));

  const readyToMerge = live.filter((p) => isReadyToLand(p) && scope.test(p));

  const wipBreaches = BOARD_COLUMNS.flatMap((col) => {
    const limit = team.wipLimits[col];
    const count = board.columns[col].length;
    return limit && count > limit ? [{ column: col, count, limit }] : [];
  });

  return {
    team: { id: team.id, name: team.name, slackChannel: team.slackChannel },
    scope: { kind: scope.kind, count: scope.count },
    sprint: { ...sp, ...prog, range: fmtSprintRange(sp) },
    progress: { done: board.done, total: board.total - board.columns.draft.length },
    needsReview,
    blockers,
    readyToMerge,
    wipBreaches,
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function bar(fraction: number, width = 14) {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

/** "Platform (24 repos)", or "Platform (9 members)" for a team that owns no repos. */
export function digestTitle(d: TeamDigest): string {
  const n = d.scope.count;
  return `${d.team.name} (${n} ${d.scope.kind === "repos" ? (n === 1 ? "repo" : "repos") : n === 1 ? "member" : "members"})`;
}

const flat = (s: string) => s.replace(/\s+/g, " ").replace(/[<>]/g, "").trim();

/**
 * The digest for Workflow Builder webhooks, which show text literally: no mrkdwn,
 * links as bare URLs on their own lines. `mention(login)` gives "@handle" or "@login".
 */
/** Who a review is waiting on: people's mentions; a team that wasn't expanded is "a GitHub team", never a handle. */
function reviewers(n: TeamDigest["needsReview"][number], mention: (login: string) => string): string {
  const parts = n.requested.map(mention);
  if (n.more) parts.push(`+${n.more} more`);
  if (n.teams.length || !parts.length) parts.push(parts.length ? "and a GitHub team" : "a GitHub team");
  return parts.join(" ");
}

export function buildDigestPlainText(d: TeamDigest, mention: (login: string) => string, appUrl?: string): string {
  const pct = d.progress.total ? Math.round((d.progress.done / d.progress.total) * 100) : 0;
  const lines = [
    `📋 ${digestTitle(d)} · daily digest`,
    `${flat(d.sprint.name)} · ${d.sprint.range} · day ${d.sprint.day}/${d.sprint.totalDays} · ${d.sprint.daysLeft} day(s) left`,
    `Sprint progress: ${d.progress.done}/${d.progress.total} PRs merged (${pct}%)`,
  ];
  const section = (title: string, items: [string, string][], empty: string | null) => {
    if (!items.length && empty === null) return;
    lines.push("", title);
    if (!items.length) lines.push(empty!);
    for (const [line, url] of items.slice(0, 8)) lines.push(`- ${line}`, `  ${url}`);
    if (items.length > 8) lines.push(`…and ${items.length - 8} more`);
  };
  section(
    `Needs review (${d.needsReview.length})`,
    d.needsReview.map((n) => [`${n.pr.repo.split("/")[1]}#${n.pr.number} ${flat(n.pr.title)}${n.stale ? " (stale)" : ""} → ${reviewers(n, mention)}`, n.pr.url]),
    "Review queue is clear.",
  );
  section(
    `Blockers (${d.blockers.length})`,
    d.blockers.map(({ card, reasons }) => [`${card.key} ${flat(card.title)} · ${mention(card.author)} · ${reasons.join(", ")}`, card.url]),
    "Nothing blocked.",
  );
  section(`Ready to merge (${d.readyToMerge.length})`, d.readyToMerge.map((p) => [`${p.repo.split("/")[1]}#${p.number} ${flat(p.title)} · ${mention(p.author.login)}`, p.url]), null);
  if (d.wipBreaches.length) {
    lines.push("", "WIP limits exceeded", ...d.wipBreaches.map((w) => `- ${COLUMN_META[w.column].label}: ${w.count} / ${w.limit}`));
  }
  if (appUrl) {
    const base = appUrl.replace(/\/$/, "");
    lines.push("", `Sprint board: ${base}/board?team=${encodeURIComponent(d.team.id)}`, `Team inbox: ${base}/inbox?view=team:${encodeURIComponent(d.team.id)}`);
  }
  return lines.join("\n");
}

/**
 * `mention(login)` turns a GitHub login into "<@U123>" or "@login" (mrkdwn);
 * `plainMention` is for the plain-text copy ("@handle" or "@login").
 */
export function buildDigestMessage(d: TeamDigest, mention: (login: string) => string, appUrl?: string, plainMention: (login: string) => string = (l) => `@${l}`): SlackMessage {
  const pct = d.progress.total ? d.progress.done / d.progress.total : 0;
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: `${digestTitle(d)} · daily digest` } },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `:calendar: *${esc(d.sprint.name)}* · ${d.sprint.range} · day ${d.sprint.day}/${d.sprint.totalDays} · ${d.sprint.daysLeft} day(s) left` }],
    },
    {
      type: "section",
      text: { type: "mrkdwn", text: `*Sprint progress*  \`${bar(pct)}\`  *${d.progress.done}/${d.progress.total}* PRs merged (${Math.round(pct * 100)}%)` },
    },
  ];

  const list = (title: string, lines: string[], empty: string) => {
    blocks.push({ type: "divider" });
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `*${title}*\n${lines.length ? lines.slice(0, 8).join("\n") + (lines.length > 8 ? `\n_…and ${lines.length - 8} more_` : "") : `_${empty}_`}` },
    });
  };

  list(
    `:eyes: Needs review (${d.needsReview.length})`,
    d.needsReview.map(
      (n) =>
        `• <${n.pr.url}|${esc(n.pr.repo.split("/")[1])}#${n.pr.number}> ${esc(n.pr.title)}${n.stale ? " :hourglass_flowing_sand:" : ""} → ${reviewers(n, mention)}`,
    ),
    "Review queue is clear.",
  );
  list(
    `:rotating_light: Blockers (${d.blockers.length})`,
    d.blockers.map(({ card, reasons }) => `• <${card.url}|${esc(card.key)}> ${esc(card.title)} · ${mention(card.author)} · _${reasons.join(", ")}_`),
    "Nothing blocked.",
  );
  if (d.readyToMerge.length) {
    list(
      `:rocket: Ready to merge (${d.readyToMerge.length})`,
      d.readyToMerge.map((p) => `• <${p.url}|${esc(p.repo.split("/")[1])}#${p.number}> ${esc(p.title)} · ${mention(p.author.login)}`),
      "",
    );
  }
  if (d.wipBreaches.length) {
    list(
      ":warning: WIP limits exceeded",
      d.wipBreaches.map((w) => `• *${COLUMN_META[w.column].label}*: ${w.count} / ${w.limit}`),
      "",
    );
  }
  if (appUrl) {
    blocks.push({
      type: "actions",
      elements: [
        { type: "button", text: { type: "plain_text", text: "Open sprint board" }, url: `${appUrl.replace(/\/$/, "")}/board?team=${encodeURIComponent(d.team.id)}`, style: "primary" },
        { type: "button", text: { type: "plain_text", text: "Team inbox" }, url: `${appUrl.replace(/\/$/, "")}/inbox?view=team:${encodeURIComponent(d.team.id)}` },
      ],
    });
  }
  return {
    text: `${digestTitle(d)}: ${d.progress.done}/${d.progress.total} merged, ${d.needsReview.length} need review, ${d.blockers.length} blocked`,
    blocks,
    plainText: buildDigestPlainText(d, plainMention, appUrl),
  };
}
