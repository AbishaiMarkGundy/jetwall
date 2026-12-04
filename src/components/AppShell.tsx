"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { BarChart3, FlaskConical, GitMerge, Inbox, KanbanSquare, LogOut, Search, Settings } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { signIn, signOut } from "next-auth/react";
import { useState, type ReactNode } from "react";
import { useMe } from "@/hooks/useGitHubData";
import { useHotkeys } from "@/hooks/useHotkeys";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { cx } from "@/lib/format";
import { ThemeMenu } from "./ui/ThemePicker";
import { MySlackId } from "./slack/IdentityEditor";
import { CommandPalette } from "./CommandPalette";
import { NudgeCenter } from "./NudgeCenter";
import { RateLimitBanner } from "./RateLimitBanner";
import { GithubIcon, Kbd, Tip } from "./ui/primitives";
import { withBase } from "@/lib/basePath";
import { DEMO_ONLY } from "@/lib/demoOnly";
import { SNAPSHOT_REPOS } from "@/lib/demo";

const NAV = [
  { href: "/inbox", label: "Inbox", icon: Inbox, key: "i" },
  { href: "/board", label: "Board", icon: KanbanSquare, key: "b" },
  { href: "/queue", label: "Queue", icon: GitMerge, key: "q" },
  { href: "/insights", label: "Insights", icon: BarChart3, key: "a" },
  { href: "/settings", label: "Settings", icon: Settings, key: "," },
];

const SHORTCUTS: [string, string][] = [
  ["j / k", "Move selection down / up"],
  ["Enter", "Open PR on GitHub"],
  ["o / Space", "Preview PR in drawer"],
  ["n", "Nudge on Slack"],
  ["e", "Enqueue / merge selected (if ready)"],
  ["x", "Collapse / expand section"],
  ["[", "Toggle inbox section sidebar"],
  ["i · b · q · a · ,", "Inbox · Board · Queue · Insights · Settings"],
  ["/ or ⌘K", "Command palette"],
  ["?", "This help"],
];

/** Identity disc: rim, segmented light track, inner ring and hub. Flat, theme-colored. */
export function DiscLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden>
      <circle cx="16" cy="16" r="14.25" fill="var(--color-panel-2)" stroke="var(--color-wall)" strokeWidth="1.5" />
      {/* segmented light track */}
      <circle cx="16" cy="16" r="11.5" fill="none" stroke="var(--color-wall)" strokeWidth="2.25" strokeDasharray="11.04 3.41" transform="rotate(-80 16 16)" strokeLinecap="butt" />
      <circle cx="16" cy="16" r="8" fill="var(--color-canvas)" stroke="var(--color-wall)" strokeOpacity="0.55" strokeWidth="1" />
      <circle cx="16" cy="16" r="4.25" fill="none" stroke="var(--color-wall)" strokeWidth="1.5" />
      <circle cx="16" cy="16" r="1.75" fill="var(--color-ink)" />
    </svg>
  );
}

function Logo() {
  return (
    <Link href="/inbox" className="group flex flex-col items-center gap-1 py-1" aria-label="jetwall home">
      <DiscLogo className="size-9 transition-transform duration-500 group-hover:rotate-90" />
    </Link>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const { config, update, hydrated } = useWorkspaceConfig();
  const me = useMe();

  useHotkeys({
    "mod+k": () => setPalette((p) => !p),
    "/": () => setPalette(true),
    "?": () => setHelp((h) => !h),
    i: () => router.push("/inbox"),
    b: () => router.push("/board"),
    q: () => router.push("/queue"),
    a: () => router.push("/insights"),
    ",": () => router.push("/settings"),
  }, !palette);

  return (
    <NudgeCenter>
      <div className="flex min-h-screen">
        {/* Nav rail */}
        <nav className="sticky top-0 flex h-screen w-16 shrink-0 flex-col items-center gap-1 border-r border-line bg-canvas py-3">
          <Logo />
          <div className="my-2 h-px w-8 bg-line" />
          {NAV.map(({ href, label, icon: Icon, key }) => {
            const active = pathname.startsWith(href);
            return (
              <Tip key={href} side="right" label={<span>{label} <Kbd>{key}</Kbd></span>}>
                <Link
                  href={href}
                  className={cx(
                    "relative flex w-14 flex-col items-center gap-1 rounded-md py-1.5 text-[11px] transition",
                    active ? "font-semibold text-ink [[data-theme=grid]_&]:bg-wall/10 [[data-theme=grid]_&]:text-wall" : "text-mute hover:text-ink",
                  )}
                >
                  <span className={cx("flex h-7 w-12 items-center justify-center rounded-full transition", active && "bg-wall/20 [[data-theme=grid]_&]:bg-transparent")}>
                    <Icon className="size-[18px]" />
                  </span>
                  {label}
                </Link>
              </Tip>
            );
          })}
          <div className="mt-auto flex flex-col items-center gap-2">
            <ThemeMenu />
            <Tip side="right" label="Command palette (⌘K or /)">
              <button onClick={() => setPalette(true)} className="rounded-md p-2 text-mute hover:bg-panel hover:text-wall" aria-label="Command palette">
                <Search className="size-[18px]" />
              </button>
            </Tip>
            {(me.data?.signedIn || config.demoMode || (me.data && !me.data.authConfigured)) && <MySlackId />}
            {me.data?.signedIn ? (
              <Tip side="right" label={`Signed in as ${me.data.login ?? "GitHub user"}. Click to sign out`}>
                <button onClick={() => void signOut({ redirectTo: withBase("/signed-out") })} className="rounded-md p-2 text-mute hover:bg-panel hover:text-clu" aria-label="Sign out">
                  <LogOut className="size-[18px]" />
                </button>
              </Tip>
            ) : me.data?.oauthConfigured ? (
              <Tip side="right" label="Sign in with GitHub">
                <button onClick={() => void signIn("github", { redirectTo: withBase(pathname) })} className="rounded-md p-2 text-wall hover:bg-wall/10" aria-label="Sign in with GitHub">
                  <GithubIcon className="size-[18px]" />
                </button>
              </Tip>
            ) : me.data?.authConfigured ? (
              <Tip side="right" label="Connect with gh">
                <button onClick={() => router.push(`/connect?callbackUrl=${encodeURIComponent(pathname)}`)} className="rounded-md p-2 text-wall hover:bg-wall/10" aria-label="Connect with gh">
                  <GithubIcon className="size-[18px]" />
                </button>
              </Tip>
            ) : null}
          </div>
        </nav>

        <div className="flex min-w-0 flex-1 flex-col">
          {hydrated && config.demoMode && (
            <div className="flex items-center gap-2 border-b border-clu/30 bg-clu/[0.06] px-5 py-1.5 text-xs text-clu">
              <FlaskConical className="size-3.5" />
              <span>
                <b>Demo Mode</b> · 3 sample repos plus a read-only snapshot of real PRs from {SNAPSHOT_REPOS.length} open-source repos. Actions change local state only; nothing reaches GitHub or Slack.
              </span>
              {DEMO_ONLY ? (
                <a href="https://github.com/AbishaiMarkGundy/jetwall" className="ml-auto underline-offset-2 hover:underline">
                  Get jetwall on GitHub →
                </a>
              ) : (
                <button onClick={() => update({ demoMode: false })} className="ml-auto underline-offset-2 hover:underline">
                  Connect real repos →
                </button>
              )}
            </div>
          )}
          {hydrated && !config.demoMode && <RateLimitBanner />}
          <main className="min-w-0 flex-1 px-3 pt-4 pb-14 sm:px-5">{children}</main>
          <footer className="fixed right-0 bottom-0 left-16 z-30 flex h-7 items-center gap-4 border-t border-line bg-canvas/90 px-5 font-mono text-[10.5px] text-mute backdrop-blur">
            <span className="flex items-center gap-1.5">
              <span className={cx("size-1.5 rounded-full", config.demoMode ? "bg-clu" : me.data?.tokenSource ? "bg-iso" : "bg-fail")} />
              {config.demoMode ? "demo grid" : me.data?.tokenSource === "session" ? `github:${me.data.login ?? "oauth"}` : me.data?.tokenSource === "env" ? "github:GITHUB_TOKEN" : "github:disconnected"}
            </span>
            <span className="hidden gap-3 md:flex">
              <span><Kbd>j</Kbd>/<Kbd>k</Kbd> move</span>
              <span><Kbd>↵</Kbd> open</span>
              <span><Kbd>n</Kbd> nudge</span>
              <span><Kbd>q</Kbd> queue</span>
              <span><Kbd>/</Kbd> commands</span>
            </span>
            <button onClick={() => setHelp(true)} className="ml-auto hover:text-sub">
              <Kbd>?</Kbd> shortcuts
            </button>
          </footer>
        </div>
      </div>

      <CommandPalette open={palette} onOpenChange={setPalette} />

      <Dialog.Root open={help} onOpenChange={setHelp}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-scrim" />
          <Dialog.Content className="panel fixed top-1/2 left-1/2 z-50 w-[min(420px,92vw)] -translate-x-1/2 -translate-y-1/2 p-4 elev-1" aria-describedby={undefined}>
            <Dialog.Title className="mb-3 text-sm font-semibold text-wall">Keyboard shortcuts</Dialog.Title>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
              {SHORTCUTS.map(([k, d]) => (
                <div key={k} className="contents">
                  <dt className="font-mono text-sub">{k}</dt>
                  <dd className="text-sub/70">{d}</dd>
                </div>
              ))}
            </dl>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </NudgeCenter>
  );
}
