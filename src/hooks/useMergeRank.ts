"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { withBase } from "@/lib/basePath";
import { demoMergeRank, demoMergeRankChange } from "@/lib/demo";
import { RankError } from "@/lib/mergeRank";
import type { MergeRankPayload, MergeRankRequest } from "@/lib/mergeRankApi";
import { ApiError } from "./useGitHubData";
import { useWorkspaceConfig } from "./useWorkspaceConfig";

/** Someone else changed the order first. Carries the current list, already loaded into the page. */
export class RankConflictError extends ApiError {
  constructor(
    message: string,
    public current: MergeRankPayload,
  ) {
    super(message, 409);
  }
}

/** Turns a POST response into a payload, or the error the page shows. */
export async function readRankResponse(res: Response): Promise<MergeRankPayload> {
  const json = await res.json().catch(() => ({}));
  if (res.status === 409 && json?.conflict) throw new RankConflictError(json.error ?? "The priority list changed", json.conflict as MergeRankPayload);
  if (!res.ok) throw new ApiError(json?.error ?? `Request failed (${res.status})`, res.status);
  return json as MergeRankPayload;
}

const KEY = "merge-rank";

/** The prioritized PRs. Never calls GitHub (the server only reads the shared store). */
export function useMergeRank() {
  const { config, hydrated } = useWorkspaceConfig();
  return useQuery<MergeRankPayload>({
    queryKey: [KEY, config.demoMode],
    queryFn: async () => {
      if (config.demoMode) return demoMergeRank();
      const res = await fetch(withBase("/api/merge-rank"), { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new ApiError(json?.error ?? `Request failed (${res.status})`, res.status);
      return json as MergeRankPayload;
    },
    enabled: hydrated,
    staleTime: 10_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 2,
  });
}

/** Bump, move down, remove or prune. On success and on a 409 the page shows the server's current list. */
export function useMergeRankChange() {
  const { config } = useWorkspaceConfig();
  const qc = useQueryClient();
  return useMutation<MergeRankPayload, Error, MergeRankRequest>({
    mutationFn: async (body) => {
      if (config.demoMode) {
        try {
          return await demoMergeRankChange(body);
        } catch (err) {
          if (err instanceof RankError) throw new ApiError(err.message, err.status);
          throw err;
        }
      }
      const res = await fetch(withBase("/api/merge-rank"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return readRankResponse(res);
    },
    onSuccess: (data) => qc.setQueryData([KEY, config.demoMode], data),
    onError: (err) => {
      if (err instanceof RankConflictError) qc.setQueryData([KEY, config.demoMode], err.current);
    },
  });
}
