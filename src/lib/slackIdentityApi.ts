import type { RegistryBackend } from "./teamRegistry";

/** GET /api/slack/identities, and every successful POST. */
export interface SlackIdentitiesPayload {
  /** Keyed by lowercase GitHub login. `updatedBy` only for approvers. */
  identities: Record<string, { slackId: string; handle?: string; updatedAt: string; updatedBy?: string }>;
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
  | { login: string; slackId?: string; handle?: string; primaryTeamId?: string | null; baseRev: number }
  | { login: string; remove: true; baseRev: number }
  | { import: { login: string; slackId?: string; handle?: string }[]; baseRev: number };

/** POST result for an import. */
export interface SlackIdentityImportResult extends SlackIdentitiesPayload {
  imported: string[];
  rejected: { login: string; reason: string }[];
}
