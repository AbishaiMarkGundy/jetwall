import { DEMO_ONLY } from "./demoOnly";
import { parseStaleSchedule, type TeamSchedule } from "./staleSchedule";

// Workspace configuration: persisted in localStorage (zero DB) and
// exportable/importable as JSON. The same shape is accepted by the cron
// routes and by the server-provided team defaults (JETWALL_CONFIG), so a team
// can define its workspace once for everyone.

export interface RepoGroup {
  id: string;
  name: string;
  repos: string[];
}

export interface SlackMember {
  slackId?: string;
  email?: string;
}

export interface SlaRules {
  /** Ping requested reviewers once a PR has been idle this long. */
  staleAfterHours: number;
  /** Ping the author once a reviewer comment sits unaddressed this long. */
  unaddressedAfterHours: number;
  /** Ping the reviewer once an author reply on their thread sits this long. */
  followUpAfterHours: number;
  /** Minimum gap between two manual nudges of the same kind on the same PR. */
  nudgeCooldownHours: number;
}

export interface SlackSettings {
  /** "server": use SLACK_BOT_TOKEN / SLACK_WEBHOOK_URL from the server env. */
  mode: "server" | "bot" | "webhook";
  botToken: string;
  webhookUrl: string;
}

export type MergeMethod = "SQUASH" | "MERGE" | "REBASE";

// ── Inbox sections (filter-based, may overlap) ─────────────

/** Who the PR relates to, relative to the inbox perspective (you, or a team). */
export type SectionRole = "any" | "authored" | "review_requested" | "reviewed" | "involved";

export type SectionStatus =
  | "draft"
  | "needs_review"
  | "changes_requested"
  | "approved"
  | "ci_failing"
  | "in_queue"
  | "recently_merged"
  | "returned"
  | "waiting_on_author"
  | "ready_to_merge"
  | "stale";

export type SectionSort = "updated" | "oldest" | "created" | "size";

export interface InboxSection {
  id: string;
  name: string;
  role: SectionRole;
  /** Match if ANY of these hold (empty = every open PR). */
  include: SectionStatus[];
  /** Drop if ANY of these hold. */
  exclude: SectionStatus[];
  /** Restrict to these repos (empty = all). */
  repos: string[];
  sort: SectionSort;
  collapsed: boolean;
}

export const SECTION_ROLES: SectionRole[] = ["any", "authored", "review_requested", "reviewed", "involved"];
export const SECTION_STATUSES: SectionStatus[] = [
  "draft",
  "needs_review",
  "changes_requested",
  "approved",
  "ci_failing",
  "in_queue",
  "recently_merged",
  "returned",
  "waiting_on_author",
  "ready_to_merge",
  "stale",
];
const SORTS: SectionSort[] = ["updated", "oldest", "created", "size"];

const S = (
  id: string,
  name: string,
  role: SectionRole,
  include: SectionStatus[],
  exclude: SectionStatus[] = [],
  collapsed = false,
): InboxSection => ({ id, name, role, include, exclude, repos: [], sort: "updated", collapsed });

/** The default PR inbox, built to work for a person or a team. */
export const DEFAULT_SECTIONS: InboxSection[] = [
  S("your-changes", "Your changes", "authored", [], ["draft"]),
  S("needs-review", "Needs your review", "review_requested", [], ["draft"]),
  S("returned", "Returned to you", "authored", ["returned"], ["draft"]),
  S("approved", "Approved", "authored", ["approved"], ["draft", "in_queue"]),
  S("waiting-reviewers", "Waiting for reviewers", "authored", ["needs_review"], ["draft"]),
  S("drafts", "Drafts", "authored", ["draft"]),
  S("merging", "Merging and recently merged", "involved", ["in_queue", "recently_merged"], [], true),
  S("waiting-author", "Waiting for author", "reviewed", ["waiting_on_author"], ["draft"]),
];

// ── Teams & sprint boards ──────────────────────────────────────────────────

export type BoardColumnId = "draft" | "needs_review" | "in_review" | "approved" | "merging" | "done";
export const BOARD_COLUMNS: BoardColumnId[] = ["draft", "needs_review", "in_review", "approved", "merging", "done"];

export interface TeamNotify {
  /** Daily digest to the team channel. */
  digest: boolean;
  stale: boolean;
  unaddressed: boolean;
  followUp: boolean;
  queueBlocker: boolean;
  /** Also post merge-queue blockers to the team channel (not just DM the author). */
  mirrorBlockersToChannel: boolean;
  /** Post to the team channel when someone prioritizes one of the team's PRs on the Merge Queue page. */
  prioritized: boolean;
  /** Slack app posts: also DM each tagged person after the channel post. */
  dmRecipients: boolean;
}

/** The Slack workspace a team's own Slack app (bot token) belongs to, from auth.test. Not secret. */
export interface SlackWorkspace {
  id: string;
  name: string;
  botUserId: string;
}

export interface SprintSettings {
  lengthDays: number;
  /** Any sprint's first day (YYYY-MM-DD); every sprint is anchored on it. */
  anchor: string;
  namePrefix: string;
}

/**
 * How a team's Slack Workflow Builder webhook tags people. Always one post per message.
 *  - "slots" (default): variables user1…user5 (type Slack user ID); message
 *    "{user1} {user2} {user3} {user4} {user5} {text}".
 *  - "user-variable": the older single `user` variable; message "{user} {text}".
 *  - "text-only": no user variables; "@login"s in the text, nobody tagged.
 */
export type WorkflowMentions = "slots" | "user-variable" | "text-only";

export function parseWorkflowMentions(v: unknown): WorkflowMentions {
  return v === "text-only" || v === "user-variable" ? v : "slots";
}

export interface Team {
  id: string;
  name: string;
  members: string[];
  /** Optional "org/team-slug" to import members from. */
  githubTeam: string;
  /** "#channel" or channel ID for the bot; used for digests and mirrors. */
  slackChannel: string;
  /** Per-team incoming webhook (alternative to slackChannel + bot). */
  slackWebhookUrl: string;
  /** The team's own Slack app ("xoxb-…"). A secret, like the webhook: never sent to browsers. */
  slackBotToken: string;
  /** Set when the bot token is verified (auth.test). */
  slackWorkspace: SlackWorkspace | null;
  sprint: SprintSettings;
  wipLimits: Partial<Record<BoardColumnId, number>>;
  notify: TeamNotify;
  workflowMentions: WorkflowMentions;
  /** Repos this team owns ("owner/name", lowercase). A repo belongs to at most one team. */
  repos: string[];
  /** When this team's daily digest and stale reminders go out. Null: the instance default (Settings). */
  schedule: TeamSchedule | null;
  /** Shared teams: bumped on every write; updates must name the rev they started from. */
  rev?: number;
}

export const DEFAULT_NOTIFY: TeamNotify = {
  digest: true,
  stale: true,
  unaddressed: true,
  followUp: true,
  queueBlocker: true,
  mirrorBlockersToChannel: true,
  prioritized: false,
  dmRecipients: false,
};

export const DEFAULT_SPRINT: SprintSettings = { lengthDays: 14, anchor: "2026-01-05", namePrefix: "Sprint" };

export function newTeam(name: string, members: string[] = []): Team {
  return {
    id: `t-${name.toLowerCase().replace(/\W+/g, "-")}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    members,
    githubTeam: "",
    slackChannel: "",
    slackWebhookUrl: "",
    slackBotToken: "",
    slackWorkspace: null,
    sprint: { ...DEFAULT_SPRINT },
    wipLimits: { needs_review: 6, in_review: 6 },
    notify: { ...DEFAULT_NOTIFY },
    workflowMentions: "slots",
    repos: [],
    schedule: null,
  };
}

export interface WorkspaceConfig {
  version: 2;
  demoMode: boolean;
  repos: string[];
  /** Repos de-selected in the "N repos selected" picker (still fetched). */
  hiddenRepos: string[];
  repoGroups: RepoGroup[];
  teams: Team[];
  sections: InboxSection[];
  slackMembers: Record<string, SlackMember>;
  sla: SlaRules;
  slack: SlackSettings;
  mergeMethod: MergeMethod;
}

export const DEFAULT_SLA: SlaRules = {
  staleAfterHours: 24,
  unaddressedAfterHours: 24,
  followUpAfterHours: 8,
  nudgeCooldownHours: 4,
};

export const DEFAULT_CONFIG: WorkspaceConfig = {
  version: 2,
  // First run lands in demo mode so the app is explorable with zero tokens
  // (unless the server provides team defaults, see /api/config).
  demoMode: true,
  repos: [],
  hiddenRepos: [],
  repoGroups: [],
  teams: [],
  sections: DEFAULT_SECTIONS,
  slackMembers: {},
  sla: DEFAULT_SLA,
  slack: { mode: "server", botToken: "", webhookUrl: "" },
  mergeMethod: "SQUASH",
};

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/**
 * A GitHub login: letters, digits and inner hyphens, plus the underscore that
 * Enterprise Managed User logins carry (e.g. ABC123_shortcode).
 */
export const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEBHOOK_RE = /^https:\/\/hooks\.slack\.com\//;
/** A Slack bot token. Length-capped; the server never echoes it back. */
export const BOT_TOKEN_RE = /^xoxb-[A-Za-z0-9-]{10,250}$/;
const SLACK_ID_RE = /^[A-Z0-9]{6,20}$/;

function parseSlackWorkspace(v: unknown): SlackWorkspace | null {
  const o = obj(v);
  const id = str(o.id, 20);
  if (!SLACK_ID_RE.test(id)) return null;
  const botUserId = str(o.botUserId, 20);
  return { id, name: str(o.name, 120) || id, botUserId: SLACK_ID_RE.test(botUserId) ? botUserId : "" };
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");

function strList(v: unknown, re: RegExp): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.trim()))].filter((x) =>
    re.test(x),
  );
}

function num(v: unknown, fallback: number, max = 10_000): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(v, max) : fallback;
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function slug(s: string) {
  return s.toLowerCase().replace(/\W+/g, "-").replace(/^-|-$/g, "") || "x";
}

function parseSection(v: unknown, i: number): InboxSection | null {
  const o = obj(v);
  const name = str(o.name, 80);
  if (!name) return null;
  const role = SECTION_ROLES.includes(o.role as SectionRole) ? (o.role as SectionRole) : "any";
  const statuses = (x: unknown) =>
    Array.isArray(x) ? [...new Set(x.filter((s): s is SectionStatus => SECTION_STATUSES.includes(s as SectionStatus)))] : [];
  return {
    id: str(o.id, 60) || `s${i}-${slug(name)}`,
    name,
    role,
    include: statuses(o.include),
    exclude: statuses(o.exclude),
    repos: strList(o.repos, REPO_RE),
    sort: SORTS.includes(o.sort as SectionSort) ? (o.sort as SectionSort) : "updated",
    collapsed: bool(o.collapsed, false),
  };
}

function parseTeamSchedule(v: unknown): TeamSchedule | null {
  if (!v || typeof v !== "object") return null;
  const p = parseStaleSchedule(v);
  return p.ok ? { cron: p.schedule.cron, timeZone: p.schedule.timeZone } : null;
}

export function parseTeam(v: unknown, i = 0): Team | null {
  const o = obj(v);
  const name = str(o.name, 60);
  if (!name) return null;
  const sprint = obj(o.sprint);
  const notify = obj(o.notify);
  const wip = obj(o.wipLimits);
  const wipLimits: Team["wipLimits"] = {};
  for (const c of BOARD_COLUMNS) {
    if (typeof wip[c] === "number" && (wip[c] as number) > 0) wipLimits[c] = Math.floor(wip[c] as number);
  }
  const githubTeam = str(o.githubTeam, 120);
  const webhook = str(o.slackWebhookUrl, 300);
  return {
    id: str(o.id, 60) || `t${i}-${slug(name)}`,
    name,
    members: strList(o.members, LOGIN_RE),
    githubTeam: /^[\w.-]+\/[\w.-]+$/.test(githubTeam) ? githubTeam : "",
    slackChannel: str(o.slackChannel, 80),
    slackWebhookUrl: WEBHOOK_RE.test(webhook) ? webhook : "",
    slackBotToken: BOT_TOKEN_RE.test(str(o.slackBotToken, 300)) ? str(o.slackBotToken, 300) : "",
    slackWorkspace: parseSlackWorkspace(o.slackWorkspace),
    sprint: {
      lengthDays: Math.round(num(sprint.lengthDays, DEFAULT_SPRINT.lengthDays, 60)),
      anchor: DATE_RE.test(str(sprint.anchor)) ? str(sprint.anchor) : DEFAULT_SPRINT.anchor,
      namePrefix: str(sprint.namePrefix, 30) || DEFAULT_SPRINT.namePrefix,
    },
    wipLimits,
    notify: {
      digest: bool(notify.digest, DEFAULT_NOTIFY.digest),
      stale: bool(notify.stale, DEFAULT_NOTIFY.stale),
      unaddressed: bool(notify.unaddressed, DEFAULT_NOTIFY.unaddressed),
      followUp: bool(notify.followUp, DEFAULT_NOTIFY.followUp),
      queueBlocker: bool(notify.queueBlocker, DEFAULT_NOTIFY.queueBlocker),
      mirrorBlockersToChannel: bool(notify.mirrorBlockersToChannel, DEFAULT_NOTIFY.mirrorBlockersToChannel),
      prioritized: bool(notify.prioritized, DEFAULT_NOTIFY.prioritized),
      dmRecipients: bool(notify.dmRecipients, DEFAULT_NOTIFY.dmRecipients),
    },
    workflowMentions: parseWorkflowMentions(o.workflowMentions),
    repos: teamRepos(o.repos),
    schedule: parseTeamSchedule(o.schedule),
    ...(Number.isInteger(o.rev) && (o.rev as number) > 0 ? { rev: o.rev as number } : {}),
  };
}

/** Coerce untrusted JSON (localStorage, imports, cron payloads, env) into a valid config. */
export function parseConfig(input: unknown): WorkspaceConfig {
  const o = obj(input);
  const sla = obj(o.sla);
  const slack = obj(o.slack);

  const members: Record<string, SlackMember> = {};
  for (const [login, m] of Object.entries(obj(o.slackMembers))) {
    if (!LOGIN_RE.test(login)) continue;
    const mm = obj(m);
    const entry: SlackMember = {};
    if (typeof mm.slackId === "string" && mm.slackId.trim()) entry.slackId = mm.slackId.trim();
    if (typeof mm.email === "string" && mm.email.includes("@")) entry.email = mm.email.trim();
    if (entry.slackId || entry.email) members[login] = entry;
  }

  const groups: RepoGroup[] = Array.isArray(o.repoGroups)
    ? (o.repoGroups as unknown[]).flatMap((g, i) => {
        const gg = obj(g);
        const name = str(gg.name, 60) || `Group ${i + 1}`;
        const id = str(gg.id, 60) || `g${i}-${slug(name)}`;
        return [{ id, name, repos: strList(gg.repos, REPO_RE) }];
      })
    : [];

  let teams: Team[] = Array.isArray(o.teams)
    ? (o.teams as unknown[]).map(parseTeam).filter((t): t is Team => t !== null)
    : [];
  // v1 migration: a flat teamMembers list becomes the first team.
  if (!teams.length && Array.isArray(o.teamMembers)) {
    const legacy = strList(o.teamMembers, LOGIN_RE);
    if (legacy.length) teams = [{ ...newTeam("My Team", legacy), id: "t-my-team" }];
  }

  const sections = Array.isArray(o.sections)
    ? (o.sections as unknown[]).map(parseSection).filter((s): s is InboxSection => s !== null)
    : DEFAULT_SECTIONS;

  const mode = slack.mode === "bot" || slack.mode === "webhook" ? slack.mode : "server";
  const method = o.mergeMethod === "MERGE" || o.mergeMethod === "REBASE" ? o.mergeMethod : "SQUASH";
  return {
    version: 2,
    demoMode: DEMO_ONLY || bool(o.demoMode, DEFAULT_CONFIG.demoMode),
    repos: strList(o.repos, REPO_RE),
    hiddenRepos: strList(o.hiddenRepos, REPO_RE),
    repoGroups: groups,
    teams,
    sections,
    slackMembers: members,
    sla: {
      staleAfterHours: num(sla.staleAfterHours, DEFAULT_SLA.staleAfterHours),
      unaddressedAfterHours: num(sla.unaddressedAfterHours, DEFAULT_SLA.unaddressedAfterHours),
      followUpAfterHours: num(sla.followUpAfterHours, DEFAULT_SLA.followUpAfterHours),
      nudgeCooldownHours: num(sla.nudgeCooldownHours, DEFAULT_SLA.nudgeCooldownHours),
    },
    slack: {
      mode,
      botToken: str(slack.botToken, 300),
      webhookUrl: str(slack.webhookUrl, 300),
    },
    mergeMethod: method,
  };
}

/** Strip secrets before a config leaves the browser (exports) or the server (/api/config). */
export function redactConfig(c: WorkspaceConfig): WorkspaceConfig {
  return {
    ...c,
    slack: { ...c.slack, botToken: "", webhookUrl: "" },
    teams: c.teams.map((t) => ({ ...t, slackWebhookUrl: "", slackBotToken: "" })),
  };
}

const TEAM_REPO_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;

/** A team's repos: "owner/name", lowercase, de-duplicated. Older teams have none. */
export function teamRepos(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out = new Set<string>();
  for (const r of v) {
    const k = typeof r === "string" ? r.trim().toLowerCase() : "";
    if (TEAM_REPO_RE.test(k)) out.add(k);
    if (out.size >= 2000) break;
  }
  return [...out];
}

/** Which team (if any) a GitHub login belongs to. First match wins. */
export function teamOf(teams: Team[], login: string): Team | undefined {
  const l = login.toLowerCase();
  return teams.find((t) => t.members.some((m) => m.toLowerCase() === l));
}
