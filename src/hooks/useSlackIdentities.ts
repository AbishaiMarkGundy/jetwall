"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { withBase } from "@/lib/basePath";
import { demoSlackIdentities, demoSlackIdentityChange } from "@/lib/demo";
import { IdentityError } from "@/lib/slackIdentity";
import { identityFor, type SlackIdentitiesPayload, type SlackIdentityImportResult, type SlackIdentityRequest } from "@/lib/slackIdentityApi";
import type { DirectoryPayload } from "@/lib/slackDirectoryApi";
import { ApiError } from "./useGitHubData";
import { useWorkspaceConfig } from "./useWorkspaceConfig";

/** Someone changed the identities first. Carries the current map, already loaded. */
export class IdentityConflictError extends ApiError {
  constructor(
    message: string,
    public current: SlackIdentitiesPayload,
  ) {
    super(message, 409);
  }
}

const KEY = "slack-identities";

/** The shared GitHub → Slack identities. Null data when there's no shared store. */
export function useSlackIdentities() {
  const { config, hydrated } = useWorkspaceConfig();
  return useQuery<SlackIdentitiesPayload>({
    queryKey: [KEY, config.demoMode],
    queryFn: async () => {
      if (config.demoMode) return demoSlackIdentities();
      const res = await fetch(withBase("/api/slack/identities"), { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new ApiError(json?.error ?? `Request failed (${res.status})`, res.status);
      return json as SlackIdentitiesPayload;
    },
    enabled: hydrated,
    staleTime: 30_000,
    retry: (n, err) => !(err instanceof ApiError && (err.status === 401 || err.status === 404)) && n < 2,
  });
}

/** Set, change, remove or import. On success and on a 409 the cache holds the server's current map. */
export function useSlackIdentityChange() {
  const { config } = useWorkspaceConfig();
  const qc = useQueryClient();
  return useMutation<SlackIdentitiesPayload | SlackIdentityImportResult, Error, SlackIdentityRequest>({
    mutationFn: async (body) => {
      if (config.demoMode) {
        try {
          return await demoSlackIdentityChange(body);
        } catch (err) {
          if (err instanceof IdentityError) throw new ApiError(err.message, err.status);
          throw err;
        }
      }
      const res = await fetch(withBase("/api/slack/identities"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({}));
      if (res.status === 409 && json?.conflict) throw new IdentityConflictError(json.error, json.conflict as SlackIdentitiesPayload);
      if (!res.ok) throw new ApiError(json?.error ?? `Request failed (${res.status})`, res.status);
      return json as SlackIdentitiesPayload;
    },
    onSuccess: (data) => qc.setQueryData([KEY, config.demoMode], data),
    onError: (err) => {
      if (err instanceof IdentityConflictError) qc.setQueryData([KEY, config.demoMode], err.current);
    },
  });
}

/**
 * Look up a login in a Slack workspace (default: the server bot's): the shared identity
 * first, then this browser's legacy map.
 */
export function useIdentityLookup() {
  const ids = useSlackIdentities();
  const { config } = useWorkspaceConfig();
  return useCallback(
    (login: string, workspaceId?: string): { slackId: string | null; handle: string | null; source: "shared" | "local" | null } => {
      const l = login.toLowerCase();
      const shared = identityFor(ids.data, l, workspaceId);
      if (shared) return { slackId: shared.slackId, handle: shared.handle ?? null, source: "shared" };
      const local = Object.entries(config.slackMembers).find(([k]) => k.toLowerCase() === l)?.[1];
      if (local?.slackId) return { slackId: local.slackId, handle: null, source: "local" };
      return { slackId: null, handle: null, source: null };
    },
    [ids.data, config.slackMembers],
  );
}

/** The Slack directory index: status, and an approver's refresh. Polls while it loads. */
export function useSlackDirectory(teamId?: string | null) {
  const { config, hydrated } = useWorkspaceConfig();
  const qc = useQueryClient();
  const qs = teamId ? `?teamId=${encodeURIComponent(teamId)}` : "";
  const key = ["slack-directory", teamId ?? null];
  const status = useQuery<DirectoryPayload>({
    queryKey: key,
    queryFn: async () => {
      const res = await fetch(withBase(`/api/slack/directory${qs}`), { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new ApiError(json?.error ?? `Request failed (${res.status})`, res.status);
      return json as DirectoryPayload;
    },
    enabled: hydrated && !config.demoMode,
    refetchInterval: (q) => (q.state.data?.state === "loading" ? 3000 : false),
    retry: false,
  });
  const refresh = useMutation({
    mutationFn: async () => {
      const res = await fetch(withBase(`/api/slack/directory${qs}`), { method: "POST" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new ApiError(json?.error ?? `Request failed (${res.status})`, res.status);
      return json as DirectoryPayload;
    },
    onSuccess: (data) => {
      qc.setQueryData(key, { ...data, state: "loading" });
      void qc.invalidateQueries({ queryKey: [KEY] });
    },
  });
  return { status, refresh };
}
