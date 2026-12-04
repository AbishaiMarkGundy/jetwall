"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DEMO_REPOS, demoAction, demoHistory, demoPulls, demoQueues } from "@/lib/demo";
import type { HistoryPayload, PullsPayload, QueuesPayload } from "@/lib/types";
import { useWorkspaceConfig } from "./useWorkspaceConfig";
import { withBase } from "@/lib/basePath";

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

export function usePulls() {
  const { config, hydrated } = useWorkspaceConfig();
  const repos = useScopedRepos();
  return useQuery<PullsPayload>({
    queryKey: ["pulls", config.demoMode, repos],
    queryFn: () => (config.demoMode ? demoPulls(repos) : post("/api/github/pulls", { repos })),
    enabled: hydrated,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 2,
  });
}

export function useQueues() {
  const { config, hydrated } = useWorkspaceConfig();
  const repos = useScopedRepos();
  return useQuery<QueuesPayload>({
    queryKey: ["queues", config.demoMode, repos],
    queryFn: () => (config.demoMode ? demoQueues(repos) : post("/api/github/queues", { repos })),
    enabled: hydrated && repos.length > 0,
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 2,
  });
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
        : post("/api/github/history", typeof range === "number" ? { repos, days: range } : { repos, from: range!.from, to: range!.to }),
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
      qc.invalidateQueries({ queryKey: ["pulls"] });
      qc.invalidateQueries({ queryKey: ["queues"] });
      qc.invalidateQueries({ queryKey: ["history"] });
    },
  });
}
