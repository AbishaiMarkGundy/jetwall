"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { DEMO_REPOS, demoAction, demoHistory, demoPulls, demoQueues } from "@/lib/demo";
import type { GitHubFeature, HistoryPayload, PullsPayload, QueuesPayload } from "@/lib/types";
import { historyCacheOptions, historyRangeKey, type HistoryRange } from "@/lib/historyQuery";
import { useWorkspaceConfig } from "./useWorkspaceConfig";
import { withBase } from "@/lib/basePath";
import { isRateLimitLow, mergeRateLimit, pollInterval, type RateLimit } from "@/lib/rateLimit";

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(withBase(url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 207) throw new ApiError(json.error ?? `Request failed (${res.status})`, res.status);
  return json as T;
}

export interface Me {
  authConfigured: boolean;
  oauthConfigured: boolean;
  signedIn: boolean;
  login: string | null;
  tokenSource: "session" | "env" | null;
  serverConfig: boolean;
  slackServer: { bot: boolean; webhook: boolean };
}

export function useMe() {
  return useQuery<Me>({
    queryKey: ["me"],
    queryFn: async () => (await fetch(withBase("/api/me"))).json(),
    staleTime: 5 * 60_000,
  });
}

/** Scoped repos: demo repos in Demo Mode, otherwise the shared list (as this user sees it) plus this browser's. */
export function useScopedRepos(): string[] {
  const { config, repos } = useWorkspaceConfig();
  return config.demoMode ? DEMO_REPOS : repos;
}

// --- Rate-limit-aware polling -------------------------------------------------
// The server reports GitHub's remaining budget with every payload. While it's low,
// automatic refetches (interval and window focus) stop until it resets; the
// refresh buttons still work. If GitHub refused calls outright (`rateLimited`),
// the server is serving cached data until `resumesAt`, so polling waits until
// then. While a cold start is still loading repos (`pending`), pulls poll faster.
// Polling also pauses while the tab is hidden.

export interface GitHubStatus {
  rateLimit: RateLimit | null;
  /** Epoch ms the server will call GitHub again after a rate-limit refusal. */
  limitedUntil: number | null;
  /** Configured repos the server hasn't loaded yet. */
  pending: number;
  /** The feature whose GitHub call was refused. */
  limitedBy: GitHubFeature | null;
}

let status: GitHubStatus = { rateLimit: null, limitedUntil: null, pending: 0, limitedBy: null };
const listeners = new Set<() => void>();

function setStatus(next: GitHubStatus) {
  const same =
    next.rateLimit?.remaining === status.rateLimit?.remaining &&
    next.rateLimit?.resetAt === status.rateLimit?.resetAt &&
    next.limitedUntil === status.limitedUntil &&
    next.pending === status.pending &&
    next.limitedBy === status.limitedBy;
  if (same) return;
  status = next;
  listeners.forEach((l) => l());
}

interface StatusFields {
  rateLimit?: RateLimit | null;
  rateLimited?: boolean;
  resumesAt?: string | null;
  pending?: number;
  limitedBy?: GitHubFeature | null;
}

export function noteGitHubStatus(res: StatusFields, kind: string) {
  const until = res.rateLimited && res.resumesAt ? Date.parse(res.resumesAt) : NaN;
  setStatus({
    rateLimit: res.rateLimit ? mergeRateLimit(status.rateLimit, res.rateLimit) : status.rateLimit,
    limitedUntil: Number.isFinite(until) ? until : res.rateLimited === false ? null : status.limitedUntil,
    pending: kind === "pulls" ? (res.pending ?? 0) : status.pending,
    limitedBy: Number.isFinite(until) ? (res.limitedBy ?? status.limitedBy) : res.rateLimited === false ? null : status.limitedBy,
  });
}

export const getGitHubStatus = () => status;
const NO_STATUS: GitHubStatus = { rateLimit: null, limitedUntil: null, pending: 0, limitedBy: null };

export function useGitHubStatus(): GitHubStatus {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    getGitHubStatus,
    () => NO_STATUS,
  );
}

/** Poll faster while a cold start is still loading repos. */
const PENDING_POLL_MS = 10_000;

/** Next automatic refetch: after a rate-limit refusal, once it lifts; `false` while the budget is low. */
export function nextPoll(baseMs: number, s: GitHubStatus, kind: string, now?: number): number | false {
  if (s.limitedUntil !== null) {
    const wait = s.limitedUntil - (now ?? Date.now());
    if (wait > 0) return Math.max(baseMs, wait + 2_000);
  }
  const interval = pollInterval(baseMs, s.rateLimit, now);
  return interval !== false && kind === "pulls" && s.pending > 0 ? Math.min(interval, PENDING_POLL_MS) : interval;
}

/** Query keys whose next fetch is a user-initiated refresh (bypasses the server's cache and low-budget guard). */
const forceNext = new Set<string>();
const takeForce = (kind: string) => forceNext.delete(kind);

/** Polling options shared by the live GitHub queries. */
const polite = (baseMs: number, kind: string) => ({
  refetchInterval: () => nextPoll(baseMs, status, kind),
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: () => !isRateLimitLow(status.rateLimit) && !(status.limitedUntil !== null && status.limitedUntil > Date.now()),
});

async function postTracked<T extends StatusFields>(url: string, body: Record<string, unknown>, kind: string): Promise<T> {
  const force = takeForce(kind);
  const res = await post<T>(url, force ? { ...body, force: true } : body);
  noteGitHubStatus(res, kind);
  return res;
}

function useRefresh(kind: string, refetch: () => Promise<unknown>) {
  return useCallback(() => {
    forceNext.add(kind);
    return refetch();
  }, [kind, refetch]);
}

export function usePulls() {
  const { config, hydrated, reposReady } = useWorkspaceConfig();
  const repos = useScopedRepos();
  const query = useQuery<PullsPayload>({
    queryKey: ["pulls", config.demoMode, repos],
    queryFn: () => (config.demoMode ? demoPulls(repos) : postTracked<PullsPayload>("/api/github/pulls", { repos }, "pulls")),
    enabled: hydrated && reposReady,
    staleTime: 30_000,
    ...polite(60_000, "pulls"),
    retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 2,
  });
  /** Refresh now, from GitHub (not the server cache), even while the budget is low. */
  const refresh = useRefresh("pulls", query.refetch);
  return Object.assign(query, { refresh });
}

export function useQueues() {
  const { config, hydrated, reposReady } = useWorkspaceConfig();
  const repos = useScopedRepos();
  const query = useQuery<QueuesPayload>({
    queryKey: ["queues", config.demoMode, repos],
    queryFn: () => (config.demoMode ? demoQueues(repos) : postTracked<QueuesPayload>("/api/github/queues", { repos }, "queues")),
    enabled: hydrated && reposReady && repos.length > 0,
    staleTime: 15_000,
    ...polite(30_000, "queues"),
    retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 2,
  });
  const refresh = useRefresh("queues", query.refetch);
  return Object.assign(query, { refresh });
}

export function useTeamMembersImport() {
  return useMutation({
    mutationFn: (githubTeam: string) => post<{ members: string[] }>("/api/github/team-members", { githubTeam }),
  });
}

/**
 * Merged-PR history for "past N days" or a fixed { from, to } window (ms). The key
 * is the exact window: callers resolve relative ranges to dates once (see
 * resolveRange), so time passing never starts a new query. See historyCacheOptions.
 */
export function useHistory(range: HistoryRange | null) {
  const { config, hydrated, reposReady } = useWorkspaceConfig();
  const repos = useScopedRepos();
  const query = useQuery<HistoryPayload>({
    queryKey: ["history", config.demoMode, repos, range === null ? null : historyRangeKey(range)],
    queryFn: () =>
      config.demoMode
        ? demoHistory(range!, repos)
        : postTracked<HistoryPayload>("/api/github/history", typeof range === "number" ? { repos, days: range } : { repos, from: range!.from, to: range!.to }, "history"),
    enabled: hydrated && reposReady && repos.length > 0 && range !== null,
    ...historyCacheOptions(range ?? 0),
    retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 1,
  });
  return query;
}

export type QueueActionKind = "enqueue" | "dequeue" | "merge" | "ready_for_review" | "convert_to_draft";

export function useQueueAction() {
  const { config } = useWorkspaceConfig();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ action, pullRequestId }: { action: QueueActionKind; pullRequestId: string }) => {
      if (config.demoMode) return demoAction(action, pullRequestId);
      // Direct merges can't be undone: always confirm outside Demo Mode.
      if (action === "merge" && !window.confirm(`Merge this pull request now (${config.mergeMethod.toLowerCase()})? This can't be undone.`)) {
        throw new Error("Merge cancelled");
      }
      return post("/api/github/actions", { action, pullRequestId, mergeMethod: config.mergeMethod });
    },
    onSettled: () => {
      // The action changed GitHub: skip the server's cache on the follow-up fetch.
      forceNext.add("pulls");
      forceNext.add("queues");
      qc.invalidateQueries({ queryKey: ["pulls"] });
      qc.invalidateQueries({ queryKey: ["queues"] });
      qc.invalidateQueries({ queryKey: ["history"] });
    },
  });
}
