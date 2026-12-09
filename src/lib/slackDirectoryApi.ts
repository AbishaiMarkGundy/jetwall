/** GET/POST /api/slack/directory. Never a token. */
export interface DirectoryPayload {
  state: "idle" | "loading" | "ready" | "disabled";
  /** Slack accounts read so far in the current (or last) build. */
  scanned: number;
  /** People matched from the directory since the server started. */
  matched: number;
  builtAt?: string;
  error?: string;
  disabledUntil?: string;
  workspace: { id: string; name: string } | null;
  canRefresh: boolean;
}
