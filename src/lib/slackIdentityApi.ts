import { DEFAULT_WORKSPACE, identityIn } from "./slackIdentity";
import type { RegistryBackend } from "./teamRegistry";

/** `source`: "directory" when Jetwall found the person in the Slack directory; otherwise typed in. */
export type IdentityView = { slackId: string; handle?: string; updatedAt: string; updatedBy?: string; source?: "directory" };

/** GET /api/slack/identities, and every successful POST. */
export interface SlackIdentitiesPayload {
  /** Lowercase GitHub login → Slack workspace id ("T…" or "default") → identity. `updatedBy` only for approvers. */
  identities: Record<string, Record<string, IdentityView>>;
  /** The server bot's (SLACK_BOT_TOKEN) workspace, when there is one. Never the token. */
  serverWorkspace: { id: string; name: string } | null;
  /** Lowercase login → primary team id, for people on several teams. */
  primaryTeams: Record<string, string>;
  rev: number;
  /** The signed-in user. */
  login: string | null;
  canEdit: {
    /** Approver: may set or remove anyone's. */
    approver: boolean;
    /** Lowercase logins this user may set (self and teammates). Removing someone else's needs an approver. */
    logins: string[];
  };
  backend: RegistryBackend | "demo";
}

export type SlackIdentityRequest =
  | { login: string; slackId?: string; handle?: string; primaryTeamId?: string | null; workspaceId?: string; baseRev: number }
  | { login: string; remove: true; workspaceId?: string; baseRev: number }
  | { import: { login: string; slackId?: string; handle?: string }[]; workspaceId?: string; baseRev: number };

/** The workspace a team's Slack IDs are for: its own app's, else the server bot's, else "default". */
export function teamWorkspaceId(team: { slackWorkspace?: { id: string } | null } | null | undefined, data: Pick<SlackIdentitiesPayload, "serverWorkspace"> | undefined): string {
  return team?.slackWorkspace?.id ?? data?.serverWorkspace?.id ?? DEFAULT_WORKSPACE;
}

/** One login's identity in a workspace (default: the server's). */
export function identityFor(data: SlackIdentitiesPayload | undefined, login: string, workspaceId?: string): IdentityView | null {
  if (!data) return null;
  const ws = workspaceId ?? data.serverWorkspace?.id ?? DEFAULT_WORKSPACE;
  return identityIn(data.identities[login.toLowerCase()], ws, data.serverWorkspace?.id) ?? null;
}

/** POST result for an import. */
export interface SlackIdentityImportResult extends SlackIdentitiesPayload {
  imported: string[];
  rejected: { login: string; reason: string }[];
}
