// Who each GitHub login is in Slack, shared by everyone on the instance.
//
// Keyed by lowercase GitHub login, then by Slack workspace: teams can run their own
// Slack app in their own workspace, and a member ID only means something in the
// workspace it came from. "default" holds IDs saved before workspaces were known
// (moved under the server bot's workspace once that's known, see migrateWorkspace).
// People enter their Slack member ID (and, optionally, a handle to show); bots can
// also find people by email. Stored in the shared registry doc next to teams,
// with its own revision and audit log (field names only, never values).
//
// Pure: the server applies changes with it, Demo Mode does the same in memory.
import { LOGIN_RE, type SlackMember, type Team } from "./config";

export interface SlackIdentity {
  slackId: string;
  /** Display only, without the leading "@". */
  handle?: string;
  updatedBy: string;
  updatedAt: string;
  /** How it was found: typed in Settings ("saved", the default) or matched in the Slack directory. */
  source?: "saved" | "directory";
}

export interface IdentityAuditEntry {
  at: string;
  by: string;
  login: string;
  /** The Slack workspace the ID is for. Older entries have none ("default"). */
  workspace?: string;
  /** e.g. "slackId (set)", "handle (removed)". Never the values. */
  field: string;
}

export interface SlackIdentities {
  rev: number;
  /** Lowercase GitHub login → workspace id ("T…", or "default") → identity. */
  members: Record<string, Record<string, SlackIdentity>>;
  /**
   * Lowercase login → team id: where this person's PRs go when they're on several
   * teams and no team owns the repo. Same edit rules as the Slack ID.
   */
  primaryTeams: Record<string, string>;
  /** The last IDENTITY_AUDIT_MAX changes, oldest first. */
  audit: IdentityAuditEntry[];
}

export const EMPTY_IDENTITIES: SlackIdentities = { rev: 0, members: {}, primaryTeams: {}, audit: [] };

const TEAM_ID_RE = /^[\w.-]{1,60}$/;
export const IDENTITY_AUDIT_MAX = 200;
export const MEMBER_ID_HELP = "In Slack: click the person's name → View full profile → ⋮ → Copy member ID";

const MEMBER_ID_RE = /^[UW][A-Z0-9]{6,}$/;

/** Where IDs live when no workspace is known. */
export const DEFAULT_WORKSPACE = "default";
const WORKSPACE_RE = /^[TE][A-Z0-9]{6,20}$/;
export const isWorkspaceKey = (v: unknown): v is string => v === DEFAULT_WORKSPACE || (typeof v === "string" && WORKSPACE_RE.test(v));

/** Why `raw` isn't a Slack member ID, or null. Blank is an error: callers handle "remove" separately. */
export function slackIdError(raw: unknown): string | null {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v) return "Enter the person's Slack member ID (it starts with U or W)";
  if (MEMBER_ID_RE.test(v)) return null;
  if (/^[ETCGD][A-Z0-9]{6,}$/.test(v)) return "That's a workspace/channel ID; copy the member ID from the person's Slack profile";
  if (MEMBER_ID_RE.test(v.toUpperCase())) return "Slack member IDs are uppercase, like U012ABCDEF";
  if (v.startsWith("@")) return "That's a handle. Put it in the handle field; the member ID looks like U012ABCDEF";
  return "That isn't a Slack member ID. It looks like U012ABCDEF";
}

/** Display handle: trimmed, without a leading "@", no markup characters. Empty when none. */
export function cleanHandle(raw: unknown): string {
  return (typeof raw === "string" ? raw : "")
    .trim()
    .replace(/^@+/, "")
    .replace(/[<>*_`|]/g, "")
    .slice(0, 80)
    .trim();
}

const lc = (s: string) => s.toLowerCase();

/** Lenient: older docs have none, junk entries are dropped. Never throws. */
export function parseIdentities(raw: unknown): SlackIdentities {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const members: Record<string, Record<string, SlackIdentity>> = {};
  const src = o.members && typeof o.members === "object" ? (o.members as Record<string, unknown>) : {};
  const entry = (v: unknown): SlackIdentity | null => {
    const e = v as Record<string, unknown> | null;
    if (!e || typeof e !== "object" || slackIdError(e.slackId)) return null;
    const handle = cleanHandle(e.handle);
    return {
      slackId: String(e.slackId).trim(),
      ...(handle ? { handle } : {}),
      updatedBy: typeof e.updatedBy === "string" ? e.updatedBy.slice(0, 60) : "",
      updatedAt: typeof e.updatedAt === "string" ? e.updatedAt.slice(0, 40) : "",
      ...(e.source === "directory" ? { source: "directory" as const } : {}),
    };
  };
  for (const [login, v] of Object.entries(src)) {
    if (!LOGIN_RE.test(login) || !v || typeof v !== "object") continue;
    // Before workspaces: { slackId, handle, … } directly. Now: { [workspace]: { slackId, … } }.
    const byWs: Record<string, SlackIdentity> = {};
    if ("slackId" in v) {
      const e = entry(v);
      if (e) byWs[DEFAULT_WORKSPACE] = e;
    } else {
      for (const [ws, x] of Object.entries(v as Record<string, unknown>)) {
        const e = isWorkspaceKey(ws) ? entry(x) : null;
        if (e) byWs[ws] = e;
      }
    }
    if (Object.keys(byWs).length) members[lc(login)] = { ...members[lc(login)], ...byWs };
  }
  const audit = (Array.isArray(o.audit) ? o.audit : [])
    .filter((a): a is IdentityAuditEntry => {
      const x = a as IdentityAuditEntry | null;
      return !!x && typeof x.at === "string" && typeof x.by === "string" && typeof x.login === "string" && typeof x.field === "string";
    })
    .slice(-IDENTITY_AUDIT_MAX);
  const primaryTeams: Record<string, string> = {};
  const pt = o.primaryTeams && typeof o.primaryTeams === "object" ? (o.primaryTeams as Record<string, unknown>) : {};
  for (const [login, id] of Object.entries(pt)) if (LOGIN_RE.test(login) && typeof id === "string" && TEAM_ID_RE.test(id)) primaryTeams[lc(login)] = id;
  const rev = Number(o.rev);
  return { rev: Number.isInteger(rev) && rev >= 0 ? rev : 0, members, primaryTeams, audit };
}

/**
 * IDs saved before workspaces ("default") belong to the server bot's workspace: move
 * them there. An ID already saved for that workspace wins. Same object when nothing moves.
 */
export function migrateWorkspace(s: SlackIdentities, serverWorkspaceId: string | null | undefined): SlackIdentities {
  if (!serverWorkspaceId || !isWorkspaceKey(serverWorkspaceId) || serverWorkspaceId === DEFAULT_WORKSPACE) return s;
  let moved = false;
  const members: SlackIdentities["members"] = {};
  for (const [login, byWs] of Object.entries(s.members)) {
    if (!byWs[DEFAULT_WORKSPACE]) {
      members[login] = byWs;
      continue;
    }
    moved = true;
    const { [DEFAULT_WORKSPACE]: legacy, ...rest } = byWs;
    members[login] = { ...rest, [serverWorkspaceId]: rest[serverWorkspaceId] ?? legacy };
  }
  return moved ? { ...s, members } : s;
}

/**
 * A login's identity in one workspace. With no server workspace known, "default" (IDs
 * from before workspaces) stands in for any workspace.
 */
export function identityIn<T>(byWs: Record<string, T> | undefined, workspaceId: string, serverWorkspaceId?: string | null): T | undefined {
  if (!byWs) return undefined;
  return byWs[workspaceId] ?? (!serverWorkspaceId || workspaceId === serverWorkspaceId ? byWs[DEFAULT_WORKSPACE] : undefined);
}

// ── Changes ──────────────────────────────────────────────────────────────────

export interface IdentityChange {
  login: string;
  /** Set or change the member ID. Omit to change only the handle. */
  slackId?: string;
  /** Set or change the handle; "" clears it. Omit to leave it. */
  handle?: string;
  /** Set the person's primary team; null clears it. Omit to leave it. */
  primaryTeamId?: string | null;
  remove?: true;
  /** The Slack workspace the ID is for ("T…"); "default" when unknown. */
  workspaceId?: string;
  baseRev: number;
}

export function parseIdentityChange(body: unknown): IdentityChange | { error: string } {
  const o = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const login = typeof o.login === "string" ? o.login.trim() : "";
  if (!LOGIN_RE.test(login)) return { error: "Expected a GitHub login" };
  if (!Number.isInteger(o.baseRev) || (o.baseRev as number) < 0) return { error: "Expected baseRev. Reload and try again." };
  const baseRev = o.baseRev as number;
  if (o.workspaceId !== undefined && !isWorkspaceKey(o.workspaceId)) return { error: "Expected a Slack workspace id (T…)" };
  const ws = o.workspaceId && o.workspaceId !== DEFAULT_WORKSPACE ? { workspaceId: o.workspaceId as string } : {};
  if (o.remove === true) return { login, remove: true, baseRev, ...ws };
  const change: IdentityChange = { login, baseRev, ...ws };
  if (o.slackId !== undefined) {
    const err = slackIdError(o.slackId);
    if (err) return { error: err };
    change.slackId = String(o.slackId).trim();
  }
  if (o.handle !== undefined) change.handle = cleanHandle(o.handle);
  if (o.primaryTeamId === null || o.primaryTeamId === "") change.primaryTeamId = null;
  else if (o.primaryTeamId !== undefined) {
    if (typeof o.primaryTeamId !== "string" || !TEAM_ID_RE.test(o.primaryTeamId)) return { error: "Expected a team id" };
    change.primaryTeamId = o.primaryTeamId;
  }
  if (change.slackId === undefined && change.handle === undefined && change.primaryTeamId === undefined) return { error: "Nothing to change" };
  return change;
}

export class IdentityError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 409,
  ) {
    super(message);
    this.name = "IdentityError";
  }
}

export const STALE_IDENTITIES = "Slack identities changed since you loaded them";

/** Logins (lowercase) who share at least one team with `login`, including `login`. */
export function teammatesOf(login: string, teams: readonly Team[]): Set<string> {
  const me = lc(login);
  const out = new Set<string>([me]);
  for (const t of teams) {
    const members = t.members.map(lc);
    if (members.includes(me)) members.forEach((m) => out.add(m));
  }
  return out;
}

/**
 * Who may edit whose Slack identity: anyone their own; team members for others on
 * their teams; approvers anyone. Removing someone else's needs an approver.
 */
export function canEditIdentity(actor: string, target: string, teams: readonly Team[], approver: boolean, remove = false): boolean {
  if (approver || lc(actor) === lc(target)) return true;
  if (remove) return false;
  return teammatesOf(actor, teams).has(lc(target));
}

function denyMessage(target: string, remove: boolean) {
  return remove
    ? `Only ${target} or an approver can remove ${target}'s Slack ID`
    : `You can set Slack IDs for yourself and people on your teams. ${target} isn't on any of your teams; ask them or an approver.`;
}

/** Applies one change (rev check, permission, audit). Throws IdentityError. */
export function applyIdentityChange(
  s: SlackIdentities,
  c: IdentityChange,
  actor: { login: string; approver: boolean },
  teams: readonly Team[],
  now: string,
): SlackIdentities {
  if (c.baseRev !== s.rev) throw new IdentityError(STALE_IDENTITIES, 409);
  if (!canEditIdentity(actor.login, c.login, teams, actor.approver, !!c.remove)) throw new IdentityError(denyMessage(c.login, !!c.remove), 403);
  const key = lc(c.login);
  const ws = c.workspaceId ?? DEFAULT_WORKSPACE;
  const cur = s.members[key]?.[ws];
  const entries: IdentityAuditEntry[] = [];
  const log = (field: string) => entries.push({ at: now, by: actor.login, login: key, field, ...(ws !== DEFAULT_WORKSPACE ? { workspace: ws } : {}) });
  const members = { ...s.members };
  const primaryTeams = { ...s.primaryTeams };

  if (c.primaryTeamId !== undefined && !c.remove) {
    const was = s.primaryTeams[key];
    if (c.primaryTeamId === null) {
      if (was) {
        delete primaryTeams[key];
        log("primaryTeam (removed)");
      }
    } else if (c.primaryTeamId !== was) {
      const team = teams.find((t) => t.id === c.primaryTeamId);
      if (!team) throw new IdentityError("That team no longer exists", 400);
      if (!team.members.some((m) => lc(m) === key)) throw new IdentityError(`${c.login} isn't on ${team.name}`, 400);
      primaryTeams[key] = team.id;
      log(`primaryTeam (${was ? "changed" : "set"})`);
    }
  }

  if (c.remove) {
    if (!cur) throw new IdentityError(`${c.login} has no Slack ID to remove`, 400);
    const { [ws]: _gone, ...rest } = members[key];
    void _gone;
    if (Object.keys(rest).length) members[key] = rest;
    else delete members[key];
    log("slackId (removed)");
    if (cur.handle) log("handle (removed)");
  } else if (c.slackId !== undefined || c.handle !== undefined) {
    const slackId = c.slackId ?? cur?.slackId;
    if (!slackId) throw new IdentityError(`Add ${c.login}'s Slack member ID first`, 400);
    const handle = c.handle === undefined ? cur?.handle : c.handle || undefined;
    if (!cur) log("slackId (set)");
    else if (cur.slackId !== slackId) log("slackId (changed)");
    const before = entries.length;
    if ((cur?.handle ?? "") !== (handle ?? "")) log(`handle (${!cur?.handle ? "set" : handle ? "changed" : "removed"})`);
    if (!cur || cur.slackId !== slackId || entries.length > before) members[key] = { ...members[key], [ws]: { slackId, ...(handle ? { handle } : {}), updatedBy: actor.login, updatedAt: now } };
  }
  if (!entries.length) return s; // nothing changed: no new revision
  return { rev: s.rev + 1, members, primaryTeams, audit: [...s.audit, ...entries].slice(-IDENTITY_AUDIT_MAX) };
}

/**
 * Import a browser's local map in one revision. Only logins on some team, with a
 * valid member ID, that the actor may edit. Emails (bot lookups) aren't IDs: skipped.
 */
export function importIdentities(
  s: SlackIdentities,
  entries: readonly { login: string; slackId?: string; handle?: string }[],
  baseRev: number,
  actor: { login: string; approver: boolean },
  teams: readonly Team[],
  now: string,
  workspaceId?: string,
): { next: SlackIdentities; imported: string[]; rejected: { login: string; reason: string }[] } {
  if (baseRev !== s.rev) throw new IdentityError(STALE_IDENTITIES, 409);
  const onTeams = new Set(teams.flatMap((t) => t.members.map(lc)));
  const imported: string[] = [];
  const rejected: { login: string; reason: string }[] = [];
  let next = s;
  for (const e of entries.slice(0, 500)) {
    const login = typeof e.login === "string" ? e.login.trim() : "";
    if (!LOGIN_RE.test(login)) {
      rejected.push({ login: String(e.login ?? ""), reason: "Not a GitHub login" });
      continue;
    }
    if (!onTeams.has(lc(login))) {
      rejected.push({ login, reason: "Not on any team" });
      continue;
    }
    const err = slackIdError(e.slackId);
    if (err) {
      rejected.push({ login, reason: err });
      continue;
    }
    try {
      const before = next;
      next = applyIdentityChange(
        next,
        { login, slackId: String(e.slackId).trim(), ...(e.handle ? { handle: cleanHandle(e.handle) } : {}), ...(workspaceId && workspaceId !== DEFAULT_WORKSPACE ? { workspaceId } : {}), baseRev: next.rev },
        actor,
        teams,
        now,
      );
      if (next !== before) imported.push(lc(login));
    } catch (x) {
      rejected.push({ login, reason: x instanceof Error ? x.message : String(x) });
    }
  }
  // One revision for the whole import.
  return { next: next === s ? s : { ...next, rev: s.rev + 1 }, imported, rejected };
}

// ── Slack directory ──────────────────────────────────────────────────────────

/**
 * JETWALL_GITHUB_LOGIN_SUFFIX: unset = strip any trailing "_<suffix>" (managed GitHub
 * accounts look like "<id>_<suffix>"); "" = use the login as is; anything else = strip
 * exactly that suffix.
 */
export function loginSuffix(env: string | undefined = process.env.JETWALL_GITHUB_LOGIN_SUFFIX): string | null {
  return env === undefined ? null : env.trim();
}

const ANY_SUFFIX = /_[a-z0-9]+$/i;

/**
 * The Slack username (`user.name`) a GitHub login maps to: the login without its trailing
 * suffix ("AB12CD_corp" → "ab12cd"), lowercased. The suffix is only stripped when
 * something is left ("_corp" stays "_corp").
 */
export function slackUsernameFor(login: string, suffix: string | null = loginSuffix()): string {
  const l = login.trim().toLowerCase();
  if (suffix === "") return l;
  if (suffix === null) {
    const m = ANY_SUFFIX.exec(l);
    return m && m.index > 0 ? l.slice(0, m.index) : l;
  }
  const s = suffix.toLowerCase();
  return l.endsWith(s) && l.length > s.length ? l.slice(0, -s.length) : l;
}

/**
 * Save people found in the Slack directory (one revision). Never replaces an identity
 * already saved for that workspace. Same object when nothing is new.
 */
export function recordDirectoryMatches(
  s: SlackIdentities,
  matches: readonly { login: string; slackId: string; handle?: string }[],
  workspaceId: string,
  now: string,
): SlackIdentities {
  const ws = isWorkspaceKey(workspaceId) ? workspaceId : DEFAULT_WORKSPACE;
  const members = { ...s.members };
  const entries: IdentityAuditEntry[] = [];
  for (const m of matches) {
    const key = lc(m.login);
    if (!LOGIN_RE.test(key) || slackIdError(m.slackId) || members[key]?.[ws]) continue;
    const handle = cleanHandle(m.handle);
    members[key] = { ...members[key], [ws]: { slackId: m.slackId, ...(handle ? { handle } : {}), updatedBy: "jetwall", updatedAt: now, source: "directory" } };
    entries.push({ at: now, by: "jetwall", login: key, field: "slackId (directory)", ...(ws !== DEFAULT_WORKSPACE ? { workspace: ws } : {}) });
  }
  if (!entries.length) return s;
  return { ...s, rev: s.rev + 1, members, audit: [...s.audit, ...entries].slice(-IDENTITY_AUDIT_MAX) };
}

// ── Resolution ───────────────────────────────────────────────────────────────

/** A resolved person: Slack ID and handle, if known. */
export type ResolvedMember = SlackMember & { handle?: string };

/**
 * One map for delivery in one Slack workspace, highest priority first: the shared
 * identity saved for that workspace, then the server's JETWALL_CONFIG slackMembers, then
 * a browser's own (legacy) map. The legacy maps' member IDs are the server workspace's,
 * so in another workspace only their emails are used (a bot looks those up).
 * Keys are lowercase logins.
 */
export function resolveMembers(
  shared: SlackIdentities["members"] | null | undefined,
  server: Record<string, SlackMember> | null | undefined,
  browser: Record<string, SlackMember> | null | undefined,
  workspaceId: string = DEFAULT_WORKSPACE,
  serverWorkspaceId?: string | null,
): Record<string, ResolvedMember> {
  const out: Record<string, ResolvedMember> = {};
  const home = workspaceId === DEFAULT_WORKSPACE || !serverWorkspaceId || workspaceId === serverWorkspaceId;
  const layer = (m: Record<string, ResolvedMember> | null | undefined) => {
    for (const [login, v] of Object.entries(m ?? {})) {
      if (!v) continue;
      const use = home ? v : v.email ? { email: v.email } : null;
      if (use && (use.slackId || use.email)) out[lc(login)] = { ...use };
    }
  };
  layer(browser);
  layer(server);
  for (const [login, byWs] of Object.entries(shared ?? {})) {
    const e = identityIn(byWs, workspaceId, serverWorkspaceId);
    if (e) out[lc(login)] = { ...out[lc(login)], slackId: e.slackId, ...(e.handle ? { handle: e.handle } : {}) };
  }
  return out;
}

/** Recipients once each (case-insensitive), in order. */
export function uniqueLogins(logins: readonly string[]): string[] {
  const seen = new Set<string>();
  return logins.filter((l) => {
    const k = l.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** How a login appears in plain text: "@handle" when known, else "@login". */
export function plainMention(members: Record<string, ResolvedMember>, login: string): string {
  return `@${members[lc(login)]?.handle || login}`;
}
