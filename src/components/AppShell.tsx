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
import { CommandPalette } from "./CommandPalette";
import { NudgeCenter } from "./NudgeCenter";
import { GithubIcon, Kbd, Tip } from "./ui/primitives";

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

function Logo() {
  return (
    <Link href="/inbox" className="group flex flex-col items-center gap-1 py-1" aria-label="jetwall home">
      <svg viewBox="0 0 32 32" className="size-8 drop-shadow-[0_0_8px_rgba(0,240,255,0.7)]">
        <path d="M5 26 L5 9 L16 4 L27 9 L27 26" fill="none" stroke="#00F0FF" strokeWidth="2" />
        <path d="M10 26 V14 M16 26 V10 M22 26 V14" stroke="#00F0FF" strokeWidth="2" strokeLinecap="round" />
        <path d="M3 27 H29" stroke="#FF9E00" strokeWidth="2" strokeLinecap="round" />
      </svg>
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
        <nav className="sticky top-0 flex h-screen w-16 shrink-0 flex-col items-center gap-1 border-r border-line bg-canvas/80 py-3 backdrop-blur">
          <Logo />
          <div className="my-2 h-px w-8 bg-line" />
          {NAV.map(({ href, label, icon: Icon, key }) => {
            const active = pathname.startsWith(href);
            return (
              <Tip key={href} side="right" label={<span>{label} <Kbd>{key}</Kbd></span>}>
                <Link
                  href={href}
                  className={cx(
                    "relative flex w-12 flex-col items-center gap-0.5 rounded-md py-2 text-[10px] transition",
                    active ? "bg-wall/10 text-wall" : "text-mute hover:bg-panel hover:text-sub",
                  )}
                >
                  {active && <span className="absolute top-1.5 bottom-1.5 -left-2 w-0.5 rounded bg-wall shadow-[0_0_8px_#00F0FF]" />}
                  <Icon className="size-[18px]" />
                  {label}
                </Link>
              </Tip>
            );
          })}
          <div className="mt-auto flex flex-col items-center gap-2">
            <Tip side="right" label="Command palette (⌘K or /)">
              <button onClick={() => setPalette(true)} className="rounded-md p-2 text-mute hover:bg-panel hover:text-wall" aria-label="Command palette">
                <Search className="size-[18px]" />
              </button>
            </Tip>
            {me.data?.signedIn ? (
              <Tip side="right" label={`Signed in as ${me.data.login ?? "GitHub user"}. Click to sign out`}>
                <button onClick={() => void signOut({ redirectTo: "/signed-out" })} className="rounded-md p-2 text-mute hover:bg-panel hover:text-clu" aria-label="Sign out">
                  <LogOut className="size-[18px]" />
                </button>
              </Tip>
            ) : me.data?.authConfigured ? (
              <Tip side="right" label="Sign in with GitHub">
                <button onClick={() => void signIn("github", { redirectTo: pathname })} className="rounded-md p-2 text-wall hover:bg-wall/10" aria-label="Sign in with GitHub">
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
                <b>Demo Mode</b> · sample data across 3 repos. Actions change local state only; nothing reaches GitHub or Slack.
              </span>
              <button onClick={() => update({ demoMode: false })} className="ml-auto underline-offset-2 hover:underline">
                Connect real repos →
              </button>
            </div>
          )}
          <main className="flex-1 px-5 pt-4 pb-14">{children}</main>
          <footer className="fixed right-0 bottom-0 left-16 z-30 flex h-7 items-center gap-4 border-t border-line bg-canvas/90 px-5 font-mono text-[10.5px] text-mute backdrop-blur">
            <span className="flex items-center gap-1.5">
              <span className={cx("size-1.5 rounded-full", config.demoMode ? "bg-clu" : me.data?.tokenSource ? "bg-iso shadow-[0_0_6px_#10B981]" : "bg-fail")} />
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
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
          <Dialog.Content className="panel fixed top-1/2 left-1/2 z-50 w-[min(420px,92vw)] -translate-x-1/2 -translate-y-1/2 p-4 shadow-glow-wall" aria-describedby={undefined}>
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
