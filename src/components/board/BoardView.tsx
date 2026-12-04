"use client";

import { AlertTriangle, ChevronDown, ChevronLeft, ChevronRight, CircleSlash, Flag, GitMerge, Hourglass, LineChart as LineIcon, MessageSquareWarning, RefreshCw, Search, Undo2, Users } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, type DragEvent } from "react";
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useHistory, usePulls, useQueueAction, useQueues } from "@/hooks/useGitHubData";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { BLOCKING_FLAGS, buildBoard, COLUMN_META, daysSince, FLAG_LABEL, moveFor, type BoardCard, type BoardMove, type Swimlane } from "@/lib/board";
import { BOARD_COLUMNS, type BoardColumnId } from "@/lib/config";
import { cx } from "@/lib/format";
import { suggestNudge } from "@/lib/nudges";
import { burnup, fmtSprintRange, sprintAt, sprintByIndex, sprintProgress } from "@/lib/sprint";
import { classifyPR, isReadyToLand } from "@/lib/triage";
import { ConnectGate, GitHubErrors } from "../ConnectGate";
import { PRDrawer } from "../inbox/PRDrawer";
import { useOpenNudge } from "../NudgeCenter";
import { PerspectivePicker, RepoPicker } from "../ui/Pickers";
import { Avatar, Button, CiIcon, EmptyState, Pill, Tip } from "../ui/primitives";
import { useToast } from "../ui/Toast";
import { withBase } from "@/lib/basePath";

const DAY = 86_400_000;
// Validated (dark surface #0F172A): amber/cyan pair passes CVD + normal-vision floors.
const SCOPE = "var(--color-chart-2)";
const DONE = "var(--color-chart-1)";

const MOVE_LABEL: Record<BoardMove, string> = {
  ready_for_review: "Marked ready for review",
  convert_to_draft: "Converted to draft",
  enqueue: "Enqueued",
  merge: "Merged",
};

/** Direct label on the last point of a line (selective labelling, legend kept). */
function endLabel(count: number, suffix: string) {
  function EndLabel(p: { index?: number; x?: string | number; y?: string | number; value?: unknown }) {
    if (p.index !== count - 1) return <g />;
    return <text x={Number(p.x) + 6} y={Number(p.y) + 4} fill="var(--color-ink)" fontSize={11}>{String(p.value)} {suffix}</text>;
  }
  return EndLabel;
}


function DaysDots({ days }: { days: number }) {
  // Jira-style "days in column": one dot per day, capped, amber past 3, red past 7.
  const n = Math.min(days, 8);
  return (
    <Tip label={`${days} day${days === 1 ? "" : "s"} in this column`}>
      <span className="flex items-center gap-[3px]" aria-label={`${days} days in column`}>
        {Array.from({ length: n }, (_, i) => (
          <span key={i} className={cx("size-1 rounded-full", days > 7 ? "bg-fail" : days > 3 ? "bg-clu" : "bg-sub/50")} />
        ))}
        {days > 8 && <span className="font-mono text-[9px] text-fail">+</span>}
      </span>
    </Tip>
  );
}

function Card({ card, now, dragging, onDragStart, onDragEnd, onOpen }: {
  card: BoardCard;
  now: number;
  dragging: boolean;
  onDragStart: (e: DragEvent) => void;
  onDragEnd: () => void;
  onOpen: () => void;
}) {
  const blocked = card.flags.some((f) => BLOCKING_FLAGS.includes(f));
  const days = daysSince(card.enteredAt, now);
  return (
    <div
      draggable={card.column !== "done"}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => e.key === "Enter" && onOpen()}
      className={cx(
        "group relative cursor-pointer rounded-md border bg-panel-2/80 p-2.5 text-left transition hover:border-wall/50 hover:elev-1 focus-visible:outline-wall",
        blocked ? "border-fail/60" : "border-line",
        dragging && "opacity-40",
        card.column === "done" && "opacity-75",
      )}
    >
      <div className="line-clamp-2 text-[12.5px] leading-snug text-ink">{card.title}</div>
      <div className="mt-2 flex items-center gap-1.5">
        <span className={cx("font-mono text-[10.5px]", card.column === "done" ? "text-mute line-through" : "text-sub/70")}>{card.key}</span>
        {card.queuePosition !== null && <Pill tone="emerald">#{card.queuePosition}</Pill>}
        {card.carriedOver && card.column !== "done" && (
          <Tip label="Carried over from a previous sprint"><span className="text-clu"><Undo2 className="size-3" /></span></Tip>
        )}
        <span className="ml-auto flex items-center gap-1.5">
          {card.flags.includes("stale") && <Tip label="Stale: past the idle SLA"><span className="text-clu"><Hourglass className="size-3" /></span></Tip>}
          {card.unresolved > 0 && (
            <Tip label={`${card.unresolved} unresolved thread(s) awaiting the author`}>
              <span className="flex items-center gap-0.5 font-mono text-[10px] text-clu"><MessageSquareWarning className="size-3" />{card.unresolved}</span>
            </Tip>
          )}
          {blocked && (
            <Tip label={card.flags.filter((f) => BLOCKING_FLAGS.includes(f)).map((f) => FLAG_LABEL[f]).join(" · ")}>
              <span className="text-fail"><Flag className="size-3" /></span>
            </Tip>
          )}
          {card.column !== "done" && <CiIcon state={card.ciState} className="size-3" />}
        </span>
      </div>
      <div className="mt-1.5 flex items-center gap-2">
        <Tip label={`Size ${card.size}: +${card.additions} / -${card.deletions}`}>
          <span className="rounded bg-line px-1.5 font-mono text-[10px] text-sub">{card.size}</span>
        </Tip>
        {card.column !== "done" && <DaysDots days={days} />}
        <span className="ml-auto flex items-center -space-x-1">
          {card.reviewers.slice(0, 2).map((r) => (
            <Tip key={r} label={`Reviewer: ${r}`}><span><Avatar login={r.replace(/^@/, "")} size={16} className="opacity-70 ring-2 ring-panel-2" /></span></Tip>
          ))}
          <Tip label={`Author: ${card.author}`}><span><Avatar login={card.author} url={card.avatarUrl} size={20} className="ring-2 ring-panel-2" /></span></Tip>
        </span>
      </div>
    </div>
  );
}

export function BoardView() {
  const params = useSearchParams();
  const router = useRouter();
  const { config, teams, hydrated, prefs, setPref, repos, reposReady } = useWorkspaceConfig();
  const pulls = usePulls();
  const queues = useQueues();
  const action = useQueueAction();
  const openNudge = useOpenNudge();
  const toast = useToast();

  // URL > last board team > the team picked in the inbox > first team.
  const inboxTeam = prefs.inboxView?.startsWith("team:") ? prefs.inboxView.slice(5) : undefined;
  const teamId = [params.get("team"), prefs.boardTeam, inboxTeam].find((id) => id && teams.some((t) => t.id === id)) ?? teams[0]?.id ?? null;
  const team = teams.find((t) => t.id === teamId) ?? null;
  const [now, setNow] = useState(0);
  useEffect(() => {
    setNow(Date.now()); // eslint-disable-line react-hooks/set-state-in-effect
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const current = team && now ? sprintAt(team.sprint, now) : null;
  const [offset, setOffset] = useState(0);
  const sprint = team && current ? sprintByIndex(team.sprint, current.index + offset) : null;
  const historyDays = sprint && now ? Math.min(60, Math.max(7, Math.ceil((now - sprint.start) / DAY) + 1)) : 14;
  const history = useHistory(historyDays);

  const [swimlane, setSwimlane] = useState<Swimlane>("assignee");
  const [search, setSearch] = useState("");
  const [mineOnly, setMineOnly] = useState(false);
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [showChart, setShowChart] = useState(false);
  const [collapsedLanes, setCollapsedLanes] = useState<Set<string>>(new Set());
  const [drag, setDrag] = useState<BoardCard | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [drawerId, setDrawerId] = useState<string | null>(null);

  const viewer = pulls.data?.viewer;
  const native = useMemo(() => new Set<string>((queues.data?.queues ?? []).filter((q) => q.enabled).map((q) => q.repo)), [queues.data]);
  const hidden = useMemo(() => new Set(config.hiddenRepos), [config.hiddenRepos]);
  const open = useMemo(() => (pulls.data?.pulls ?? []).filter((p) => !hidden.has(p.repo)), [pulls.data, hidden]);
  const merged = useMemo(() => (history.data?.merged ?? []).filter((m) => !hidden.has(m.repo)), [history.data, hidden]);

  const board = useMemo(() => {
    if (!sprint || !now) return null;
    return buildBoard({
      open: offset === 0 ? open : [], // past / future sprints show their merged work only
      merged,
      sprint,
      team,
      staleAfterHours: config.sla.staleAfterHours,
      now,
      swimlane,
      quick: { search, blockedOnly, mineOnly: mineOnly ? viewer?.login ?? null : null },
    });
  }, [sprint, now, offset, open, merged, team, config.sla.staleAfterHours, swimlane, search, blockedOnly, mineOnly, viewer]);

  const burn = useMemo(() => {
    if (!sprint || !now || !team) return [];
    const members = team.members.length ? new Set(team.members.map((m) => m.toLowerCase())) : null;
    const inTeam = (l: string) => !members || members.has(l.toLowerCase());
    return burnup(
      [
        ...open.filter((p) => !p.isDraft && inTeam(p.author.login)).map((p) => ({ createdAt: p.createdAt, mergedAt: null })),
        ...merged.filter((m) => inTeam(m.author)).map((m) => ({ createdAt: m.readyAt, mergedAt: m.mergedAt })),
      ],
      sprint,
      now,
    );
  }, [sprint, now, team, open, merged]);

  const runMove = useCallback(
    (card: BoardCard, to: BoardColumnId) => {
      const mv = moveFor(card.column, to, native.has(card.repo));
      if (!mv) {
        toast({ tone: "info", title: `Can't move to ${COLUMN_META[to].label}`, body: "That column is driven by GitHub state (reviews, CI, the merge queue)." });
        return;
      }
      if (mv === "enqueue" || mv === "merge") {
        const pr = card.pr;
        if (!pr || !isReadyToLand(pr)) {
          toast({ tone: "warn", title: "Not ready to land", body: "Needs approval, green CI and no conflicts first." });
          return;
        }
      }
      action.mutate(
        { action: mv, pullRequestId: card.id },
        {
          onSuccess: () => toast({ tone: "ok", title: `${MOVE_LABEL[mv]}: ${card.key}`, body: card.title }),
          onError: (e) => toast({ tone: "warn", title: `Couldn't move ${card.key}`, body: e.message }),
        },
      );
    },
    [action, native, toast],
  );

  const setTeam = (v: string) => {
    const p = new URLSearchParams(params);
    p.set("team", v.replace(/^team:/, ""));
    router.replace(`/board?${p}`);
    setPref("boardTeam", v.replace(/^team:/, ""));
    setOffset(0);
  };

  const drawerPr = drawerId ? (pulls.data?.pulls.find((p) => p.id === drawerId) ?? null) : null;
  const prog = sprint && now ? sprintProgress(sprint, now) : null;
  const ready = hydrated && reposReady && (config.demoMode || repos.length > 0);

  if (hydrated && !teams.length) {
    return (
      <div className="mx-auto max-w-3xl">
        <EmptyState icon={<Users className="size-6" />} title="Create a team to get a sprint board">
          Teams have members, a sprint cadence, WIP limits and a Slack channel. Set them up in{" "}
          <a href={withBase("/settings#teams")} className="text-wall hover:underline">Settings → Teams</a>, or switch on Demo Mode.
        </EmptyState>
      </div>
    );
  }

  const columnCount = (col: BoardColumnId) => board?.columns[col].length ?? 0;

  return (
    <div className="mx-auto max-w-[1600px]">
      {/* Header */}
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold tracking-tight">Sprint Board</h1>
        <PerspectivePicker value={team ? `team:${team.id}` : ""} onChange={setTeam} allowMe={false} />
        {sprint && (
          <div className="flex items-center rounded-md border border-line bg-panel/70 text-xs">
            <button onClick={() => setOffset((o) => o - 1)} className="flex h-8 items-center px-2 text-mute hover:text-wall" aria-label="Previous sprint"><ChevronLeft className="size-4" /></button>
            <div className="px-2 text-center leading-tight">
              <div className="font-semibold text-ink">{sprint.name}{offset === 0 && <span className="ml-1.5 text-[10px] font-normal text-iso">current</span>}</div>
              <div className="font-mono text-[10.5px] text-sub/60">{fmtSprintRange(sprint)}</div>
            </div>
            <button onClick={() => setOffset((o) => Math.min(o + 1, 0))} disabled={offset >= 0} className="flex h-8 items-center px-2 text-mute hover:text-wall disabled:opacity-30" aria-label="Next sprint"><ChevronRight className="size-4" /></button>
          </div>
        )}
        {offset !== 0 && <Button onClick={() => setOffset(0)} className="h-8">Back to current</Button>}
        <div className="ml-auto flex items-center gap-2">
          <RepoPicker />
          <Button onClick={() => { void pulls.refresh(); void history.refetch(); }} disabled={pulls.isFetching} className="h-8" title="Refresh">
            <RefreshCw className={cx("size-3.5", pulls.isFetching && "animate-spin")} />
          </Button>
        </div>
      </div>

      <div className="mb-3 empty:hidden"><ConnectGate error={pulls.error ?? history.error} /></div>
      <GitHubErrors errors={pulls.data?.errors} />

      {ready && board && sprint && prog && (
        <>
          {/* Sprint summary */}
          <div className="panel mb-3 flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-2.5 text-xs">
            <div className="flex min-w-60 flex-1 items-center gap-3">
              <span className="text-sub/70">Progress</span>
              <div className="flex h-2 flex-1 overflow-hidden rounded-full bg-line" role="progressbar" aria-valuenow={board.done} aria-valuemax={board.total}>
                <div className="rounded-full bg-iso" style={{ width: `${board.total ? (board.done / board.total) * 100 : 0}%` }} />
              </div>
              <span className="font-mono text-ink">{board.done}/{board.total}</span>
            </div>
            {offset === 0 && <span className="font-mono text-sub/80">day {prog.day}/{sprint.totalDays} · {prog.daysLeft}d left</span>}
            <span className={cx("flex items-center gap-1 font-mono", board.blocked ? "text-fail" : "text-mute")}><CircleSlash className="size-3.5" />{board.blocked} blocked</span>
            <button onClick={() => setShowChart((s) => !s)} className={cx("flex items-center gap-1.5 hover:text-wall", showChart ? "text-wall" : "text-sub/70")}>
              <LineIcon className="size-3.5" /> Burnup <ChevronDown className={cx("size-3 transition", showChart && "rotate-180")} />
            </button>
          </div>

          {showChart && (
            <div className="panel mb-3 p-4">
              <h2 className="text-[13px] font-semibold">Sprint burnup · {team?.name}</h2>
              <p className="mb-2 text-[11px] text-sub/60">PRs in scope (opened or carried over) vs merged, per day. Scope growth shows up as the dashed line rising.</p>
              <div className="h-52">
                <ResponsiveContainer>
                  <LineChart data={burn} margin={{ top: 8, right: 56, left: -20, bottom: 0 }}>
                    <CartesianGrid vertical={false} stroke="var(--color-line)" />
                    <XAxis dataKey="day" stroke="var(--color-line)" tick={{ fill: "var(--color-mute)", fontSize: 11, fontFamily: "var(--font-mono)" }} tickFormatter={(d: string) => d.slice(5)} minTickGap={20} />
                    <YAxis allowDecimals={false} stroke="var(--color-line)" tick={{ fill: "var(--color-mute)", fontSize: 11, fontFamily: "var(--font-mono)" }} />
                    <Tooltip contentStyle={{ background: "var(--color-panel-2)", border: "1px solid var(--color-line)", borderRadius: 8, fontSize: 11, color: "var(--color-ink)" }} labelStyle={{ color: "var(--color-sub)" }} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Line dataKey="scope" name="Scope" stroke={SCOPE} strokeWidth={2} strokeDasharray="5 4" dot={false} isAnimationActive={false}
                      label={endLabel(burn.length, "scope")} />
                    <Line dataKey="done" name="Merged" stroke={DONE} strokeWidth={2} dot={false} isAnimationActive={false}
                      label={endLabel(burn.length, "done")} />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}

          {/* Quick filters (Jira-style) */}
          <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
            <div className="relative flex items-center">
              <Search className="pointer-events-none absolute left-2.5 size-3.5 text-mute" />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search this board"
                className="h-7 w-52 rounded-md border border-line bg-panel/70 pl-8 text-xs text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none" />
            </div>
            <span className="text-mute">Quick filters</span>
            <button onClick={() => setMineOnly((m) => !m)} className={cx("h-7 rounded-md border px-2.5", mineOnly ? "border-wall/60 bg-wall/10 text-wall" : "border-line text-sub/70 hover:text-ink")}>Only my PRs</button>
            <button onClick={() => setBlockedOnly((m) => !m)} className={cx("h-7 rounded-md border px-2.5", blockedOnly ? "border-fail/60 bg-fail/10 text-fail" : "border-line text-sub/70 hover:text-ink")}>Blocked</button>
            <span className="ml-auto text-mute">Swimlanes</span>
            {(["assignee", "repo", "none"] as Swimlane[]).map((s) => (
              <button key={s} onClick={() => setSwimlane(s)} className={cx("h-7 rounded-md border px-2.5 capitalize", swimlane === s ? "border-wall/60 bg-wall/10 text-wall" : "border-line text-sub/70 hover:text-ink")}>
                {s === "assignee" ? "People" : s === "repo" ? "Repos" : "None"}
              </button>
            ))}
          </div>

          {/* Board */}
          <div className="overflow-x-auto pb-2">
            <div className="min-w-[1100px]">
              {/* Column headers */}
              <div className="sticky top-0 z-10 grid grid-cols-6 gap-2 bg-canvas/90 pb-2 backdrop-blur">
                {BOARD_COLUMNS.map((col) => {
                  const meta = COLUMN_META[col];
                  const limit = team?.wipLimits[col];
                  const n = columnCount(col);
                  const overLimit = !!limit && n > limit;
                  return (
                    <div key={col} className={cx("rounded-shape border bg-panel px-3 py-2", overLimit ? "border-fail/60 bg-fail/[0.07]" : "border-line")}>
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] font-semibold tracking-widest uppercase">{meta.label}</span>
                        <span className={cx("font-mono text-xs", overLimit ? "text-fail" : "text-sub/70")}>{n}{limit ? <span className="text-mute"> / {limit}</span> : null}</span>
                        {overLimit && <Tip label={`WIP limit ${limit} exceeded`}><span className="ml-auto text-fail"><AlertTriangle className="size-3.5" /></span></Tip>}
                      </div>
                      <div className="text-[10.5px] text-mute">{meta.hint}</div>
                    </div>
                  );
                })}
              </div>

              {board.total === 0 && <EmptyState icon={<GitMerge className="size-6" />} title={offset === 0 ? "No PRs on this board" : "Nothing merged in this sprint"}>{team?.members.length ? "No open or merged PRs by this team match the filters." : "Add members to this team in Settings → Teams."}</EmptyState>}

              {board.lanes.map((lane) => {
                const laneCount = BOARD_COLUMNS.reduce((a, c) => a + lane.cards[c].length, 0);
                if (!laneCount) return null;
                const collapsed = collapsedLanes.has(lane.id);
                return (
                  <div key={lane.id} className="mb-2">
                    {swimlane !== "none" && (
                      <button
                        onClick={() => setCollapsedLanes((s) => { const n = new Set(s); if (n.has(lane.id)) n.delete(lane.id); else n.add(lane.id); return n; })}
                        className="mb-1.5 flex items-center gap-2 px-1 text-xs text-sub/80 hover:text-ink"
                      >
                        {collapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                        {swimlane === "assignee" && <Avatar login={lane.label} size={18} />}
                        <span className={cx("font-medium", swimlane === "repo" && "font-mono")}>{lane.label}</span>
                        <span className="font-mono text-mute">{laneCount}</span>
                      </button>
                    )}
                    {!collapsed && (
                      <div className="grid grid-cols-6 gap-2">
                        {BOARD_COLUMNS.map((col) => {
                          const cellId = `${lane.id}:${col}`;
                          const allowed = drag ? moveFor(drag.column, col, native.has(drag.repo)) !== null : false;
                          return (
                            <div
                              key={col}
                              onDragOver={(e) => {
                                if (!drag || drag.column === col) return;
                                e.preventDefault();
                                e.dataTransfer.dropEffect = allowed ? "move" : "none";
                                setOver(cellId);
                              }}
                              onDragLeave={() => setOver((o) => (o === cellId ? null : o))}
                              onDrop={(e) => {
                                e.preventDefault();
                                if (drag) runMove(drag, col);
                                setDrag(null);
                                setOver(null);
                              }}
                              className={cx(
                                "min-h-16 space-y-2 rounded-md border border-dashed p-1.5 transition",
                                drag && drag.column !== col
                                  ? allowed
                                    ? over === cellId ? "border-wall bg-wall/10" : "border-wall/40 bg-wall/[0.03]"
                                    : over === cellId ? "border-fail/50 bg-fail/[0.04]" : "border-transparent opacity-60"
                                  : "border-transparent bg-panel/30",
                              )}
                            >
                              {lane.cards[col].map((card) => (
                                <Card
                                  key={card.id}
                                  card={card}
                                  now={now}
                                  dragging={drag?.id === card.id}
                                  onDragStart={(e) => {
                                    e.dataTransfer.setData("text/plain", card.id);
                                    e.dataTransfer.effectAllowed = "move";
                                    setDrag(card);
                                  }}
                                  onDragEnd={() => { setDrag(null); setOver(null); }}
                                  onOpen={() => (card.pr ? setDrawerId(card.id) : window.open(card.url, "_blank", "noopener"))}
                                />
                              ))}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          <p className="mt-2 text-[11px] text-mute">
            Drag to act on GitHub: Draft → Needs Review marks the PR ready, any review column → Draft converts it back, Approved → Merging enqueues (or merges where there&apos;s no merge queue). Other columns follow GitHub state.
          </p>
        </>
      )}

      <PRDrawer
        pr={drawerPr}
        section={drawerPr && viewer ? classifyPR(drawerPr, viewer) : null}
        nudge={drawerPr && viewer ? suggestNudge(drawerPr, viewer) : null}
        landAction={drawerPr && isReadyToLand(drawerPr) ? (native.has(drawerPr.repo) ? "enqueue" : "merge") : null}
        onClose={() => setDrawerId(null)}
        onNudge={() => {
          const n = drawerPr && viewer ? suggestNudge(drawerPr, viewer) : null;
          if (n) openNudge(n);
        }}
        onLand={() => {
          if (!drawerPr) return;
          const card = board ? BOARD_COLUMNS.flatMap((c) => board.columns[c]).find((c) => c.id === drawerPr.id) : null;
          if (card) runMove(card, "merging");
        }}
      />
    </div>
  );
}
