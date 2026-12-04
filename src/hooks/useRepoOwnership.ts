"use client";

import { useCallback, useMemo, useState } from "react";
import { useToast } from "@/components/ui/Toast";
import { withBase } from "@/lib/basePath";
import { assignRepo, ownerIndex, repoKey } from "@/lib/teamRepos";
import { useScopedRepos } from "./useGitHubData";
import { useSlackIdentities } from "./useSlackIdentities";
import { useWorkspaceConfig } from "./useWorkspaceConfig";

/**
 * Which team owns each repo, and changing it. With a shared team store, one request
 * moves the repo (saved for approvers, proposed for everyone else); otherwise the
 * teams in this browser change (in Demo Mode that starts a copy of the demo teams).
 */
export function useRepoOwnership() {
  const { config, teams, update, sharedTeams, registry, refetchRegistry, refetchSharedRepos } = useWorkspaceConfig();
  const repos = useScopedRepos();
  const ids = useSlackIdentities();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const owners = useMemo(() => ownerIndex(teams), [teams]);
  /** Teams a repo can go to: the real ones (the open-source grouping in Demo Mode isn't one). */
  const assignable = useMemo(() => teams.filter((t) => t.id !== "demo-open-source"), [teams]);
  const ownerOfRepo = useCallback((repo: string) => owners.get(repoKey(repo)) ?? null, [owners]);
  /** The signed-in user's primary team: the default for new repos. */
  const myPrimary = ids.data?.login ? ids.data.primaryTeams?.[ids.data.login.toLowerCase()] ?? null : null;
  const canApply = !sharedTeams || !!registry?.canApprove;

  const assign = useCallback(
    async (repo: string, teamId: string | null): Promise<boolean> => {
      const k = repoKey(repo);
      if ((owners.get(k)?.id ?? null) === teamId) return true;
      if (!sharedTeams) {
        update(() => ({ teams: assignRepo(teams, k, teamId).teams }));
        return true;
      }
      setBusy(k);
      try {
        const baseRevs = Object.fromEntries(teams.map((t) => [t.id, t.rev ?? 0]));
        const res = await fetch(withBase("/api/teams/repos"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: k, teamId, baseRevs }),
        });
        const j = await res.json().catch(() => ({}));
        if (res.status === 409) {
          toast({ tone: "warn", title: j.error ?? "A team changed since you loaded it", body: "Reloaded the teams. Try again." });
          refetchRegistry();
          return false;
        }
        if (!res.ok) throw new Error(j.error ?? `Failed (${res.status})`);
        refetchRegistry();
        refetchSharedRepos();
        const name = teamId ? teams.find((t) => t.id === teamId)?.name ?? teamId : "no team";
        toast(j.proposal ? { tone: "ok", title: "Proposal sent", body: `${k} → ${name}. An approver can accept it in Settings → Teams.` } : { tone: "ok", title: teamId ? `${name} owns ${k}` : `${k} belongs to no team` });
        return true;
      } catch (e) {
        toast({ tone: "warn", title: "Couldn't change the repo's team", body: e instanceof Error ? e.message : String(e) });
        return false;
      } finally {
        setBusy(null);
      }
    },
    [owners, sharedTeams, teams, update, toast, refetchRegistry, refetchSharedRepos],
  );

  return { repos, teams: assignable, ownerOfRepo, assign, busy, myPrimary, canApply, demo: config.demoMode };
}
