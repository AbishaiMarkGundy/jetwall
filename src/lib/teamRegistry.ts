import { parseStaleSchedule } from "./staleSchedule";
import { BOT_TOKEN_RE, parseTeam, type Team, type WorkflowMentions } from "./config";

export const WORKFLOW_MENTION_LABEL: Record<WorkflowMentions, string> = {
  slots: "user1…user5 variables",
  "user-variable": "single user variable",
  "text-only": "text only",
};

/** What browsers see instead of a stored team webhook URL. */
export const REDACTED_WEBHOOK = "(set on server)";
/** What browsers see instead of a stored team Slack bot token. */
export const REDACTED_BOT_TOKEN = "(bot token stored on server)";

/** Parse a team sent by a browser, keeping the redacted-webhook placeholder
 * (so saving a team doesn't erase a webhook the browser never saw). */
export function parseIncomingTeam(raw: unknown): Team | null {
  const team = parseTeam(raw);
  if (team && (raw as { slackWebhookUrl?: unknown } | null)?.slackWebhookUrl === REDACTED_WEBHOOK) team.slackWebhookUrl = REDACTED_WEBHOOK;
  if (team && (raw as { slackBotToken?: unknown } | null)?.slackBotToken === REDACTED_BOT_TOKEN) team.slackBotToken = REDACTED_BOT_TOKEN;
  return team;
}

export type RegistryBackend = "kubernetes" | "file" | "none";
export type ProposalKind = "create" | "update" | "delete";

export interface TeamProposal {
  id: string;
  kind: ProposalKind;
  teamId: string;
  /** The proposed team (for delete: the team being removed). */
  team: Team;
  /** Updates: only the fields changed, and the team rev they were based on. Older proposals have neither. */
  patch?: TeamPatch;
  baseRev?: number;
  note: string;
  proposedBy: string;
  proposedAt: string;
}

export interface TeamRegistryPayload {
  backend: RegistryBackend;
  teams: Team[];
  proposals: TeamProposal[];
  /** May save directly and approve/reject others' proposals (JETWALL_ADMINS). */
  canApprove: boolean;
  /** Human-readable location: "secret jetwall/jetwall-teams" or a file path. */
  location: string | null;
  /** Recent changes to shared teams, newest first (no secret values). */
  audit?: AuditEntry[];
  error?: string;
}

/** Apply a proposal to a team list (pure; used by both backends and tests). */
export function applyProposal(teams: Team[], p: Pick<TeamProposal, "kind" | "teamId" | "team">): Team[] {
  if (p.kind === "delete") return teams.filter((t) => t.id !== p.teamId);
  const exists = teams.some((t) => t.id === p.teamId);
  if (p.kind === "create" && exists) throw new Error(`A team with id "${p.teamId}" already exists`);
  if (p.kind === "update" && !exists) throw new Error(`Team "${p.teamId}" no longer exists`);
  const team = { ...p.team, id: p.teamId };
  return exists ? teams.map((t) => (t.id === p.teamId ? team : t)) : [...teams, team];
}

/** What changed, for proposal review. */
export function describeChange(before: Team | undefined, after: Team, kind: ProposalKind): string[] {
  if (kind === "create") {
    const out = [`New team with ${after.members.length} member(s): ${after.members.join(", ") || "none"}`];
    if (after.repos.length) out.push(`Own ${after.repos.join(", ")}`);
    return out;
  }
  if (kind === "delete") return [`Remove team ${after.name}`];
  if (!before) return ["Team no longer exists"];
  const out: string[] = [];
  if (before.name !== after.name) out.push(`Rename ${before.name} → ${after.name}`);
  const added = after.members.filter((m) => !before.members.includes(m));
  const removed = before.members.filter((m) => !after.members.includes(m));
  if (added.length) out.push(`Add ${added.join(", ")}`);
  if (removed.length) out.push(`Remove ${removed.join(", ")}`);
  if (before.githubTeam !== after.githubTeam) out.push(`GitHub team → ${after.githubTeam || "none"}`);
  if (JSON.stringify(before.sprint) !== JSON.stringify(after.sprint)) out.push(`Sprint: ${after.sprint.lengthDays} days from ${after.sprint.anchor}, "${after.sprint.namePrefix}"`);
  if (JSON.stringify(before.wipLimits) !== JSON.stringify(after.wipLimits)) out.push("WIP limits changed");
  if (before.slackChannel !== after.slackChannel) out.push(`Slack channel → ${after.slackChannel || "none"}`);
  if (JSON.stringify(before.notify) !== JSON.stringify(after.notify)) out.push("Notification settings changed");
  if (JSON.stringify(before.schedule ?? null) !== JSON.stringify(after.schedule ?? null)) out.push(after.schedule ? `Daily schedule → ${after.schedule.cron} (${after.schedule.timeZone})` : "Daily schedule → instance default");
  const repoAdds = after.repos.filter((r) => !before.repos.includes(r));
  const repoDrops = before.repos.filter((r) => !after.repos.includes(r));
  if (repoAdds.length) out.push(`Own ${repoAdds.join(", ")}`);
  if (repoDrops.length) out.push(`Stop owning ${repoDrops.join(", ")}`);
  if (before.workflowMentions !== after.workflowMentions) out.push(`Workflow mentions → ${WORKFLOW_MENTION_LABEL[after.workflowMentions]}`);
  return out.length ? out : ["No visible changes"];
}

// --- Partial updates, revisions, audit ---------------------------------------
// Settings sends only the fields a user changed (a patch) plus the team `rev` the
// edit started from. The server merges the patch into the stored team, and refuses
// (409) when the team has moved on, so a stale page can't overwrite someone else's
// members, webhook or sprint.

/** Team fields a patch may change. The webhook is separate: it can be set, or removed explicitly. */
export const PATCH_FIELDS = ["name", "members", "githubTeam", "slackChannel", "sprint", "wipLimits", "notify", "workflowMentions", "repos", "schedule"] as const;
export type PatchField = (typeof PATCH_FIELDS)[number];

export type TeamPatch = Partial<Pick<Team, PatchField>> & {
  /** A new webhook URL. Blank or missing never clears the stored one. */
  slackWebhookUrl?: string;
  /** Explicitly remove the stored webhook (approvers only). */
  removeWebhook?: true;
  /** A new Slack bot token ("xoxb-…"). Blank or missing never clears the stored one. */
  slackBotToken?: string;
  /** Explicitly remove the team's Slack app token. */
  removeSlackBot?: true;
};

/** True when a patch (or create) touches the team's Slack app token. */
export const touchesBotToken = (p: TeamPatch | undefined) => !!(p && (p.slackBotToken || p.removeSlackBot));

const WEBHOOK_URL_RE = /^https:\/\/hooks\.slack\.com\/(services|workflows|triggers)\/[A-Za-z0-9/_-]+$/;

/**
 * Slack channel for a team: a channel ID (C… public, G… private) or "#name". User,
 * workspace and enterprise IDs (U…, W…, T…, E…) and DM IDs (D…) aren't channels.
 * Null when fine (blank is fine: no channel).
 */
export function channelError(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (/^#[a-z0-9][a-z0-9._-]{0,79}$/i.test(v)) return null;
  if (/^[CG][A-Z0-9]{8,}$/.test(v)) return null;
  const kind = { U: "a user", W: "a user", T: "a workspace", E: "an enterprise", D: "a direct message" }[v[0]];
  if (kind && /^[UWTED][A-Z0-9]{8,}$/.test(v)) return `"${v}" is ${kind} ID, not a channel. Use a channel ID (C… or G…) or #channel-name.`;
  return `"${v}" isn't a Slack channel. Use a channel ID (C… or G…) or #channel-name.`;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The patch that turns `base` into `draft`: only fields that differ. A webhook is
 * included only when a new URL was typed (never blank, never the redacted placeholder).
 */
export function diffTeam(base: Team, draft: Team, opts: { removeWebhook?: boolean; removeSlackBot?: boolean } = {}): TeamPatch {
  const patch: TeamPatch = {};
  for (const f of PATCH_FIELDS) if (!same(base[f], draft[f])) (patch as Record<string, unknown>)[f] = draft[f];
  const hook = draft.slackWebhookUrl.trim();
  if (opts.removeWebhook) patch.removeWebhook = true;
  else if (hook && hook !== REDACTED_WEBHOOK && hook !== base.slackWebhookUrl) patch.slackWebhookUrl = hook;
  const token = (draft.slackBotToken ?? "").trim();
  if (opts.removeSlackBot) patch.removeSlackBot = true;
  else if (token && token !== REDACTED_BOT_TOKEN && token !== base.slackBotToken) patch.slackBotToken = token;
  return patch;
}

export const isEmptyPatch = (p: TeamPatch) => Object.keys(p).length === 0;

/** Validate and normalize a patch sent by a browser. */
export function parseTeamPatch(raw: unknown): { patch: TeamPatch } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Expected a patch object" };
  const o = raw as Record<string, unknown>;
  const patch: TeamPatch = {};
  for (const f of PATCH_FIELDS) {
    if (!(f in o)) continue;
    // parseTeam normalizes each field the same way it does a whole team.
    const parsed = parseTeam({ name: "x", [f]: o[f] })!;
    if (f === "name") {
      const name = typeof o.name === "string" ? o.name.trim() : "";
      if (!name) return { error: "A team needs a name" };
      patch.name = parseTeam({ name })!.name;
    } else if (f === "schedule") {
      if (o.schedule !== null) {
        const p = parseStaleSchedule(o.schedule);
        if (!p.ok) return { error: `Bad schedule: ${p.error}` };
      }
      patch.schedule = parsed.schedule;
    } else if (f === "slackChannel") {
      const err = channelError(typeof o.slackChannel === "string" ? o.slackChannel : "");
      if (err) return { error: err };
      patch.slackChannel = parsed.slackChannel;
    } else {
      (patch as Record<string, unknown>)[f] = parsed[f];
    }
  }
  if (o.removeWebhook === true) patch.removeWebhook = true;
  else if (typeof o.slackWebhookUrl === "string" && o.slackWebhookUrl.trim() && o.slackWebhookUrl.trim() !== REDACTED_WEBHOOK) {
    const hook = o.slackWebhookUrl.trim();
    if (!WEBHOOK_URL_RE.test(hook)) return { error: "Webhook URL must be an https://hooks.slack.com/ URL" };
    patch.slackWebhookUrl = hook;
  }
  if (o.removeSlackBot === true) patch.removeSlackBot = true;
  else if (typeof o.slackBotToken === "string" && o.slackBotToken.trim() && o.slackBotToken.trim() !== REDACTED_BOT_TOKEN) {
    const token = o.slackBotToken.trim();
    if (!BOT_TOKEN_RE.test(token)) return { error: "Slack bot token must start with xoxb- (from the app's OAuth & Permissions page)" };
    patch.slackBotToken = token;
  }
  return { patch };
}

/** Merge a patch into a team. Fields not in the patch are left exactly as they were. */
export function applyTeamPatch(team: Team, patch: TeamPatch): Team {
  const next: Team = { ...team };
  for (const f of PATCH_FIELDS) if (patch[f] !== undefined) (next as unknown as Record<string, unknown>)[f] = structuredClone(patch[f]);
  if (patch.removeWebhook) next.slackWebhookUrl = "";
  else if (patch.slackWebhookUrl && patch.slackWebhookUrl !== REDACTED_WEBHOOK) next.slackWebhookUrl = patch.slackWebhookUrl;
  if (patch.removeSlackBot) {
    next.slackBotToken = "";
    next.slackWorkspace = null;
  } else if (patch.slackBotToken && patch.slackBotToken !== REDACTED_BOT_TOKEN && patch.slackBotToken !== team.slackBotToken) {
    next.slackBotToken = patch.slackBotToken;
    next.slackWorkspace = null;
  }
  return next;
}

/** Field names a patch touches, for the audit log. Never values: webhooks are secrets. */
export function patchFields(patch: TeamPatch): string[] {
  const out: string[] = PATCH_FIELDS.filter((f) => patch[f] !== undefined);
  if (patch.removeWebhook) out.push("slackWebhookUrl (removed)");
  else if (patch.slackWebhookUrl) out.push("slackWebhookUrl (set)");
  if (patch.removeSlackBot) out.push("Slack bot (removed)");
  else if (patch.slackBotToken) out.push("Slack bot (set)");
  return out;
}

/** One applied change to a shared team. */
export interface AuditEntry {
  at: string;
  /** GitHub login that saved it (for an approved proposal: the approver). */
  by: string;
  /** For an approved proposal: who proposed it. */
  proposedBy?: string;
  teamId: string;
  team: string;
  action: ProposalKind;
  fields: string[];
}

export const AUDIT_MAX = 200;
