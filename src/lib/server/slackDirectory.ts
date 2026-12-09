import "server-only";
import { WebClient } from "@slack/web-api";
import { recordDirectoryMatches, slackUsernameFor } from "@/lib/slackIdentity";
import { redactTokens, serverBotWorkspace, slackErrorCode } from "@/lib/slack/workspace";
import { registryBackend } from "./registry";

// Tag people Jetwall has never seen: find them in their Slack workspace's directory
// (users.list, the users:read scope bots already have). The directory index lives in
// memory only, one per workspace, rebuilt at most every 12 hours; only the matches
// Jetwall actually uses are saved (as Slack identities with source "directory").

export const DIRECTORY_REFRESH_MS = 12 * 3_600_000;
export const DIRECTORY_DISABLE_MS = 12 * 3_600_000;
/** Slack's users.list is Tier 2: keep at least this long between pages. */
export const PAGE_GAP_MS = 3_000;
const PAGE_SIZE = 1000;
const MAX_PAGES = 500;
const FATAL = new Set(["missing_scope", "not_allowed_token_type", "invalid_auth", "account_inactive", "token_revoked"]);

type Entry = { id: string; handle: string };

interface WorkspaceState {
  index: Map<string, Entry> | null;
  builtAt: number;
  building: Promise<void> | null;
  disabledUntil: number;
  error: string | null;
  scanned: number;
  matched: number;
}

export interface DirectoryStatus {
  state: "idle" | "loading" | "ready" | "disabled";
  scanned: number;
  matched: number;
  builtAt?: string;
  error?: string;
  disabledUntil?: string;
}

const states = new Map<string, WorkspaceState>();

/** Test seams. */
export const directoryClock = {
  now: () => Date.now(),
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

/** Tests: forget every index. */
export function resetDirectoryState() {
  states.clear();
}

function stateFor(ws: string): WorkspaceState {
  let s = states.get(ws);
  if (!s) {
    s = { index: null, builtAt: 0, building: null, disabledUntil: 0, error: null, scanned: 0, matched: 0 };
    states.set(ws, s);
  }
  return s;
}

function retryAfterSeconds(err: unknown): number | null {
  const e = err as { code?: string; retryAfter?: unknown; data?: { error?: string } } | null;
  if (e?.code === "slack_webapi_rate_limited_error" || e?.data?.error === "ratelimited" || e?.data?.error === "rate_limited") {
    const n = Number(e?.retryAfter);
    return Number.isFinite(n) && n > 0 ? n : 30;
  }
  return null;
}

/** Page through users.list into `s.index`. Never throws: errors land in `s.error`. */
async function build(token: string, ws: string, s: WorkspaceState) {
  const client = new WebClient(token, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true });
  const index = new Map<string, Entry>();
  let cursor: string | undefined;
  let scanned = 0;
  let lastCall = 0;
  s.scanned = 0;
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const wait = lastCall + PAGE_GAP_MS - directoryClock.now();
      if (lastCall && wait > 0) await directoryClock.sleep(wait);
      lastCall = directoryClock.now();
      let res: Awaited<ReturnType<WebClient["users"]["list"]>>;
      try {
        res = await client.users.list({ limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
      } catch (err) {
        const after = retryAfterSeconds(err);
        if (after === null) throw err;
        console.warn(`[jetwall] slack directory ${ws}: rate limited, waiting ${after}s`);
        await directoryClock.sleep(after * 1000);
        lastCall = directoryClock.now();
        page--;
        continue;
      }
      for (const u of res.members ?? []) {
        scanned++;
        if (!u.id || !u.name || u.deleted || u.is_bot || u.id === "USLACKBOT") continue;
        index.set(u.name.toLowerCase(), { id: u.id, handle: u.profile?.display_name || u.name });
      }
      s.scanned = scanned;
      console.info(`[jetwall] slack directory ${ws}: scanned ${scanned}`);
      cursor = res.response_metadata?.next_cursor || undefined;
      if (!cursor) break;
    }
    s.index = index;
    s.builtAt = directoryClock.now();
    s.error = null;
    console.info(`[jetwall] slack directory ${ws}: ready, ${index.size} people`);
  } catch (err) {
    const code = slackErrorCode(err);
    s.error = redactTokens(code ?? (err instanceof Error ? err.message : String(err)));
    if (code && FATAL.has(code)) s.disabledUntil = directoryClock.now() + DIRECTORY_DISABLE_MS;
    console.warn(`[jetwall] slack directory ${ws}: ${s.error}${s.disabledUntil > directoryClock.now() ? " (directory lookups off for 12h)" : ""}`);
  }
}

/** Start (or join) a build for `ws`. One build at a time per workspace. */
export function ensureIndex(token: string, ws: string, opts: { force?: boolean } = {}): Promise<void> {
  const s = stateFor(ws);
  if (s.building) return s.building;
  const now = directoryClock.now();
  if (s.disabledUntil > now && !opts.force) return Promise.resolve();
  if (s.index && now - s.builtAt < DIRECTORY_REFRESH_MS && !opts.force) return Promise.resolve();
  if (opts.force) s.disabledUntil = 0;
  s.building = build(token, ws, s).finally(() => {
    s.building = null;
  });
  return s.building;
}

export interface DirectoryLookup {
  ids: Map<string, Entry>;
  /** The index is still loading: misses may be found later. */
  pending: boolean;
}

/**
 * Logins → Slack users from the directory of workspace `ws`, without waiting: when the
 * index isn't ready a build starts in the background and `pending` is true.
 */
export function lookupDirectory(token: string, ws: string, logins: readonly string[]): DirectoryLookup {
  const s = stateFor(ws);
  const ids = new Map<string, Entry>();
  if (s.disabledUntil > directoryClock.now()) return { ids, pending: false };
  const stale = !s.index || directoryClock.now() - s.builtAt >= DIRECTORY_REFRESH_MS;
  if (stale) void ensureIndex(token, ws);
  if (!s.index) return { ids, pending: logins.length > 0 };
  for (const login of logins) {
    const hit = s.index.get(slackUsernameFor(login));
    if (hit) ids.set(login.toLowerCase(), hit);
  }
  s.matched += ids.size;
  return { ids, pending: false };
}

export function directoryStatus(ws: string): DirectoryStatus {
  const s = states.get(ws);
  if (!s) return { state: "idle", scanned: 0, matched: 0 };
  const now = directoryClock.now();
  const state = s.disabledUntil > now ? "disabled" : s.building ? "loading" : s.index ? "ready" : "idle";
  return {
    state,
    scanned: s.scanned,
    matched: s.matched,
    ...(s.builtAt ? { builtAt: new Date(s.builtAt).toISOString() } : {}),
    ...(s.error ? { error: s.error } : {}),
    ...(s.disabledUntil > now ? { disabledUntil: new Date(s.disabledUntil).toISOString() } : {}),
  };
}

/** Save matches as Slack identities (source "directory"). Fire and forget; never throws. */
export function persistMatches(ws: string, matches: { login: string; slackId: string; handle?: string }[]): Promise<void> {
  const backend = registryBackend();
  if (!backend || !matches.length) return Promise.resolve();
  const now = new Date(directoryClock.now()).toISOString();
  return backend
    .updateIdentities((cur) => recordDirectoryMatches(cur, matches, ws, now))
    .then(() => undefined)
    .catch((err) => console.warn(`[jetwall] couldn't save Slack directory matches: ${redactTokens(err instanceof Error ? err.message : String(err))}`));
}

/**
 * The directory lookup for one delivery. `routeToken` is the bot the post goes out with;
 * without one (webhook routes) the server bot is used, but only for its own workspace.
 * Returns null when there's no bot to ask.
 */
export async function directoryLookupFor(routeToken: string | null, workspaceId: string | null | undefined): Promise<((logins: string[]) => Promise<DirectoryLookup>) | null> {
  const serverToken = process.env.SLACK_BOT_TOKEN || null;
  let token = routeToken;
  if (!token && serverToken) {
    const sws = await serverBotWorkspace(serverToken);
    if (sws && (!workspaceId || workspaceId === "default" || workspaceId === sws.id)) token = serverToken;
  }
  if (!token) return null;
  const ws = (await serverBotWorkspace(token))?.id;
  if (!ws) return null;
  return async (logins) => {
    const found = lookupDirectory(token, ws, logins);
    void persistMatches(
      ws,
      [...found.ids].map(([login, e]) => ({ login, slackId: e.id, handle: e.handle })),
    );
    return found;
  };
}
