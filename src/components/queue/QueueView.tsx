"use client";

import { BellRing, CircleSlash, ExternalLink, GitMerge, Lock, RefreshCw, Rocket, Timer, TrainFront, Zap } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { usePulls, useQueueAction, useQueues } from "@/hooks/useGitHubData";
import { useWorkspaceConfig } from "@/hooks/useWorkspaceConfig";
import { ageShort, cx, etaLabel } from "@/lib/format";
import type { Nudge } from "@/lib/nudges";
import { isReadyToLand } from "@/lib/triage";
import type { MergeQueueEntryState, PullRequest, QueueEntry, RepoMergeQueue } from "@/lib/types";
import { ConnectGate, GitHubErrors } from "../ConnectGate";
import { useOpenNudge } from "../NudgeCenter";
import { Avatar, Button, CiIcon, DiffStat, EmptyState, Pill, Tip } from "../ui/primitives";
import { useToast } from "../ui/Toast";

const STATE_META: Record<MergeQueueEntryState, { label: string; tone: "cyan" | "amber" | "emerald" | "red" | "slate"; icon: typeof Zap }> = {
  QUEUED: { label: "QUEUED", tone: "slate", icon: Timer },
  AWAITING_CHECKS: { label: "AWAITING CHECKS", tone: "cyan", icon: Zap },
  MERGEABLE: { label: "MERGEABLE", tone: "emerald", icon: GitMerge },
  UNMERGEABLE: { label: "UNMERGEABLE", tone: "red", icon: CircleSlash },
  LOCKED: { label: "LOCKED", tone: "amber", icon: Lock },
};

function useNow(ms = 1000) {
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

function isBlocker(e: QueueEntry) {
  return e.state === "UNMERGEABLE" || e.ciState === "FAILURE" || e.ciState === "ERROR";
}

function blockerNudge(repo: string, e: QueueEntry): Nudge {
  return {
    kind: "QUEUE_BLOCKER",
    prId: e.pullRequest.id,
    repo,
    number: e.pullRequest.number,
    title: e.pullRequest.title,
    url: e.pullRequest.url,
    author: e.pullRequest.author.login,
    recipients: [e.pullRequest.author.login],
    teams: [],
    queue: { position: e.position, state: e.state },
    reason: `Queued PR #${e.pullRequest.number} is ${e.state === "UNMERGEABLE" ? "unmergeable" : "failing CI"} at position #${e.position}`,
  };
}

export function QueueView() {
  const { config } = useWorkspaceConfig();
  const queues = useQueues();
  const pulls = usePulls();
  const action = useQueueAction();
  const openNudge = useOpenNudge();
  const toast = useToast();
  const now = useNow();

  const ready = useMemo(() => (pulls.data?.pulls ?? []).filter(isReadyToLand), [pulls.data]);
  const native = useMemo(() => new Set((queues.data?.queues ?? []).filter((q) => q.enabled).map((q) => q.repo)), [queues.data]);
  const stats = useMemo(() => {
    const qs = queues.data?.queues ?? [];
    const entries = qs.flatMap((q) => q.entries);
    return {
      queued: entries.length,
      blockers: entries.filter(isBlocker).length,
      lanes: qs.filter((q) => q.enabled).length,
      virtual: qs.filter((q) => !q.enabled).length,
    };
  }, [queues.data]);

  const run = (a: "enqueue" | "dequeue" | "merge", id: string, label: string) =>
    action.mutate(
      { action: a, pullRequestId: id },
      {
        onSuccess: () => toast({ tone: a === "dequeue" ? "info" : "ok", title: `${a === "enqueue" ? "Enqueued" : a === "dequeue" ? "Dequeued" : "Merged"} ${label}` }),
        onError: (e) => toast({ tone: "warn", title: `Couldn't ${a} ${label}`, body: e.message }),
      },
    );
  const busy = (id: string) => action.isPending && action.variables?.pullRequestId === id;

  return (
    <div className="mx-auto max-w-[1400px]">
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">
            <span className="text-glow-wall text-wall">Merge Queue</span> · The Launch Grid
          </h1>
          <p className="text-xs text-sub/60">Live merge trains converging into each repository&apos;s default branch.</p>
        </div>
        <div className="ml-auto flex items-center gap-2 font-mono text-[11px]">
          <Pill tone="emerald"><TrainFront className="size-3" />{stats.queued} queued</Pill>
          <Pill tone={stats.blockers ? "red" : "slate"}><CircleSlash className="size-3" />{stats.blockers} blocking</Pill>
          <Pill tone="cyan"><Rocket className="size-3" />{ready.length} ready</Pill>
          <Button onClick={() => { void queues.refetch(); void pulls.refetch(); }} disabled={queues.isFetching}>
            <RefreshCw className={cx("size-3.5", queues.isFetching && "animate-spin")} />
          </Button>
        </div>
      </div>

      <div className="mb-4 empty:hidden">
        <ConnectGate error={queues.error ?? pulls.error} />
      </div>
      <GitHubErrors errors={queues.data?.errors} />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-4">
          {queues.isLoading && <div className="panel h-64 animate-pulse" />}
          {queues.data?.queues.map((q) =>
            q.enabled ? (
              <QueueLane
                key={q.repo}
                q={q}
                now={now}
                fetchedAt={queues.dataUpdatedAt}
                busy={busy}
                onDequeue={(e) => run("dequeue", e.pullRequest.id, `#${e.pullRequest.number}`)}
                onNudge={(e) => openNudge(blockerNudge(q.repo, e))}
              />
            ) : (
              <VirtualLane
                key={q.repo}
                q={q}
                ready={ready.filter((p) => p.repo === q.repo)}
                busy={busy}
                onMerge={(p) => run("merge", p.id, `#${p.number}`)}
              />
            ),
          )}
          {queues.data && queues.data.queues.length === 0 && (config.demoMode || config.repos.length > 0) && (
            <EmptyState title="No repositories in scope" />
          )}
        </div>

        {/* Ready to Enqueue dock */}
        <aside className="panel h-fit p-0 xl:sticky xl:top-4">
          <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
            <Rocket className="size-4 text-iso" />
            <h2 className="text-[13px] font-semibold">Ready to Enqueue</h2>
            <span className="rounded bg-iso/15 px-1.5 font-mono text-[11px] text-iso">{ready.length}</span>
          </div>
          <p className="border-b border-line/60 px-3 py-2 text-[11px] text-sub/60">Approved, green CI, no conflicts. One click to jump on the train.</p>
          <div className="max-h-[60vh] overflow-y-auto">
            {ready.length === 0 && <div className="px-3 py-6 text-center text-xs text-mute">Nothing ready to land right now.</div>}
            {ready.map((p) => {
              const isNative = native.has(p.repo);
              return (
                <div key={p.id} className="flex items-center gap-2.5 border-b border-line/50 px-3 py-2 hover:bg-panel-2/60">
                  <Avatar login={p.author.login} url={p.author.avatarUrl} size={20} />
                  <div className="min-w-0 flex-1">
                    <a href={p.url} target="_blank" rel="noreferrer" className="block truncate text-xs font-medium hover:underline">{p.title}</a>
                    <div className="flex items-center gap-1.5 font-mono text-[10.5px] text-mute">
                      <span>{p.repo.split("/")[1]}#{p.number}</span>
                      <DiffStat add={p.additions} del={p.deletions} bar={false} />
                    </div>
                  </div>
                  <Tip label={isNative ? "Add to the native merge queue" : "No merge queue on this repo: merge directly"}>
                    <span>
                      <Button tone="emerald" size="xs" disabled={busy(p.id)} onClick={() => run(isNative ? "enqueue" : "merge", p.id, `#${p.number}`)}>
                        {isNative ? <TrainFront className="size-3" /> : <GitMerge className="size-3" />}
                        {isNative ? "Enqueue" : "Merge"}
                      </Button>
                    </span>
                  </Tip>
                </div>
              );
            })}
          </div>
        </aside>
      </div>
    </div>
  );
}

function LaneHeader({ q, children }: { q: RepoMergeQueue; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
      <GitMerge className={cx("size-4", q.enabled ? "text-wall" : "text-clu")} />
      <span className="font-mono text-[13px] font-semibold">{q.repo}</span>
      <span className="text-mute">→</span>
      <span className="rounded border border-wall/40 bg-wall/5 px-1.5 font-mono text-[11px] text-wall">{q.branch}</span>
      {children}
    </div>
  );
}

function QueueLane({
  q,
  now,
  fetchedAt,
  busy,
  onDequeue,
  onNudge,
}: {
  q: RepoMergeQueue;
  now: number;
  fetchedAt: number;
  busy: (id: string) => boolean;
  onDequeue: (e: QueueEntry) => void;
  onNudge: (e: QueueEntry) => void;
}) {
  const building = q.configuration?.maximumEntriesToBuild ?? 1;
  const headBlocked = q.entries[0] && isBlocker(q.entries[0]);
  return (
    <section className={cx("panel overflow-hidden", headBlocked && "shadow-glow-clu")}>
      <LaneHeader q={q}>
        {q.configuration && (
          <span className="font-mono text-[11px] text-mute">
            {q.configuration.mergeMethod.toLowerCase()} · builds {building} at a time
          </span>
        )}
        <span className="ml-auto flex items-center gap-2">
          <Pill tone={q.entries.length ? "emerald" : "slate"}>{q.entries.length} on the train</Pill>
          {q.url && (
            <a href={q.url} target="_blank" rel="noreferrer" className="text-mute hover:text-wall" aria-label="Open queue on GitHub">
              <ExternalLink className="size-3.5" />
            </a>
          )}
        </span>
      </LaneHeader>

      <div className="relative px-4 py-4">
        {/* Destination node: the default branch */}
        <div className="relative z-10 mb-1 flex items-center gap-3">
          <div className="flex size-9 items-center justify-center rounded-full border-2 border-wall bg-canvas shadow-[0_0_16px_rgba(0,240,255,0.6)]">
            <GitMerge className="size-4 text-wall" />
          </div>
          <span className="font-mono text-xs text-wall">{q.branch}</span>
          {headBlocked && <span className="text-xs text-clu">Train halted: head of queue is blocked</span>}
        </div>

        {q.entries.length === 0 ? (
          <div className="ml-[17px] border-l-2 border-dashed border-line py-4 pl-6 text-xs text-mute">Queue is empty. Enqueue a ready PR from the dock.</div>
        ) : (
          <ol className="relative">
            {q.entries.map((e, i) => {
              const meta = STATE_META[e.state] ?? STATE_META.QUEUED;
              const blocked = isBlocker(e);
              const inGroup = e.position <= building;
              const eta = e.estimatedTimeToMerge !== null ? Math.max(0, e.estimatedTimeToMerge - (now - fetchedAt) / 1000) : null;
              const trackColor = blocked ? "bg-fail" : inGroup ? "bg-iso" : "bg-wall/70";
              return (
                <li key={e.id} className="relative flex gap-4 pt-3">
                  {/* Lightcycle track to the node above */}
                  <div className="relative flex w-9 shrink-0 justify-center">
                    <span
                      className={cx("absolute -top-3 bottom-0 w-[2px]", trackColor, i === q.entries.length - 1 && "bottom-auto h-[calc(50%+12px)]")}
                      style={{ boxShadow: `0 0 10px ${blocked ? "#f43f5e" : inGroup ? "#10B981" : "#00F0FF"}` }}
                    />
                    {inGroup && !blocked && (
                      <span
                        className="absolute -top-3 bottom-0 w-[2px] animate-flow opacity-90"
                        style={{ backgroundImage: "linear-gradient(to top, transparent 0 40%, #ecfeff 50%, transparent 60% 100%)", backgroundSize: "2px 24px" }}
                      />
                    )}
                    <span
                      className={cx(
                        "relative z-10 mt-3 flex size-7 items-center justify-center rounded-md border bg-canvas font-mono text-[11px] font-bold",
                        blocked ? "border-fail text-fail" : inGroup ? "border-iso text-iso shadow-[0_0_10px_#10B981]" : "border-wall/60 text-wall",
                      )}
                    >
                      #{e.position}
                    </span>
                  </div>

                  <div
                    className={cx(
                      "relative min-w-0 flex-1 overflow-hidden rounded-md border bg-panel-2/50 px-3 py-2.5",
                      blocked ? "border-fail/60" : inGroup ? "border-iso/40" : "border-line",
                    )}
                  >
                    {inGroup && !blocked && e.state === "AWAITING_CHECKS" && (
                      <div className="pointer-events-none absolute inset-y-0 w-1/3 animate-scan bg-gradient-to-r from-transparent via-iso/[0.08] to-transparent" />
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <Pill tone={meta.tone}><meta.icon className="size-3" />{meta.label}</Pill>
                      {inGroup && !blocked && e.state !== "QUEUED" && <Pill tone="emerald">merge group</Pill>}
                      {e.solo && <Pill>solo</Pill>}
                      <a href={e.pullRequest.url} target="_blank" rel="noreferrer" className="min-w-0 truncate text-[13px] font-medium hover:underline">
                        {e.pullRequest.title}
                      </a>
                      <span className="font-mono text-[11px] text-mute">#{e.pullRequest.number}</span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-sub/70">
                      <span className="flex items-center gap-1.5"><Avatar login={e.pullRequest.author.login} url={e.pullRequest.author.avatarUrl} size={16} />{e.pullRequest.author.login}</span>
                      <span className="font-mono">{e.pullRequest.headRefName}</span>
                      <DiffStat add={e.pullRequest.additions} del={e.pullRequest.deletions} />
                      <span className="flex items-center gap-1"><CiIcon state={e.ciState} />{e.headOid && <span className="font-mono text-mute">{e.headOid.slice(0, 7)}</span>}</span>
                      <span>queued {ageShort(e.enqueuedAt, now)} ago</span>
                      <span className={cx("ml-auto flex items-center gap-1 font-mono tabular-nums", blocked ? "text-fail" : "text-iso")}>
                        <Timer className="size-3" />
                        {blocked ? "blocked" : eta !== null ? `ETA ${etaLabel(Math.round(eta))}` : "ETA n/a"}
                      </span>
                    </div>
                    <div className="mt-2 flex gap-1.5">
                      {blocked && (
                        <Button tone="amber" size="xs" onClick={() => onNudge(e)}>
                          <BellRing className="size-3" /> Nudge blocker
                        </Button>
                      )}
                      <Button size="xs" tone="danger" disabled={busy(e.pullRequest.id)} onClick={() => onDequeue(e)}>
                        Dequeue
                      </Button>
                      <a href={`${e.pullRequest.url}/checks`} target="_blank" rel="noreferrer">
                        <Button size="xs">Checks</Button>
                      </a>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </section>
  );
}

function VirtualLane({
  q,
  ready,
  busy,
  onMerge,
}: {
  q: RepoMergeQueue;
  ready: PullRequest[];
  busy: (id: string) => boolean;
  onMerge: (p: PullRequest) => void;
}) {
  return (
    <section className="panel overflow-hidden border-dashed">
      <LaneHeader q={q}>
        <Tip label="This repo's default branch has no GitHub merge queue. jetwall shows approved, green PRs as a virtual lane you can merge directly.">
          <span><Pill tone="amber">Ready to Land · virtual lane</Pill></span>
        </Tip>
      </LaneHeader>
      <div className="space-y-1.5 p-3">
        {ready.length === 0 && <div className="px-1 py-3 text-xs text-mute">No approved, green PRs waiting on this repo.</div>}
        {ready.map((p) => (
          <div key={p.id} className="flex items-center gap-3 rounded-md border border-iso/30 bg-iso/[0.03] px-3 py-2">
            <span className="size-2 rounded-full bg-iso shadow-[0_0_8px_#10B981]" />
            <Avatar login={p.author.login} url={p.author.avatarUrl} size={18} />
            <a href={p.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-[13px] hover:underline">
              {p.title} <span className="font-mono text-[11px] text-mute">#{p.number}</span>
            </a>
            <DiffStat add={p.additions} del={p.deletions} />
            <CiIcon state={p.ciState} />
            <Button tone="emerald" size="xs" disabled={busy(p.id)} onClick={() => onMerge(p)}>
              <GitMerge className="size-3" /> Merge
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
}
