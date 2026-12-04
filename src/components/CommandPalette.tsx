"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { BarChart3, BellRing, CornerDownLeft, FlaskConical, GitMerge, Inbox, KanbanSquare, Monitor, Palette, Rocket, Search, Settings, Users } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueueAction, usePulls, useQueues } from "@/hooks/useGitHubData";
import { useTheme } from "@/hooks/useTheme";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { THEMES } from "@/lib/theme";
import { cx } from "@/lib/format";
import { NUDGE_LABEL, suggestNudge } from "@/lib/nudges";
import { isReadyToLand } from "@/lib/triage";
import { useOpenNudge } from "./NudgeCenter";
import { Kbd } from "./ui/primitives";
import { useToast } from "./ui/Toast";
import { DEMO_ONLY } from "@/lib/demoOnly";

interface Command {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: ReactNode;
  keywords?: string;
  run: () => void;
}

function score(cmd: Command, q: string): number {
  if (!q) return 1;
  const hay = `${cmd.label} ${cmd.hint ?? ""} ${cmd.keywords ?? ""} ${cmd.group}`.toLowerCase();
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  let s = 0;
  for (const t of terms) {
    const i = hay.indexOf(t);
    if (i < 0) return 0;
    s += i === 0 ? 3 : hay[i - 1] === " " ? 2 : 1;
  }
  return s;
}

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const { config, update, teams } = useWorkspaceConfig();
  const pulls = usePulls();
  const queues = useQueues();
  const action = useQueueAction();
  const openNudge = useOpenNudge();
  const toast = useToast();
  const { theme, setTheme } = useTheme();

  const commands = useMemo<Command[]>(() => {
    const go = (href: string) => () => router.push(href);
    const cmds: Command[] = [
      { id: "nav-inbox", group: "Navigate", label: "Go to PR Inbox", icon: <Inbox className="size-4" />, hint: "i", run: go("/inbox") },
      { id: "nav-board", group: "Navigate", label: "Go to Sprint Board", icon: <KanbanSquare className="size-4" />, hint: "b", run: go("/board") },
      { id: "nav-queue", group: "Navigate", label: "Go to Merge Queue", icon: <GitMerge className="size-4" />, hint: "q", run: go("/queue") },
      { id: "nav-insights", group: "Navigate", label: "Go to Team Insights", icon: <BarChart3 className="size-4" />, hint: "a", run: go("/insights") },
      { id: "nav-settings", group: "Navigate", label: "Open Settings", icon: <Settings className="size-4" />, hint: ",", run: go("/settings") },
      { id: "view-me", group: "Views", label: "My inbox", icon: <Inbox className="size-4" />, run: go("/inbox?view=me") },
      ...teams.flatMap((t) => [
        { id: `view-${t.id}`, group: "Views", label: `${t.name} team inbox`, hint: `${t.members.length} members`, icon: <Users className="size-4" />, run: go(`/inbox?view=team:${encodeURIComponent(t.id)}`) },
        { id: `board-${t.id}`, group: "Views", label: `${t.name} sprint board`, icon: <KanbanSquare className="size-4" />, run: go(`/board?team=${encodeURIComponent(t.id)}`) },
      ]),
      ...THEMES.map((t) => ({
        id: `theme-${t.id}`, group: "Theme", label: `Theme: ${t.label}`, hint: theme === t.id ? "current" : undefined,
        keywords: "appearance color dark light colorblind protanopia deuteranopia material", icon: <Palette className="size-4" />, run: () => setTheme(t.id),
      })),
      { id: "theme-system", group: "Theme", label: "Theme: Match system", hint: theme === "system" ? "current" : undefined, keywords: "appearance os auto", icon: <Monitor className="size-4" />, run: () => setTheme("system") },
      ...(DEMO_ONLY ? [] : [{
        id: "demo",
        group: "Workspace",
        label: config.demoMode ? "Turn off Demo Mode" : "Turn on Demo Mode",
        icon: <FlaskConical className="size-4" />,
        run: () => update({ demoMode: !config.demoMode }),
      }]),
    ];

    const data = pulls.data;
    if (data) {
      const enabledRepos = new Set((queues.data?.queues ?? []).filter((x) => x.enabled).map((x) => x.repo));
      for (const pr of data.pulls.filter(isReadyToLand)) {
        const native = enabledRepos.has(pr.repo);
        cmds.push({
          id: `land-${pr.id}`,
          group: "Ready to land",
          label: `${native ? "Enqueue" : "Merge"} #${pr.number} ${pr.title}`,
          hint: pr.repo,
          keywords: `${pr.author.login} ${pr.headRefName} enqueue merge`,
          icon: <Rocket className="size-4 text-iso" />,
          run: () =>
            action.mutate(
              { action: native ? "enqueue" : "merge", pullRequestId: pr.id },
              {
                onSuccess: () => toast({ tone: "ok", title: `${native ? "Enqueued" : "Merged"} #${pr.number}` }),
                onError: (e) => toast({ tone: "warn", title: "Action failed", body: e.message }),
              },
            ),
        });
      }
      for (const pr of data.viewer ? data.pulls : []) {
        const n = suggestNudge(pr, data.viewer!);
        if (!n) continue;
        cmds.push({
          id: `nudge-${pr.id}`,
          group: "Nudge a teammate",
          label: `Nudge ${[...n.recipients, ...n.teams].join(", ")} · #${pr.number}`,
          hint: NUDGE_LABEL[n.kind],
          keywords: `${pr.title} ${pr.repo} nudge slack`,
          icon: <BellRing className="size-4 text-clu" />,
          run: () => openNudge(n),
        });
      }
    }
    return cmds;
  }, [router, teams, theme, setTheme, config.demoMode, update, pulls.data, queues.data, action, toast, openNudge]);

  const results = useMemo(
    () =>
      commands
        .map((c) => ({ c, s: score(c, q) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => (q ? b.s - a.s : 0))
        .map((x) => x.c)
        .slice(0, 40),
    [commands, q],
  );

  useEffect(() => {
    if (!open) return;
    // Fresh palette on every open.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setQ("");
    setSel(0);
  }, [open]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const run = (c?: Command) => {
    if (!c) return;
    onOpenChange(false);
    // Let the dialog close before running (e.g. opening the nudge dialog).
    setTimeout(c.run, 0);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-scrim" />
        <Dialog.Content
          className="panel fixed top-[14vh] left-1/2 z-50 w-[min(640px,94vw)] -translate-x-1/2 overflow-hidden p-0 elev-1 focus:outline-none"
          aria-describedby={undefined}
        >
          <Dialog.Title className="sr-only">Command palette</Dialog.Title>
          <div className="flex items-center gap-2 border-b border-line px-3">
            <Search className="size-4 text-wall" />
            <input
              autoFocus
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setSel(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
                  e.preventDefault();
                  setSel((s) => Math.min(s + 1, results.length - 1));
                } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
                  e.preventDefault();
                  setSel((s) => Math.max(s - 1, 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  run(results[sel]);
                }
              }}
              placeholder="Jump to, switch scope, enqueue a PR, nudge a teammate…"
              className="h-11 flex-1 bg-transparent text-sm text-ink placeholder:text-mute focus:outline-none"
            />
            <Kbd>esc</Kbd>
          </div>
          <div ref={listRef} className="max-h-[52vh] overflow-y-auto p-1.5">
            {results.length === 0 && <div className="px-3 py-6 text-center text-xs text-mute">No matching commands</div>}
            {results.map((c, i) => {
              const header = i === 0 || results[i - 1].group !== c.group ? c.group : null;
              return (
                <div key={c.id}>
                  {header && <div className="px-2.5 pt-2 pb-1 text-[10px] font-semibold tracking-widest text-mute uppercase">{header}</div>}
                  <button
                    data-idx={i}
                    onMouseMove={() => setSel(i)}
                    onClick={() => run(c)}
                    className={cx(
                      "flex w-full items-center gap-2.5 rounded px-2.5 py-1.5 text-left text-[13px]",
                      i === sel ? "bg-wall/10 text-ink shadow-[inset_2px_0_0_var(--color-wall)]" : "text-sub/90",
                    )}
                  >
                    <span className={i === sel ? "text-wall" : "text-mute"}>{c.icon}</span>
                    <span className="min-w-0 flex-1 truncate">{c.label}</span>
                    {c.hint && <span className="shrink-0 font-mono text-[11px] text-mute">{c.hint}</span>}
                    {i === sel && <CornerDownLeft className="size-3.5 text-wall" />}
                  </button>
                </div>
              );
            })}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
