"use client";

import { FlaskConical, Plug, Settings } from "lucide-react";
import Link from "next/link";
import { signIn } from "next-auth/react";
import { ApiError, useMe } from "@/hooks/useGitHubData";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { Button, EmptyState, GithubIcon } from "./ui/primitives";

/** Renders the right call-to-action when there's nothing to show yet. Returns null when all good. */
export function ConnectGate({ error, needsRepos = true }: { error?: unknown; needsRepos?: boolean }) {
  const { config, update, hydrated, repos, reposReady, sharedRepos } = useWorkspaceConfig();
  const me = useMe();
  if (!hydrated || config.demoMode) return null;

  const unauthorized = error instanceof ApiError && error.status === 401;
  if (unauthorized || (me.data && !me.data.tokenSource)) {
    return (
      <EmptyState icon={<Plug className="size-6" />} title="Connect to GitHub to enter the Grid">
        <p>jetwall reads PRs and merge queues live from GitHub GraphQL. No database is involved.</p>
        <div className="mt-4 flex justify-center gap-2">
          {me.data?.oauthConfigured ? (
            <Button tone="cyan" onClick={() => void signIn("github")}><GithubIcon className="size-3.5" /> Sign in with GitHub</Button>
          ) : me.data?.authConfigured ? (
            <Link href="/connect"><Button tone="cyan"><GithubIcon className="size-3.5" /> Connect with gh</Button></Link>
          ) : (
            <span className="block max-w-sm text-left text-[11px] text-sub/60">
              Set <code className="text-wall">JETWALL_AUTH_SECRET</code>, <code className="text-wall">AUTH_GITHUB_ID</code> and{" "}
              <code className="text-wall">AUTH_GITHUB_SECRET</code> for OAuth, or a <code className="text-wall">GITHUB_TOKEN</code>, in{" "}
              <code>.env.local</code>, then restart the dev server.
            </span>
          )}
          <Button tone="amber" onClick={() => update({ demoMode: true })}><FlaskConical className="size-3.5" /> Try Demo Mode</Button>
        </div>
      </EmptyState>
    );
  }
  if (needsRepos && reposReady && repos.length === 0) {
    return (
      <EmptyState icon={<Settings className="size-6" />} title="Add repositories to your scope">
        <p>
          Pick the <code>owner/repo</code>s jetwall should watch.{" "}
          {sharedRepos && sharedRepos.backend !== "none" ? "Repos you add are shared with everyone on this jetwall who can see them." : "They're stored in this browser only."}
        </p>
        <div className="mt-4 flex justify-center gap-2">
          <Link href="/settings"><Button tone="cyan">Open Settings</Button></Link>
          <Button tone="amber" onClick={() => update({ demoMode: true })}><FlaskConical className="size-3.5" /> Demo Mode</Button>
        </div>
      </EmptyState>
    );
  }
  if (error) {
    return (
      <EmptyState title="GitHub request failed">
        {error instanceof Error ? error.message : String(error)}
      </EmptyState>
    );
  }
  return null;
}

export function GitHubErrors({ errors }: { errors?: string[] }) {
  if (!errors?.length) return null;
  return (
    <div className="mb-3 rounded border border-clu/40 bg-clu/5 px-3 py-2 text-xs text-clu">
      <b>Partial results.</b> GitHub reported: {errors.slice(0, 3).join(" · ")}
      {errors.length > 3 && ` (+${errors.length - 3} more)`}
    </div>
  );
}
