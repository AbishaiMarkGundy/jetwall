"use client";

import { X } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useMe } from "@/hooks/useGitHubData";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { Button } from "../ui/primitives";

const DISMISS_KEY = "jetwall:setup-dismissed";

interface Step {
  id: string;
  title: string;
  body: string;
  time: string;
  cta: string;
  href: string;
  done: boolean;
  /** Not needed to finish setup (Slack is optional): never shown as the next step. */
  optional?: boolean;
}

/** Graphite-style "Next step" onboarding banner, tuned for getting a team set up. */
export function SetupBanner() {
  const { config, hydrated, repos } = useWorkspaceConfig();
  const me = useMe();
  const [dismissed, setDismissed] = useState(true);
  useEffect(() => setDismissed(localStorage.getItem(DISMISS_KEY) === "1"), []); // eslint-disable-line react-hooks/set-state-in-effect

  if (!hydrated || dismissed || config.demoMode || !me.data) return null;
  const m = me.data;
  const steps: Step[] = [
    {
      id: "github", title: "Connect GitHub", time: "2 minutes", cta: m.oauthConfigured ? "Sign in with GitHub" : m.authConfigured ? "Connect with gh" : "Add a token",
      body: m.authConfigured ? "Sign in so jetwall can read your pull requests." : "Set GITHUB_TOKEN or configure GitHub OAuth in .env.local.",
      href: m.authConfigured ? "/signin" : "/settings", done: m.signedIn || m.tokenSource !== null,
    },
    {
      id: "repos", title: "Pick your repositories", time: "1 minute", cta: "Add repos",
      body: "Choose the repos your team ships from. Anyone on this jetwall sees repos once they're added.", href: "/settings#repos", done: repos.length > 0,
    },
    {
      id: "team", title: "Create your team", time: "3 minutes", cta: "Create a team",
      body: "Teams get their own inbox, sprint board and WIP limits (Slack is optional). Import members from a GitHub team.",
      href: "/settings#teams", done: config.teams.length > 0,
    },
    {
      id: "slack-map", title: "Map teammates to Slack", time: "3 minutes", cta: "Map people",
      body: "Link GitHub logins to Slack users so nudges reach the right person.",
      href: "/settings#slack-map", done: Object.keys(config.slackMembers).length > 0, optional: true,
    },
    {
      id: "slack", title: "Turn on Slack notifications", time: "5 minutes", cta: "Connect Slack",
      body: "Optional: connect your team's own Slack app, a bot token or a webhook for nudges and the daily team digest.", href: "/settings#slack",
      done: m.slackServer.bot || m.slackServer.webhook || !!config.slack.botToken || !!config.slack.webhookUrl || config.teams.some((t) => !!t.slackWebhookUrl || !!t.slackBotToken),
      optional: true,
    },
  ].filter((s) => !s.optional);
  // Setup is done once GitHub, repos and a team are: Slack is optional.
  const next = steps.find((s) => !s.done);
  if (!next) return null;
  const doneCount = steps.filter((s) => s.done).length;
  const C = 94.2;

  return (
    <div className="panel flex flex-wrap items-center gap-4 border-wall/30 bg-wall/[0.05] px-4 py-3">
      <div className="relative size-10 shrink-0" title={`${doneCount} of ${steps.length} steps done`}>
        <svg viewBox="0 0 36 36" className="size-10 -rotate-90" aria-hidden>
          <circle cx="18" cy="18" r="15" fill="none" stroke="var(--color-line)" strokeWidth="3" />
          <circle cx="18" cy="18" r="15" fill="none" stroke="var(--color-wall)" strokeWidth="3" strokeLinecap="round"
            strokeDasharray={`${Math.max(doneCount / steps.length, 0.04) * C} ${C}`} />
        </svg>
        <span className="absolute inset-0 flex items-center justify-center font-mono text-[10px] text-sub">{doneCount}/{steps.length}</span>
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          Next step: {next.title}
          <span className="rounded border border-line px-1.5 font-mono text-[11px] font-normal text-sub/80">{next.time}</span>
        </div>
        <div className="text-xs text-sub/70">{next.body}</div>
      </div>
      <Link href={next.href}>
        <Button tone="cyan" className="h-8">{next.cta}</Button>
      </Link>
      <button
        onClick={() => {
          localStorage.setItem(DISMISS_KEY, "1");
          setDismissed(true);
        }}
        className="rounded p-1 text-mute hover:text-ink"
        aria-label="Dismiss setup steps"
        title="Dismiss"
      >
        <X className="size-4" />
      </button>
    </div>
  );
}
