"use client";

import { BellRing, GitBranch, Layers, MessageSquareWarning, MessagesSquare, Rocket, ShieldAlert } from "lucide-react";
import { memo } from "react";
import { ageShort, cx } from "@/lib/format";
import type { TriageSection } from "@/lib/triage";
import { authorRepliedThreads, isStale, unaddressedThreads } from "@/lib/triage";
import type { StackInfo } from "@/lib/stacks";
import type { PullRequest } from "@/lib/types";
import { Avatar, Button, CiIcon, DiffStat, Pill, Tip } from "../ui/primitives";

interface Props {
  pr: PullRequest;
  section: TriageSection;
  selected: boolean;
  staleHours: number;
  canNudge: boolean;
  landAction: "enqueue" | "merge" | null;
  landing?: boolean;
  onSelect: () => void;
  onOpen: () => void;
  onNudge: () => void;
  onLand: () => void;
  stack?: StackInfo;
}

export const PRRow = memo(function PRRow({ pr, selected, staleHours, canNudge, landAction, landing, onSelect, onOpen, onNudge, onLand, stack }: Props) {
  const unaddressed = unaddressedThreads(pr).length;
  const replied = authorRepliedThreads(pr).length;
  const stale = isStale(pr, staleHours);
  const reviewers = [
    ...new Set([
      ...pr.reviews.filter((r) => r.author !== pr.author.login).map((r) => r.author),
      ...pr.reviewRequests.flatMap((r) => (r.kind === "user" ? [r.login] : [])),
    ]),
  ].slice(0, 4);
  const teamReqs = pr.reviewRequests.flatMap((r) => (r.kind === "team" ? [r.slug] : []));

  const meta = (
    <>
      <Pill className="max-w-[9rem] truncate">{pr.repo.split("/")[1]}</Pill>
      <span className="inline-flex min-w-0 items-center gap-1 text-sub/70">
        <GitBranch className="size-3 shrink-0" />
        <span className="max-w-[14rem] truncate font-mono">{pr.headRefName}</span>
      </span>
      <span className="text-mute">·</span>
      <span className="shrink-0 text-sub/70">{pr.author.login}</span>
      {stack && (
        <Tip label={stack.parent ? `Stacked on #${stack.parent}` : `Bottom of a ${stack.size}-PR stack`}>
          <span><Pill tone="cyan"><Layers className="size-3" />{stack.position}/{stack.size}</Pill></span>
        </Tip>
      )}
      {pr.isDraft && <Pill>draft</Pill>}
      {pr.mergedAt && <Pill tone="emerald">merged {ageShort(pr.mergedAt)} ago</Pill>}
      {pr.mergeable === "CONFLICTING" && <Pill tone="red">conflicts</Pill>}
      {pr.lastEvictedAt && !pr.mergeQueueEntry && (
        <Tip label={`Evicted from merge queue ${ageShort(pr.lastEvictedAt)} ago${pr.lastEvictionReason ? ` · ${pr.lastEvictionReason}` : ""}`}>
          <span><Pill tone="red"><ShieldAlert className="size-3" />evicted</Pill></span>
        </Tip>
      )}
    </>
  );

  // Container-query layout: the row adapts to the width of its section, not the
  // window. Narrow: title, then a wrapping meta line, then signals. Wide: one line.
  return (
    <div
      role="row"
      aria-selected={selected}
      data-pr={pr.id}
      onClick={onSelect}
      onDoubleClick={onOpen}
      className={cx(
        "group relative grid cursor-default grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1 border-b border-line/60 px-3 py-2 transition-colors @2xl:grid-cols-[auto_minmax(0,1fr)_auto] @2xl:items-center",
        selected ? "bg-wall/10" : "hover:bg-panel-2/60",
      )}
    >
      <div className="pt-0.5 @2xl:pt-0">
        {pr.mergeQueueEntry ? (
          <Tip label={`Merge queue · ${pr.mergeQueueEntry.state.toLowerCase().replace(/_/g, " ")}`}>
            <span className={cx(
              "inline-block w-8 rounded-shape-sm border text-center font-mono text-[11px] font-semibold",
              pr.mergeQueueEntry.state === "UNMERGEABLE" ? "border-fail/60 text-fail" : "border-iso/60 text-iso",
            )}>
              #{pr.mergeQueueEntry.position}
            </span>
          </Tip>
        ) : (
          <Avatar login={pr.author.login} url={pr.author.avatarUrl} size={24} className="mx-1" />
        )}
      </div>

      <div className="min-w-0">
        <div className="flex min-w-0 items-baseline gap-2">
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="min-w-0 truncate text-[13px] font-medium text-ink hover:underline"
          >
            {pr.title}
          </a>
          <span className="shrink-0 font-mono text-[11px] text-mute">#{pr.number}</span>
        </div>
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px]">{meta}</div>
      </div>

      <div className="col-start-2 flex flex-wrap items-center gap-x-3 gap-y-1 @2xl:col-start-3 @2xl:flex-nowrap @2xl:justify-end">
        <span className="hidden @4xl:inline-flex"><DiffStat add={pr.additions} del={pr.deletions} /></span>

        {(teamReqs.length > 0 || reviewers.length > 0) && (
          <span className="flex items-center gap-2" aria-label="Reviewers">
            {teamReqs.length > 0 && <Tip label={`Team requested: ${teamReqs.join(", ")}`}><span><Pill tone="cyan">@{teamReqs[0]}</Pill></span></Tip>}
            <span className="flex -space-x-1.5">
              {reviewers.map((r) => (
                <Tip key={r} label={r}>
                  <span><Avatar login={r} size={20} /></span>
                </Tip>
              ))}
            </span>
          </span>
        )}

        {unaddressed > 0 && (
          <Tip label={`${unaddressed} unresolved thread${unaddressed > 1 ? "s" : ""} awaiting the author`}>
            <span className="inline-flex items-center gap-0.5 font-mono text-[11px] text-clu">
              <MessageSquareWarning className="size-3.5" />{unaddressed}
            </span>
          </Tip>
        )}
        {replied > 0 && (
          <Tip label={`Author replied on ${replied} unresolved thread${replied > 1 ? "s" : ""}`}>
            <span className="inline-flex items-center gap-0.5 font-mono text-[11px] text-wall">
              <MessagesSquare className="size-3.5" />{replied}
            </span>
          </Tip>
        )}

        <CiIcon state={pr.ciState} />

        <Tip label={`Updated ${new Date(pr.updatedAt).toLocaleString()} · opened ${ageShort(pr.createdAt)} ago`}>
          <span className={cx("min-w-8 text-right font-mono text-[11px] tabular-nums", stale ? "text-clu" : "text-sub/70")}>{ageShort(pr.updatedAt)}</span>
        </Tip>
      </div>

      {/* Quick actions float over the row on hover/selection, so they never steal layout space. */}
      {(landAction || canNudge) && (
        <span className={cx(
          "absolute top-1.5 right-2 hidden gap-1.5 rounded-full bg-panel p-0.5 elev-1 @lg:flex",
          selected ? "opacity-100" : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100",
        )}>
          {landAction && (
            <Button tone="emerald" size="xs" disabled={landing} onClick={(e) => { e.stopPropagation(); onLand(); }} title={`${landAction === "enqueue" ? "Enqueue" : "Merge"} (e)`}>
              <Rocket className="size-3" />
              {landAction === "enqueue" ? "Enqueue" : "Merge"}
            </Button>
          )}
          {canNudge && (
            <Button tone="amber" size="xs" onClick={(e) => { e.stopPropagation(); onNudge(); }} title="Nudge on Slack (n)">
              <BellRing className="size-3" /> Nudge
            </Button>
          )}
        </span>
      )}
    </div>
  );
});
