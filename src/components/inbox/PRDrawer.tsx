"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { BellRing, CheckCircle2, ExternalLink, GitBranch, MessageSquare, Rocket, X } from "lucide-react";
import { ageShort, cx, etaLabel } from "@/lib/format";
import type { Nudge } from "@/lib/nudges";
import { SECTION_META, isApproved, type TriageSection } from "@/lib/triage";
import type { PullRequest } from "@/lib/types";
import { Avatar, Button, CiIcon, DiffStat, Kbd, Pill } from "../ui/primitives";

const REVIEW_TONE = {
  APPROVED: "emerald",
  CHANGES_REQUESTED: "red",
  COMMENTED: "slate",
  DISMISSED: "slate",
  PENDING: "slate",
} as const;

export function PRDrawer({
  pr,
  section,
  nudge,
  landAction,
  onClose,
  onNudge,
  onLand,
}: {
  pr: PullRequest | null;
  section: TriageSection | null;
  nudge: Nudge | null;
  landAction: "enqueue" | "merge" | null;
  onClose: () => void;
  onNudge: () => void;
  onLand: () => void;
}) {
  const latestByReviewer = new Map<string, PullRequest["reviews"][number]>();
  for (const r of pr?.reviews ?? []) if (r.author !== pr?.author.login && r.state !== "PENDING") latestByReviewer.set(r.author, r);
  const threads = [...(pr?.reviewThreads ?? [])].sort((a, b) => Number(a.isResolved) - Number(b.isResolved));

  return (
    <Dialog.Root open={!!pr} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed top-0 right-0 z-40 flex h-full w-[min(560px,96vw)] flex-col border-l border-wall/30 bg-panel/95 shadow-[-20px_0_60px_-20px_rgba(0,240,255,0.25)] backdrop-blur focus:outline-none"
        >
          {pr && (
            <>
              <div className="border-b border-line p-4">
                <div className="mb-2 flex items-center gap-2">
                  <Pill>{pr.repo}</Pill>
                  {section && <Pill tone={SECTION_META[section].tone === "slate" ? "slate" : SECTION_META[section].tone}>{SECTION_META[section].label}</Pill>}
                  <Dialog.Close className="ml-auto text-mute hover:text-ink" aria-label="Close"><X className="size-4" /></Dialog.Close>
                </div>
                <Dialog.Title className="text-base leading-snug font-semibold">
                  {pr.title} <span className="font-mono text-sm font-normal text-mute">#{pr.number}</span>
                </Dialog.Title>
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-sub/70">
                  <span className="flex items-center gap-1.5"><Avatar login={pr.author.login} url={pr.author.avatarUrl} size={16} />{pr.author.login}</span>
                  <span className="flex items-center gap-1 font-mono"><GitBranch className="size-3" />{pr.headRefName} → {pr.baseRefName}</span>
                  <DiffStat add={pr.additions} del={pr.deletions} />
                  <span className="flex items-center gap-1"><CiIcon state={pr.ciState} /> {pr.ciState?.toLowerCase() ?? "no checks"}</span>
                  <span>opened {ageShort(pr.createdAt)} ago · updated {ageShort(pr.updatedAt)} ago</span>
                </div>
                <div className="mt-3 flex gap-2">
                  <a href={pr.url} target="_blank" rel="noreferrer">
                    <Button tone="cyan"><ExternalLink className="size-3.5" /> Open on GitHub <Kbd>↵</Kbd></Button>
                  </a>
                  {landAction && (
                    <Button tone="emerald" onClick={onLand}><Rocket className="size-3.5" /> {landAction === "enqueue" ? "Enqueue" : "Merge"} <Kbd>e</Kbd></Button>
                  )}
                  {nudge && (
                    <Button tone="amber" onClick={onNudge}><BellRing className="size-3.5" /> Nudge <Kbd>n</Kbd></Button>
                  )}
                </div>
              </div>

              <div className="flex-1 space-y-5 overflow-y-auto p-4">
                {pr.mergeQueueEntry && (
                  <section>
                    <h3 className="mb-2 text-[11px] font-semibold tracking-widest text-mute uppercase">Merge queue</h3>
                    <div className="flex items-center gap-3 rounded border border-iso/40 bg-iso/5 px-3 py-2 font-mono text-xs">
                      <span className="text-lg font-bold text-iso">#{pr.mergeQueueEntry.position}</span>
                      <span className="text-sub">{pr.mergeQueueEntry.state}</span>
                      <span className="ml-auto text-sub/70">ETA {etaLabel(pr.mergeQueueEntry.estimatedTimeToMerge)}</span>
                    </div>
                  </section>
                )}

                <section>
                  <h3 className="mb-2 text-[11px] font-semibold tracking-widest text-mute uppercase">
                    Reviews · {isApproved(pr) ? <span className="text-iso">approved</span> : (pr.reviewDecision ?? "no policy").toLowerCase().replace(/_/g, " ")}
                  </h3>
                  <div className="space-y-1.5">
                    {[...latestByReviewer.values()].map((r) => (
                      <div key={r.author} className="flex items-center gap-2 text-xs">
                        <Avatar login={r.author} size={18} />
                        <span className="text-ink">{r.author}</span>
                        <Pill tone={REVIEW_TONE[r.state]}>{r.state.toLowerCase().replace(/_/g, " ")}</Pill>
                        {r.commitOid && r.commitOid !== pr.headOid && <span className="text-[11px] text-clu">on older commit</span>}
                        <span className="ml-auto font-mono text-[11px] text-mute">{r.submittedAt && ageShort(r.submittedAt)}</span>
                      </div>
                    ))}
                    {pr.reviewRequests.map((r) => (
                      <div key={r.kind === "user" ? r.login : r.slug} className="flex items-center gap-2 text-xs">
                        <Avatar login={r.kind === "user" ? r.login : r.slug} size={18} />
                        <span className="text-ink">{r.kind === "user" ? r.login : `@${r.org}/${r.slug}`}</span>
                        <Pill tone="cyan">requested</Pill>
                      </div>
                    ))}
                    {!latestByReviewer.size && !pr.reviewRequests.length && <div className="text-xs text-mute">No reviewers yet.</div>}
                  </div>
                </section>

                <section>
                  <h3 className="mb-2 text-[11px] font-semibold tracking-widest text-mute uppercase">
                    Review threads · {threads.filter((t) => !t.isResolved).length} unresolved
                  </h3>
                  <div className="space-y-2">
                    {threads.length === 0 && <div className="text-xs text-mute">No review threads.</div>}
                    {threads.map((t) => {
                      const last = t.comments[t.comments.length - 1];
                      const authorLast = last?.author === pr.author.login;
                      return (
                        <a
                          key={t.id}
                          href={last?.url}
                          target="_blank"
                          rel="noreferrer"
                          className={cx(
                            "block rounded border p-2.5 text-xs transition hover:border-wall/50",
                            t.isResolved ? "border-line opacity-55" : authorLast ? "border-wall/40 bg-wall/[0.03]" : "border-clu/40 bg-clu/[0.03]",
                          )}
                        >
                          <div className="mb-1.5 flex items-center gap-2 font-mono text-[11px] text-sub/70">
                            {t.isResolved ? <CheckCircle2 className="size-3 text-iso" /> : <MessageSquare className={cx("size-3", authorLast ? "text-wall" : "text-clu")} />}
                            <span className="truncate">{t.path ?? "conversation"}</span>
                            <span className="ml-auto shrink-0">{t.isResolved ? "resolved" : authorLast ? "author replied" : "awaiting author"}</span>
                          </div>
                          {t.comments.slice(-3).map((c, i) => (
                            <div key={i} className="flex gap-2 py-0.5">
                              <span className={cx("shrink-0 font-medium", c.author === pr.author.login ? "text-wall" : "text-sub")}>{c.author}</span>
                              <span className="line-clamp-2 text-sub/80">{c.body}</span>
                            </div>
                          ))}
                        </a>
                      );
                    })}
                  </div>
                </section>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
