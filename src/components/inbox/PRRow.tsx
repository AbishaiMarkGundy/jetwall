"use client";

import { BellRing, GitBranch, Layers, MessageSquareWarning, MessagesSquare, Rocket, ShieldAlert } from "lucide-react";
import { memo } from "react";
import { ageShort, cx } from "@/lib/format";
import type { TriageSection } from "@/lib/triage";
import { authorRepliedThreads, isCiFailing, isStale, unaddressedThreads } from "@/lib/triage";
import type { StackInfo } from "@/lib/stacks";
import type { PullRequest } from "@/lib/types";
import { Avatar, Button, CiIcon, DiffStat, Pill, Tip } from "../ui/primitives";

export type Glow = "cyan" | "amber" | "emerald" | "red" | "slate";

export function rowGlow(pr: PullRequest, section: TriageSection, staleHours: number): Glow {
  if (pr.mergedAt) return "emerald";
  if (pr.mergeQueueEntry?.state === "UNMERGEABLE" || (section !== "WATCHING" && section !== "OTHER" && isCiFailing(pr))) return "red";
  if (section === "IN_MERGE_QUEUE" || section === "READY_TO_MERGE") return "emerald";
  if (isStale(pr, staleHours) && section !== "WATCHING") return "amber";
  if (section === "NEEDS_REVIEW" || section === "REVIEWER_COURT") return "cyan";
  if (section === "WAITING_ON_AUTHOR" && unaddressedThreads(pr).length) return "amber";
  return "slate";
}

const GLOW_BAR: Record<Glow, string> = {
  cyan: "bg-wall shadow-[0_0_10px_#00F0FF]",
  amber: "bg-clu shadow-[0_0_10px_#FF9E00]",
  emerald: "bg-iso shadow-[0_0_10px_#10B981]",
  red: "bg-fail shadow-[0_0_10px_#f43f5e]",
  slate: "bg-line",
};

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

export const PRRow = memo(function PRRow({ pr, section, selected, staleHours, canNudge, landAction, landing, onSelect, onOpen, onNudge, onLand, stack }: Props) {
  const glow = rowGlow(pr, section, staleHours);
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

  return (
    <div
      role="row"
      aria-selected={selected}
      data-pr={pr.id}
      onClick={onSelect}
      onDoubleClick={onOpen}
      className={cx(
        "group relative grid cursor-default grid-cols-[3px_minmax(0,1fr)_auto] items-center gap-x-3 border-b border-line/60 py-1.5 pr-3 transition-colors",
        selected ? "bg-wall/[0.07] shadow-[inset_0_0_0_1px_rgba(0,240,255,0.35)]" : "hover:bg-panel/70",
      )}
    >
      <span className={cx("h-full min-h-8 rounded-r", GLOW_BAR[glow], glow === "red" && "animate-pulse-glow")} />

      <div className="flex min-w-0 items-center gap-2.5">
        {pr.mergeQueueEntry ? (
          <Tip label={`Merge queue · ${pr.mergeQueueEntry.state.toLowerCase().replace(/_/g, " ")}`}>
            <span className={cx(
              "w-8 shrink-0 rounded border text-center font-mono text-[11px] font-semibold",
              pr.mergeQueueEntry.state === "UNMERGEABLE" ? "border-fail/60 text-fail" : "border-iso/60 text-iso shadow-[0_0_8px_-2px_#10B981]",
            )}>
              #{pr.mergeQueueEntry.position}
            </span>
          </Tip>
        ) : (
          <Avatar login={pr.author.login} url={pr.author.avatarUrl} size={20} className="mx-1.5" />
        )}

        <Pill className="hidden max-w-[130px] truncate sm:inline-flex">{pr.repo.split("/")[1]}</Pill>

        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <a
              href={pr.url}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
              className={cx("truncate text-[13px] font-medium hover:underline", selected ? "text-ink" : "text-ink/90")}
            >
              {pr.title}
            </a>
            <span className="shrink-0 font-mono text-[11px] text-mute">#{pr.number}</span>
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
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-sub/60">
            <GitBranch className="size-3 shrink-0" />
            <span className="truncate font-mono">{pr.headRefName}</span>
            <span className="text-mute">·</span>
            <span className="shrink-0">{pr.author.login}</span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <span className="hidden lg:inline-flex"><DiffStat add={pr.additions} del={pr.deletions} /></span>

        <span className="flex min-w-16 items-center justify-end gap-2" aria-label="Reviewers">
          {teamReqs.length > 0 && <Tip label={`Team requested: ${teamReqs.join(", ")}`}><span><Pill tone="cyan">@{teamReqs[0]}</Pill></span></Tip>}
          <span className="flex -space-x-1.5">
            {reviewers.map((r) => (
              <Tip key={r} label={r}>
                <span><Avatar login={r} size={18} className="ring-2 ring-canvas" /></span>
              </Tip>
            ))}
          </span>
        </span>

        <span className="flex w-12 items-center justify-end gap-1">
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
        </span>

        <CiIcon state={pr.ciState} />

        <Tip label={`Updated ${new Date(pr.updatedAt).toLocaleString()} · opened ${ageShort(pr.createdAt)} ago`}>
          <span className={cx("w-9 text-right font-mono text-[11px] tabular-nums", stale ? "text-clu" : "text-sub/60")}>{ageShort(pr.updatedAt)}</span>
        </Tip>

        <span className={cx("flex w-[124px] justify-end gap-1.5 transition-opacity", selected ? "opacity-100" : "opacity-0 group-hover:opacity-100")}>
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
      </div>
    </div>
  );
});
