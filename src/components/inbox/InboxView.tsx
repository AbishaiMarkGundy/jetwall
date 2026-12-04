"use client";

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ArrowDownWideNarrow, CalendarRange, ChevronDown, ChevronRight, KanbanSquare, PanelLeft, Plus, RefreshCw, RotateCcw, Search, Settings2, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHotkeys } from "@/hooks/useHotkeys";
import { usePulls, useQueueAction, useQueues, useScopedRepos } from "@/hooks/useGitHubData";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { DEFAULT_SECTIONS, type InboxSection } from "@/lib/config";
import { cx } from "@/lib/format";
import { suggestNudge } from "@/lib/nudges";
import { evaluateSections, sectionLabel, teamPerspective, viewerPerspective, type Perspective } from "@/lib/sections";
import { fmtSprintRange, sprintAt, sprintProgress } from "@/lib/sprint";
import { classifyPR, isReadyToLand } from "@/lib/triage";
import type { PullRequest } from "@/lib/types";
import { ConnectGate, GitHubErrors } from "../ConnectGate";
import { useOpenNudge } from "../NudgeCenter";
import { PerspectivePicker, RepoPicker } from "../ui/Pickers";
import { Button, EmptyState, Kbd } from "../ui/primitives";
import { SetupBanner } from "./SetupBanner";
import { detectStacks } from "@/lib/stacks";
import { useToast } from "../ui/Toast";
import { PRDrawer } from "./PRDrawer";
import { PRRow } from "./PRRow";
import { SectionEditor, SORT_LABEL } from "./SectionEditor";

function matchesSearch(pr: PullRequest, q: string): boolean {
  if (!q) return true;
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => {
      const [k, v] = term.includes(":") ? term.split(":", 2) : [null, term];
      if (k === "author") return pr.author.login.toLowerCase().includes(v);
      if (k === "repo") return pr.repo.toLowerCase().includes(v);
      if (k === "is") {
        if (v === "draft") return pr.isDraft;
        if (v === "failing") return pr.ciState === "FAILURE" || pr.ciState === "ERROR";
        if (v === "queued") return !!pr.mergeQueueEntry;
        if (v === "ready") return isReadyToLand(pr);
        if (v === "merged") return !!pr.mergedAt;
      }
      if (term.startsWith("@")) return pr.author.login.toLowerCase().includes(term.slice(1));
      if (term.startsWith("#")) return String(pr.number).startsWith(term.slice(1));
      return `${pr.title} ${pr.repo} ${pr.headRefName} ${pr.author.login} ${pr.number}`.toLowerCase().includes(term);
    });
}

const rowKey = (sectionId: string, prId: string) => `${sectionId}::${prId}`;

export function InboxView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { config, update, teams, hydrated, prefs, setPref, reposReady } = useWorkspaceConfig();
  // URL wins (shareable links); otherwise the user's last choice, remembered per GitHub login.
  const wanted = params.get("view") ?? prefs.inboxView ?? "me";
  const view = wanted === "me" || teams.some((t) => `team:${t.id}` === wanted) ? wanted : "me";
  const repos = useScopedRepos();
  const pulls = usePulls();
  const queues = useQueues();
  const action = useQueueAction();
  const openNudge = useOpenNudge();
  const toast = useToast();

  const [search, setSearch] = useState("");
  const [sidebar, setSidebar] = useState(true);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ section: InboxSection; isNew: boolean } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [now, setNow] = useState(0);
  useEffect(() => {
    setNow(Date.now()); // eslint-disable-line react-hooks/set-state-in-effect
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const viewer = pulls.data?.viewer;
  const team = view.startsWith("team:") ? teams.find((t) => `team:${t.id}` === view) ?? null : null;
  const perspective: Perspective | null = useMemo(
    () => (team ? teamPerspective(team) : viewer ? viewerPerspective(viewer) : null),
    [team, viewer],
  );

  const nativeQueueRepos = useMemo(
    () => new Set((queues.data?.queues ?? []).filter((q) => q.enabled).map((q) => q.repo)),
    [queues.data],
  );

  const results = useMemo(() => {
    if (!pulls.data || !perspective || !now) return null;
    const hidden = new Set(config.hiddenRepos);
    const keep = (p: PullRequest) => !hidden.has(p.repo) && matchesSearch(p, search);
    return evaluateSections(config.sections, pulls.data.pulls.filter(keep), pulls.data.recentlyMerged.filter(keep), {
      perspective,
      staleAfterHours: config.sla.staleAfterHours,
      now,
    });
  }, [pulls.data, perspective, config.sections, config.hiddenRepos, config.sla.staleAfterHours, search, now]);

  const stacks = useMemo(() => detectStacks(pulls.data?.pulls ?? []), [pulls.data]);

  // Flat, ordered list of visible rows for j/k (a PR may appear in several sections).
  const flat = useMemo(
    () => (results ?? []).flatMap(({ section, prs }) => (section.collapsed ? [] : prs.map((pr) => ({ key: rowKey(section.id, pr.id), pr, section })))),
    [results],
  );
  const selIndex = flat.findIndex((r) => r.key === selectedKey);
  const selected = selIndex >= 0 ? flat[selIndex] : null;

  useEffect(() => {
    if (!selectedKey && flat.length) setSelectedKey(flat[0].key); // eslint-disable-line react-hooks/set-state-in-effect
  }, [flat, selectedKey]);
  useEffect(() => {
    if (selectedKey) document.querySelector(`[data-row="${CSS.escape(selectedKey)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selectedKey]);

  const setSections = (fn: (s: InboxSection[]) => InboxSection[]) => update((c) => ({ sections: fn(c.sections) }));
  const toggleSection = (id: string, collapsed?: boolean) =>
    setSections((ss) => ss.map((s) => (s.id === id ? { ...s, collapsed: collapsed ?? !s.collapsed } : s)));

  const landActionFor = useCallback(
    (pr: PullRequest): "enqueue" | "merge" | null => (isReadyToLand(pr) ? (nativeQueueRepos.has(pr.repo) ? "enqueue" : "merge") : null),
    [nativeQueueRepos],
  );
  const land = useCallback(
    (pr: PullRequest) => {
      const a = landActionFor(pr);
      if (!a) return;
      action.mutate(
        { action: a, pullRequestId: pr.id },
        {
          onSuccess: () => toast({ tone: "ok", title: `${a === "enqueue" ? "Enqueued" : "Merged"} #${pr.number}`, body: pr.title }),
          onError: (e) => toast({ tone: "warn", title: `Couldn't ${a} #${pr.number}`, body: e.message }),
        },
      );
    },
    [action, landActionFor, toast],
  );
  const nudge = useCallback(
    (pr: PullRequest) => {
      if (!viewer || pr.mergedAt) return;
      const n = suggestNudge(pr, viewer);
      if (n) openNudge(n);
      else toast({ tone: "info", title: "Nobody to nudge", body: "No pending reviewers or unresolved threads on this PR." });
    },
    [viewer, openNudge, toast],
  );

  const move = (d: number) => {
    if (!flat.length) return;
    const next = Math.min(Math.max((selIndex < 0 ? -1 : selIndex) + d, 0), flat.length - 1);
    setSelectedKey(flat[next].key);
  };

  useHotkeys(
    {
      j: () => move(1),
      k: () => move(-1),
      ArrowDown: () => move(1),
      ArrowUp: () => move(-1),
      Enter: () => selected && window.open(selected.pr.url, "_blank", "noopener"),
      o: () => selected && setDrawerId(selected.pr.id),
      " ": () => selected && setDrawerId(selected.pr.id),
      n: () => selected && nudge(selected.pr),
      e: () => selected && land(selected.pr),
      x: () => selected && toggleSection(selected.section.id, true),
      f: () => searchRef.current?.focus(),
      r: () => void pulls.refresh(),
      "[": () => setSidebar((s) => !s),
    },
    !drawerId && !editing,
  );

  const setView = (v: string) => {
    const p = new URLSearchParams(params);
    p.set("view", v);
    router.replace(`${pathname}?${p}`);
    setPref("inboxView", v);
    setSelectedKey(null);
  };

  const scrollTo = (id: string) => {
    toggleSection(id, false);
    setTimeout(() => document.getElementById(`section-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 30);
  };

  const allPulls = useMemo(() => [...(pulls.data?.pulls ?? []), ...(pulls.data?.recentlyMerged ?? [])], [pulls.data]);
  const drawerPr = drawerId ? (allPulls.find((p) => p.id === drawerId) ?? null) : null;
  const ready = hydrated && reposReady && (config.demoMode || repos.length > 0);
  const sprint = team && now ? sprintAt(team.sprint, now) : null;

  return (
    <div className="mx-auto max-w-[1440px]">
      {/* Header */}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <button onClick={() => setSidebar((s) => !s)} className="flex size-8 items-center justify-center rounded-md border border-line text-sub hover:border-wall/50 hover:text-wall" aria-label="Toggle section sidebar" title="Toggle sidebar ([)">
          <PanelLeft className="size-4" />
        </button>
        <h1 className="text-lg font-semibold tracking-tight">
          <span className="text-wall">{team ? team.name : "Inbox"}</span>
          {team && <span className="text-sub/70"> · team inbox</span>}
        </h1>
        <PerspectivePicker value={view} onChange={setView} />
        <div className="relative flex min-w-56 flex-1 items-center">
          <Search className="pointer-events-none absolute left-2.5 size-3.5 text-mute" />
          <input
            ref={searchRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setSearch("");
                e.currentTarget.blur();
              }
            }}
            placeholder="Filter… title, @author, repo:api, is:failing"
            className="h-8 w-full rounded-md border border-line bg-panel/70 pr-10 pl-8 text-xs text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none"
          />
          {search ? (
            <button onClick={() => setSearch("")} className="absolute right-2 text-mute hover:text-ink" aria-label="Clear filter"><X className="size-3.5" /></button>
          ) : (
            <span className="pointer-events-none absolute right-2"><Kbd>f</Kbd></span>
          )}
        </div>
        <RepoPicker />
        <Button onClick={() => void pulls.refresh()} disabled={pulls.isFetching} title="Refresh (r)" className="h-8">
          <RefreshCw className={cx("size-3.5", pulls.isFetching && "animate-spin")} />
        </Button>
      </div>

      <div className="mb-4 empty:hidden">
        <ConnectGate error={pulls.error} />
      </div>
      <GitHubErrors errors={pulls.data?.errors} />

      <div className={cx("grid gap-5", sidebar && "lg:grid-cols-[260px_minmax(0,1fr)]")}>
        {/* Section sidebar */}
        {sidebar && (
          <aside className="hidden h-fit lg:sticky lg:top-4 lg:block">
            <nav className="space-y-0.5" aria-label="Inbox sections">
              {(results ?? config.sections.map((section) => ({ section, prs: [] }))).map(({ section, prs }) => (
                <button
                  key={section.id}
                  onClick={() => scrollTo(section.id)}
                  className={cx(
                    "flex w-full items-center justify-between rounded-md px-3 py-2 text-left text-[13px] transition",
                    selected?.section.id === section.id ? "bg-wall/10 text-ink shadow-[inset_2px_0_0_var(--color-wall)]" : "text-sub/80 hover:bg-panel hover:text-ink",
                  )}
                >
                  <span className="truncate">{perspective ? sectionLabel(section.name, perspective) : section.name}</span>
                  <span className={cx("font-mono text-xs tabular-nums", prs.length ? "text-wall" : "text-mute")}>{results ? prs.length : "·"}</span>
                </button>
              ))}
            </nav>
            <div className="my-3 h-px bg-line" />
            <button
              onClick={() => setEditing({ section: { id: `s-${Date.now().toString(36)}`, name: "", role: "involved", include: [], exclude: [], repos: [], sort: "updated", collapsed: false }, isNew: true })}
              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-[13px] text-sub/80 hover:bg-panel hover:text-wall"
            >
              <Plus className="size-4" /> Add section
            </button>
            <button
              onClick={() => {
                if (window.confirm("Reset inbox sections to the defaults?")) update({ sections: DEFAULT_SECTIONS });
              }}
              className="flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-[11px] text-mute hover:text-sub"
            >
              <RotateCcw className="size-3" /> Reset to defaults
            </button>
          </aside>
        )}

        <div className="min-w-0 space-y-3">
          {/* Team sprint strip (the "next step" banner slot) */}
          {team && sprint && (
            <div className="panel flex flex-wrap items-center gap-4 border-wall/30 bg-wall/[0.04] px-4 py-3">
              <div className="relative size-10">
                <svg viewBox="0 0 36 36" className="size-10 -rotate-90">
                  <circle cx="18" cy="18" r="15" fill="none" stroke="var(--color-line)" strokeWidth="3" />
                  <circle cx="18" cy="18" r="15" fill="none" stroke="var(--color-wall)" strokeWidth="3" strokeLinecap="round"
                    strokeDasharray={`${sprintProgress(sprint, now).fraction * 94.2} 94.2`} />
                </svg>
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <CalendarRange className="size-4 text-wall" /> {sprint.name}
                  <span className="rounded border border-line px-1.5 font-mono text-[11px] font-normal text-sub/80">{fmtSprintRange(sprint)}</span>
                </div>
                <div className="text-xs text-sub/70">
                  Day {sprintProgress(sprint, now).day} of {sprint.totalDays} · {sprintProgress(sprint, now).daysLeft} day(s) left · {team.members.length} members
                </div>
              </div>
              <Link href={`/board?team=${encodeURIComponent(team.id)}`}>
                <Button tone="cyan" className="h-8"><KanbanSquare className="size-3.5" /> Open sprint board</Button>
              </Link>
            </div>
          )}

          {!team && <SetupBanner />}

          {pulls.isLoading && ready && <div className="panel h-40 animate-pulse" />}

          {ready && results && perspective &&
            results.map(({ section, prs }) => (
              <section key={section.id} id={`section-${section.id}`} className="panel scroll-mt-4 overflow-hidden">
                <div className="flex items-center gap-2 px-3 py-2.5">
                  <button onClick={() => toggleSection(section.id)} className="flex min-w-0 flex-1 items-center gap-2 text-left" aria-expanded={!section.collapsed && prs.length > 0}>
                    {section.collapsed || !prs.length ? <ChevronRight className="size-4 text-mute" /> : <ChevronDown className="size-4 text-mute" />}
                    <span className="truncate text-[14px] font-medium">{sectionLabel(section.name, perspective)}</span>
                    <span className={cx("font-mono text-[13px] tabular-nums", prs.length ? "text-wall" : "text-mute")}>{prs.length}</span>
                  </button>
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                      <button className="rounded p-1.5 text-mute hover:bg-panel-2 hover:text-wall" aria-label={`Sort ${section.name}`} title={`Sort: ${SORT_LABEL[section.sort]}`}>
                        <ArrowDownWideNarrow className="size-4" />
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content align="end" sideOffset={4} className="panel z-50 min-w-48 p-1 text-xs elev-1">
                        <DropdownMenu.RadioGroup
                          value={section.sort}
                          onValueChange={(v) => setSections((ss) => ss.map((s) => (s.id === section.id ? { ...s, sort: v as InboxSection["sort"] } : s)))}
                        >
                          {Object.entries(SORT_LABEL).map(([k, v]) => (
                            <DropdownMenu.RadioItem key={k} value={k} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 outline-none data-[highlighted]:bg-wall/10 data-[state=checked]:text-wall">
                              <span className="w-3"><DropdownMenu.ItemIndicator>●</DropdownMenu.ItemIndicator></span>
                              {v}
                            </DropdownMenu.RadioItem>
                          ))}
                        </DropdownMenu.RadioGroup>
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                  <button onClick={() => setEditing({ section, isNew: false })} className="rounded p-1.5 text-mute hover:bg-panel-2 hover:text-wall" aria-label={`Edit ${section.name}`} title="Section settings">
                    <Settings2 className="size-4" />
                  </button>
                </div>
                {!section.collapsed && prs.length > 0 && (
                  <div className="@container border-t border-line/70">
                    {prs.map((pr) => {
                        const key = rowKey(section.id, pr.id);
                        return (
                          <div key={key} data-row={key}>
                            <PRRow
                              pr={pr}
                              section={viewer ? classifyPR(pr, viewer) : "OTHER"}
                              selected={key === selectedKey}
                              staleHours={config.sla.staleAfterHours}
                              canNudge={!!viewer && !pr.mergedAt && !!suggestNudge(pr, viewer)}
                              landAction={landActionFor(pr)}
                              landing={action.isPending && action.variables?.pullRequestId === pr.id}
                              onSelect={() => setSelectedKey(key)}
                              onOpen={() => setDrawerId(pr.id)}
                              onNudge={() => nudge(pr)}
                              onLand={() => land(pr)}
                              stack={stacks.get(pr.id)}
                            />
                          </div>
                        );
                      })}
                  </div>
                )}
              </section>
            ))}
          {ready && results && flat.length === 0 && search && <EmptyState title="No PRs match this filter" />}
        </div>
      </div>

      <SectionEditor
        section={editing?.section ?? null}
        repos={repos}
        onClose={() => setEditing(null)}
        onSave={(s) =>
          setSections((ss) => (ss.some((x) => x.id === s.id) ? ss.map((x) => (x.id === s.id ? s : x)) : [...ss, s]))
        }
        onDelete={editing && !editing.isNew ? (id) => setSections((ss) => ss.filter((x) => x.id !== id)) : undefined}
      />

      <PRDrawer
        pr={drawerPr}
        section={drawerPr && viewer && !drawerPr.mergedAt ? classifyPR(drawerPr, viewer) : null}
        nudge={drawerPr && viewer && !drawerPr.mergedAt ? suggestNudge(drawerPr, viewer) : null}
        landAction={drawerPr ? landActionFor(drawerPr) : null}
        onClose={() => setDrawerId(null)}
        onNudge={() => drawerPr && nudge(drawerPr)}
        onLand={() => drawerPr && land(drawerPr)}
      />
    </div>
  );
}
