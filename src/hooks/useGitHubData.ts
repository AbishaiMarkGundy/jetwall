"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { DEMO_REPOS, demoAction, demoHistory, demoPulls, demoQueues } from "@/lib/demo";
import type { HistoryPayload, PullsPayload, QueuesPayload } from "@/lib/types";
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

/** Scoped repos: demo repos in Demo Mode, otherwise the user's configured list. */
export function useScopedRepos(): string[] {
  const { config } = useWorkspaceConfig();
  return config.demoMode ? DEMO_REPOS : config.repos;
}

// --- Rate-limit-aware polling -------------------------------------------------
// The server reports GitHub's remaining budget with every payload. While it's low,
// automatic refetches (interval and window focus) stop until it resets; the
// refresh buttons still work. Polling also pauses while the tab is hidden.

let rateLimit: RateLimit | null = null;
const listeners = new Set<() => void>();

export function noteRateLimit(rl: RateLimit | null | undefined) {
  if (!rl) return;
  const next = mergeRateLimit(rateLimit, rl);
  if (next?.remaining === rateLimit?.remaining && next?.resetAt === rateLimit?.resetAt) return;
  rateLimit = next;
  listeners.forEach((l) => l());
}

export const getRateLimit = () => rateLimit;

export function useRateLimit(): RateLimit | null {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    getRateLimit,
    () => null,
  );
}

/** Query keys whose next fetch is a user-initiated refresh (bypasses the server's cache and low-budget guard). */
const forceNext = new Set<string>();
const takeForce = (kind: string) => forceNext.delete(kind);

/** Polling options shared by the live GitHub queries. */
const polite = (baseMs: number) => ({
  refetchInterval: () => pollInterval(baseMs, rateLimit),
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: () => !isRateLimitLow(rateLimit),
});

async function postTracked<T extends { rateLimit?: RateLimit | null }>(url: string, body: Record<string, unknown>, kind: string): Promise<T> {
  const force = takeForce(kind);
  const res = await post<T>(url, force ? { ...body, force: true } : body);
  noteRateLimit(res.rateLimit);
  return res;
}

function useRefresh(kind: string, refetch: () => Promise<unknown>) {
  return useCallback(() => {
    forceNext.add(kind);
    return refetch();
  }, [kind, refetch]);
}

export function usePulls() {
  const { config, hydrated } = useWorkspaceConfig();
  const repos = useScopedRepos();
  const query = useQuery<PullsPayload>({
    queryKey: ["pulls", config.demoMode, repos],
    queryFn: () => (config.demoMode ? demoPulls(repos) : postTracked<PullsPayload>("/api/github/pulls", { repos }, "pulls")),
    enabled: hydrated,
    staleTime: 30_000,
    ...polite(60_000),
    retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 2,
  });
  /** Refresh now, from GitHub (not the server cache), even while the budget is low. */
  const refresh = useRefresh("pulls", query.refetch);
  return Object.assign(query, { refresh });
}

export function useQueues() {
  const { config, hydrated } = useWorkspaceConfig();
  const repos = useScopedRepos();
  const query = useQuery<QueuesPayload>({
    queryKey: ["queues", config.demoMode, repos],
    queryFn: () => (config.demoMode ? demoQueues(repos) : postTracked<QueuesPayload>("/api/github/queues", { repos }, "queues")),
    enabled: hydrated && repos.length > 0,
    staleTime: 15_000,
    ...polite(30_000),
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

/** Merged-PR history for "past N days" or an exact { from, to } window (ms). */
export function useHistory(range: number | { from: number; to: number } | null) {
  const { config, hydrated } = useWorkspaceConfig();
  const repos = useScopedRepos();
  // Round to the minute so live ranges don't refetch on every render.
  const key = range === null ? null : typeof range === "number" ? range : [Math.floor(range.from / 60_000), Math.floor(range.to / 60_000)];
  return useQuery<HistoryPayload>({
    queryKey: ["history", config.demoMode, repos, key],
    queryFn: () =>
      config.demoMode
        ? demoHistory(range!, repos)
        : postTracked<HistoryPayload>("/api/github/history", typeof range === "number" ? { repos, days: range } : { repos, from: range!.from, to: range!.to }, "history"),
    enabled: hydrated && repos.length > 0 && range !== null,
    staleTime: 60_000,
    retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 1,
  });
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
