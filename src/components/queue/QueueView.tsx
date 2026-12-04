"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { ArrowDown, ArrowUp, BellRing, ExternalLink, GitMerge, History, ListOrdered, RefreshCw, Rocket, Star, TrainFront, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useHotkeys } from "@/hooks/useHotkeys";
import { ApiError, usePulls, useQueueAction, useQueues, useScopedRepos } from "@/hooks/useGitHubData";
import { RankConflictError, useMergeRank, useMergeRankChange } from "@/hooks/useMergeRank";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { ageShort, cx } from "@/lib/format";
import { canManageItem, pruneCandidates, rankPulls, STAGE_META, type PriorityItem, type RankedRow } from "@/lib/mergeRank";
import { suggestNudge } from "@/lib/nudges";
import { isApproved } from "@/lib/triage";
import type { PullRequest } from "@/lib/types";
import { ConnectGate, GitHubErrors } from "../ConnectGate";
import { useOpenNudge } from "../NudgeCenter";
import { PerspectivePicker, RepoPicker } from "../ui/Pickers";
import { Avatar, Button, CiIcon, DiffStat, EmptyState, Kbd, Pill } from "../ui/primitives";
import { useToast } from "../ui/Toast";
import { ReasonForm, type PlacementChoice, type ReasonMode } from "./ReasonForm";

function useNow(ms = 60_000) {
  // Starts at 0 so prerendering stays deterministic; the effect sets real time.
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const t = setInterval(tick, ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function reviewLabel(pr: PullRequest): { text: string; tone: string } {
  if (pr.reviewDecision === "CHANGES_REQUESTED") return { text: "Changes requested", tone: "text-fail" };
  if (isApproved(pr)) return { text: "Approved", tone: "text-iso" };
  return { text: "Needs review", tone: "text-sub/70" };
}

interface DialogState {
  mode: ReasonMode;
  row: RankedRow;
}

export function QueueView() {
  const { config, teams, prefs } = useWorkspaceConfig();
  const repos = useScopedRepos();
  const pulls = usePulls();
  const queues = useQueues();
  const rank = useMergeRank();
  const change = useMergeRankChange();
  const action = useQueueAction();
  const openNudge = useOpenNudge();
  const toast = useToast();
  const now = useNow();

  // Team picker: "me" here means everyone. Starts on the team picked in the inbox.
  const [view, setView] = useState<string>(() => (prefs.inboxView?.startsWith("team:") ? prefs.inboxView : "me"));
  const team = view.startsWith("team:") ? (teams.find((t) => `team:${t.id}` === view) ?? null) : null;
  const [chips, setChips] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<DialogState | null>(null);

  const native = useMemo(() => new Set((queues.data?.queues ?? []).filter((q) => q.enabled).map((q) => q.repo)), [queues.data]);
  const items = useMemo(() => rank.data?.priorities ?? [], [rank.data]);
  const visibleRepos = useMemo(() => {
    const hidden = new Set(config.hiddenRepos);
    return repos.filter((r) => !hidden.has(r));
  }, [repos, config.hiddenRepos]);

  // Ranks are for everything in scope; the team picker and repo chips only hide rows.
  const ranked = useMemo(() => {
    const inScope = new Set(visibleRepos);
    return rankPulls((pulls.data?.pulls ?? []).filter((p) => inScope.has(p.repo)), items);
  }, [pulls.data, items, visibleRepos]);
  const rows = useMemo(() => {
    const members = team ? new Set(team.members.map((m) => m.toLowerCase())) : null;
    return ranked.filter((r) => (!chips.size || chips.has(r.pr.repo)) && (!members || members.has(r.pr.author.login.toLowerCase())));
  }, [ranked, chips, team]);
  const chipRepos = useMemo(() => visibleRepos.filter((r) => ranked.some((x) => x.pr.repo === r)), [visibleRepos, ranked]);

  const stats = useMemo(
    () => ({
      prioritized: ranked.filter((r) => r.band === "prioritized").length,
      ready: ranked.filter((r) => r.stage === "ready").length,
      queued: ranked.filter((r) => r.stage === "in-queue").length,
    }),
    [ranked],
  );

  // Prioritized PRs that merged or closed drop out: the server checks with GitHub, once per set.
  const pruned = useRef(new Set<string>());
  const { mutate: changeRank } = change;
  useEffect(() => {
    const d = pulls.data;
    if (!d || !rank.data || rank.data.backend === "none" || d.pending || d.errors.length) return;
    const ids = pruneCandidates(rank.data.priorities, d.pulls, d.recentlyMerged, visibleRepos).filter((id) => !pruned.current.has(id));
    if (!ids.length) return;
    ids.forEach((id) => pruned.current.add(id));
    changeRank({ action: "prune", prIds: ids });
  }, [pulls.data, rank.data, visibleRepos, changeRank]);

  const canPrioritize = !!rank.data && rank.data.backend !== "none";
  const mayManage = (item: PriorityItem) => !!rank.data && canManageItem(item, rank.data.login, rank.data.canManage);

  const focusIdx = rows.findIndex((r) => r.pr.id === focus);
  const move = (d: number) => {
    if (!rows.length) return;
    const next = Math.min(Math.max((focusIdx < 0 ? -1 : focusIdx) + d, 0), rows.length - 1);
    setFocus(rows[next].pr.id);
  };
  useEffect(() => {
    if (focus) document.querySelector(`[data-rank-row="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [focus]);
  const focused = focusIdx >= 0 ? rows[focusIdx] : null;
  useHotkeys(
    {
      j: () => move(1),
      k: () => move(-1),
      ArrowDown: () => move(1),
      ArrowUp: () => move(-1),
      u: () =>
        focused && canPrioritize && focused.stage !== "in-queue" && items[0]?.prId !== focused.pr.id && setDialog({ mode: "bump", row: focused }),
      Enter: () => focused && window.open(focused.pr.url, "_blank", "noopener"),
      r: () => refresh(),
    },
    !dialog,
  );

  const refresh = () => {
    void pulls.refresh();
    void queues.refresh();
    void rank.refetch();
  };

  const land = (pr: PullRequest) => {
    const a = native.has(pr.repo) ? "enqueue" : "merge";
    action.mutate(
      { action: a, pullRequestId: pr.id },
      {
        onSuccess: () => toast({ tone: "ok", title: `${a === "enqueue" ? "Enqueued" : "Merged"} #${pr.number}`, body: pr.title }),
        onError: (e) => toast({ tone: "warn", title: `Couldn't ${a} #${pr.number}`, body: e.message }),
      },
    );
  };
  const nudge = (pr: PullRequest) => {
    const viewer = pulls.data?.viewer;
    const n = viewer ? suggestNudge(pr, viewer, now || undefined) : null;
    if (n) openNudge(n);
    else toast({ tone: "info", title: "Nobody to nudge", body: "No pending reviewers, unresolved threads or queue problems on this PR." });
  };

  const busy = (id: string) => action.isPending && action.variables?.pullRequestId === id;
  const loading = pulls.isLoading || (rank.isLoading && !rank.error);

  return (
    <div className="mx-auto max-w-[1200px]">
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold tracking-tight">Merge Queue</h1>
          <p className="text-xs text-sub/60">What should merge next, in order. Anyone can move a PR up, with a written reason everyone can see.</p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2 font-mono text-[11px]">
          <Pill tone="cyan"><Star className="size-3" />{stats.prioritized} prioritized</Pill>
          <Pill tone="emerald"><Rocket className="size-3" />{stats.ready} ready</Pill>
          <Pill tone="slate"><TrainFront className="size-3" />{stats.queued} in queue</Pill>
          <Button onClick={refresh} disabled={pulls.isFetching} aria-label="Refresh">
            <RefreshCw className={cx("size-3.5", pulls.isFetching && "animate-spin")} />
          </Button>
        </div>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <PerspectivePicker value={view} onChange={setView} meLabel="Everyone" />
        <RepoPicker />
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by repository">
          <Chip active={!chips.size} onClick={() => setChips(new Set())}>All repos</Chip>
          {chipRepos.map((r) => (
            <Chip
              key={r}
              active={chips.has(r)}
              onClick={() =>
                setChips((c) => {
                  const n = new Set(c);
                  if (n.has(r)) n.delete(r);
                  else n.add(r);
                  return n;
                })
              }
            >
              {r.split("/")[1]}
            </Chip>
          ))}
        </div>
      </div>

      <div className="mb-4 empty:hidden">
        <ConnectGate error={pulls.error ?? queues.error} />
      </div>
      <GitHubErrors errors={pulls.data?.errors} />
      {rank.error && !(rank.error instanceof ApiError && rank.error.status === 401) && (
        <div className="mb-3 rounded-md border border-clu/40 bg-clu/5 px-3 py-2 text-xs text-clu">Couldn&apos;t load the priority list: {rank.error.message}</div>
      )}
      {rank.data?.backend === "none" && (
        <div className="mb-3 rounded-md border border-line bg-panel px-3 py-2 text-xs text-sub/80">
          Ranked automatically. Moving PRs up needs a shared store (JETWALL_TEAM_STORE) so everyone sees the same order.
        </div>
      )}

      <section className="panel overflow-hidden p-0">
        {loading && <div className="h-64 animate-pulse" />}
        {!loading && rows.length === 0 && (
          <div className="p-6">
            <EmptyState icon={<ListOrdered className="size-5" />} title="Nothing waiting to merge." />
          </div>
        )}
        {!loading && rows.length > 0 && (
          <ol aria-label="Pull requests in merge order">
            {rows.map((r, i) => {
              const prev = rows[i - 1];
              const header = !prev || prev.band !== r.band ? (r.band === "prioritized" ? "Prioritized" : "Auto-ranked") : null;
              return (
                <li key={r.pr.id}>
                  {header && (
                    <div className="flex items-center gap-2 border-b border-line bg-panel-2/40 px-3 py-1.5 text-[10.5px] font-semibold tracking-widest text-mute uppercase">
                      {header === "Prioritized" ? <Star className="size-3 text-wall" /> : <ListOrdered className="size-3" />}
                      {header}
                      <span className="font-normal tracking-normal normal-case">
                        {header === "Prioritized" ? "in the order the team set" : "by stage, then longest waiting"}
                      </span>
                    </div>
                  )}
                  <Row
                    row={r}
                    now={now}
                    focused={focus === r.pr.id}
                    historyOpen={open.has(r.pr.id)}
                    native={native.has(r.pr.repo)}
                    canPrioritize={canPrioritize}
                    canManage={!!r.priority && mayManage(r.priority)}
                    prioIndex={r.priority ? items.findIndex((x) => x.prId === r.pr.id) : -1}
                    prioCount={items.length}
                    busy={busy(r.pr.id)}
                    onFocus={() => setFocus(r.pr.id)}
                    onToggleHistory={() =>
                      setOpen((o) => {
                        const n = new Set(o);
                        if (n.has(r.pr.id)) n.delete(r.pr.id);
                        else n.add(r.pr.id);
                        return n;
                      })
                    }
                    onLand={() => land(r.pr)}
                    onNudge={() => nudge(r.pr)}
                    onDialog={(mode) => setDialog({ mode, row: r })}
                  />
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-mute">
        <span><Kbd>j</Kbd>/<Kbd>k</Kbd> move</span>
        <span><Kbd>u</Kbd> move up</span>
        <span><Kbd>Enter</Kbd> open PR</span>
        <span><Kbd>r</Kbd> refresh</span>
      </p>

      <RecentlyMerged recent={rank.data?.recent ?? []} now={now} />

      <RankDialog state={dialog} items={items} rev={rank.data?.rev ?? 0} onClose={() => setDialog(null)} change={change} toast={toast} />
    </div>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cx(
        "h-7 rounded-full border px-2.5 font-mono text-[11px] transition",
        active ? "border-wall/60 bg-wall/10 text-wall" : "border-line text-sub hover:border-wall/40 hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

function Row({
  row,
  now,
  focused,
  historyOpen,
  native,
  canPrioritize,
  canManage,
  prioIndex,
  prioCount,
  busy,
  onFocus,
  onToggleHistory,
  onLand,
  onNudge,
  onDialog,
}: {
  row: RankedRow;
  now: number;
  focused: boolean;
  historyOpen: boolean;
  native: boolean;
  canPrioritize: boolean;
  canManage: boolean;
  /** Position among the prioritized PRs (-1 when not prioritized), and how many there are. */
  prioIndex: number;
  prioCount: number;
  busy: boolean;
  onFocus: () => void;
  onToggleHistory: () => void;
  onLand: () => void;
  onNudge: () => void;
  onDialog: (mode: ReasonMode) => void;
}) {
  const { pr, stage, priority } = row;
  const review = reviewLabel(pr);
  const meta = STAGE_META[stage];
  const inQueue = stage === "in-queue";
  const manageHint = priority ? `Only ${priority.by} (who moved it up), the author or an approver can do this` : "";
  return (
    <div
      data-rank-row={pr.id}
      onClick={onFocus}
      className={cx(
        "border-b border-line/60 px-3 py-2.5 transition-colors",
        focused ? "bg-wall/[0.06] ring-1 ring-wall/40 ring-inset" : "hover:bg-panel-2/50",
      )}
    >
      <div className="flex items-start gap-3">
        <span
          className={cx(
            "mt-0.5 flex h-7 min-w-9 shrink-0 items-center justify-center rounded-md border font-mono text-[12px] font-bold tabular-nums",
            row.band === "prioritized" ? "border-wall/60 text-wall" : inQueue ? "border-iso/60 text-iso" : "border-line text-sub",
          )}
          aria-label={`Rank ${row.rank}`}
        >
          #{row.rank}
        </span>
        <Avatar login={pr.author.login} url={pr.author.avatarUrl} size={22} className="mt-0.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <a href={pr.url} target="_blank" rel="noreferrer" className="min-w-0 truncate text-[13px] font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
              {pr.title}
            </a>
            <span className="font-mono text-[11px] text-mute">{pr.repo}#{pr.number}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-sub/70">
            <span>{pr.author.login}</span>
            <span title={`Opened ${new Date(pr.createdAt).toLocaleString()}`}>{now ? ageShort(pr.createdAt, now) : ""} old</span>
            <span className="flex items-center gap-1"><CiIcon state={pr.ciState} />CI</span>
            <span className={review.tone}>{review.text}</span>
            {pr.mergeable === "CONFLICTING" && <Pill tone="red">conflicts</Pill>}
            <DiffStat add={pr.additions} del={pr.deletions} />
            <Pill tone={meta.tone}>{inQueue ? `In queue #${pr.mergeQueueEntry!.position}` : meta.label}</Pill>
            {priority && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleHistory();
                }}
                aria-expanded={historyOpen}
                className="inline-flex max-w-full min-w-0 items-center gap-1 rounded border border-wall/40 bg-wall/5 px-1.5 py-px text-[10.5px] text-wall hover:bg-wall/10"
                title="Show who moved it up, when and why"
              >
                <Star className="size-3 shrink-0" />
                <span className="font-mono">Prioritized</span>
                <span className="truncate text-ink/80">· {priority.reason}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {historyOpen && priority && <PriorityHistory item={priority} now={now} />}

      <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-[84px] max-sm:pl-0" onClick={(e) => e.stopPropagation()}>
        {stage === "ready" && (
          <Button tone="emerald" size="xs" disabled={busy} onClick={onLand} title={native ? "Add to GitHub's merge queue" : "No merge queue on this repo: merge directly"}>
            {native ? <TrainFront className="size-3" /> : <GitMerge className="size-3" />}
            {native ? "Enqueue" : "Merge"}
          </Button>
        )}
        <Button size="xs" tone="amber" onClick={onNudge}>
          <BellRing className="size-3" /> Nudge
        </Button>
        <a href={pr.url} target="_blank" rel="noreferrer">
          <Button size="xs">
            <ExternalLink className="size-3" /> Open PR
          </Button>
        </a>
        <Button
          size="xs"
          tone="cyan"
          disabled={!canPrioritize || inQueue || prioIndex === 0}
          onClick={() => onDialog("bump")}
          title={inQueue ? "Already in GitHub's merge queue: GitHub decides that order" : !canPrioritize ? "Needs a shared store" : prioIndex === 0 ? "Already first" : "Move up, with a reason"}
        >
          <ArrowUp className="size-3" /> Move up
        </Button>
        {priority && !inQueue && (
          <>
            <Button
              size="xs"
              disabled={!canManage || prioIndex === prioCount - 1}
              onClick={() => onDialog("move-down")}
              title={!canManage ? manageHint : prioIndex === prioCount - 1 ? "Last among the prioritized PRs: remove its priority instead" : "Move down one place"}
            >
              <ArrowDown className="size-3" /> Move down
            </Button>
            <Button size="xs" tone="danger" disabled={!canManage} onClick={() => onDialog("remove")} title={canManage ? "Back to auto-ranked" : manageHint}>
              <X className="size-3" /> Remove priority
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

const VERB = { bump: "moved it up", "move-down": "moved it down", remove: "removed its priority" } as const;

function PriorityHistory({ item, now }: { item: PriorityItem; now: number }) {
  const events = [...item.history].reverse();
  return (
    <div className="mt-2 ml-[84px] rounded-md border border-line bg-panel-2/40 px-3 py-2 max-sm:ml-0">
      <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-semibold tracking-widest text-mute uppercase">
        <History className="size-3" /> Why it&apos;s prioritized
      </div>
      <ol className="space-y-1.5">
        {events.map((e, i) => (
          <li key={i} className="text-[12px]">
            <span className="font-medium text-ink">{e.by}</span> <span className="text-sub/70">{VERB[e.action]}</span>{" "}
            <time className="text-mute" dateTime={e.at} title={new Date(e.at).toLocaleString()}>
              {now ? `${ageShort(e.at, now)} ago` : ""}
            </time>
            <p className="text-sub/90">{e.reason}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}

function RecentlyMerged({ recent, now }: { recent: { prId: string; repo: string; number: number; title: string; reason: string; by: string; state: "MERGED" | "CLOSED"; finishedAt: string }[]; now: number }) {
  if (!recent.length) return null;
  return (
    <section className="mt-6">
      <h2 className="mb-2 text-[11px] font-semibold tracking-widest text-mute uppercase">Recently merged</h2>
      <ul className="panel divide-y divide-line/60 p-0">
        {recent.slice(0, 5).map((r) => (
          <li key={`${r.prId}-${r.finishedAt}`} className="px-3 py-2 text-[12px]">
            <div className="flex flex-wrap items-center gap-x-2">
              <Pill tone={r.state === "MERGED" ? "emerald" : "slate"}>{r.state === "MERGED" ? "merged" : "closed"}</Pill>
              <span className="min-w-0 truncate font-medium">{r.title}</span>
              <span className="font-mono text-[11px] text-mute">{r.repo}#{r.number}</span>
              <span className="ml-auto text-[11px] text-mute">{now ? `${ageShort(r.finishedAt, now)} ago` : ""}</span>
            </div>
            <p className="mt-0.5 text-sub/80">
              <span className="text-mute">Prioritized by {r.by}:</span> {r.reason}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function RankDialog({
  state,
  items,
  rev,
  onClose,
  change,
  toast,
}: {
  state: DialogState | null;
  items: PriorityItem[];
  /** The list rev the page shows now (reloaded after a 409): sent as `baseRev`. */
  rev: number;
  onClose: () => void;
  change: ReturnType<typeof useMergeRankChange>;
  toast: ReturnType<typeof useToast>;
}) {
  const [reason, setReason] = useState("");
  const [placement, setPlacement] = useState<PlacementChoice>("top");
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = state ? `${state.mode}:${state.row.pr.id}` : null;
  useEffect(() => {
    // A new dialog starts empty.
    setReason(""); // eslint-disable-line react-hooks/set-state-in-effect
    setPlacement("top");
    setConflict(false);
    setError(null);
  }, [key]);

  // Only PRs above this one (moving up never moves it down).
  const idx = state ? items.findIndex((i) => i.prId === state.row.pr.id) : -1;
  const above = idx >= 0 ? items.slice(0, idx) : items;
  useEffect(() => {
    // After a reload the chosen PR may be gone or no longer above it.
    if (placement !== "top" && !above.some((o) => o.prId === placement)) setPlacement("top"); // eslint-disable-line react-hooks/set-state-in-effect
  }, [above, placement]);

  if (!state) return null;
  const { mode, row } = state;
  const pr = row.pr;
  const label = `${pr.repo.split("/")[1]}#${pr.number}`;
  const submit = (baseRev: number) => {
    setError(null);
    const body =
      mode === "bump"
        ? { action: "bump" as const, prId: pr.id, repo: pr.repo, number: pr.number, title: pr.title, reason: reason.trim(), placement: placement === "top" ? ({ top: true } as const) : { above: placement }, baseRev }
        : { action: mode, prId: pr.id, reason: reason.trim(), baseRev };
    change.mutate(body, {
      onSuccess: () => {
        toast({ tone: "ok", title: mode === "bump" ? `Moved ${label} up` : mode === "move-down" ? `Moved ${label} down` : `Removed ${label}'s priority`, body: reason.trim() });
        onClose();
      },
      onError: (e) => {
        if (e instanceof RankConflictError) setConflict(true);
        else setError(e.message);
      },
    });
  };

  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-scrim" />
        <Dialog.Content className="panel fixed top-[12vh] left-1/2 z-50 w-[min(560px,calc(100vw-32px))] -translate-x-1/2 p-4 elev-1 focus:outline-none">
          <div className="mb-3 flex items-start gap-2">
            <div className="min-w-0">
              <Dialog.Title className="text-sm font-semibold">
                {mode === "bump" ? "Move up" : mode === "move-down" ? "Move down" : "Remove priority"} · {label}
              </Dialog.Title>
              <Dialog.Description className="truncate text-xs text-sub/70">{pr.title}</Dialog.Description>
            </div>
            <Dialog.Close className="ml-auto text-mute hover:text-ink" aria-label="Close">
              <X className="size-4" />
            </Dialog.Close>
          </div>
          <ReasonForm
                mode={mode}
                prLabel={label}
                reason={reason}
                onReason={setReason}
                placement={placement}
                onPlacement={setPlacement}
                aboveOptions={above}
                conflict={conflict}
                error={error}
                busy={change.isPending}
                onSubmit={() => {
                  setConflict(false);
                  submit(rev);
                }}
                onCancel={onClose}
              />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
