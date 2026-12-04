"use client";

import { AlertTriangle, RefreshCw } from "lucide-react";
import { cx } from "@/lib/format";
import { REASON_MAX, REASON_MIN, reasonError, SHORT_REASON_MIN, type PriorityItem } from "@/lib/mergeRank";
import { Button } from "../ui/primitives";

export type ReasonMode = "bump" | "move-down" | "remove";

/** "top", or the prId to go just above. */
export type PlacementChoice = "top" | string;

const MODE: Record<ReasonMode, { submit: string; placeholder: string; min: number }> = {
  bump: { submit: "Move up", placeholder: "Why should this merge sooner? Everyone will see this.", min: REASON_MIN },
  "move-down": { submit: "Move down", placeholder: "Why is it less urgent now?", min: SHORT_REASON_MIN },
  remove: { submit: "Remove priority", placeholder: "Why doesn't it need priority anymore?", min: SHORT_REASON_MIN },
};

/** Whether the form can be submitted, and what to say about the reason. */
export function reasonFormState(mode: ReasonMode, reason: string) {
  const min = MODE[mode].min;
  const count = reason.trim().length;
  const error = reasonError(reason, min);
  return { valid: !error, count, min, error: count === 0 ? null : error };
}

/**
 * The body of the Move up / Move down / Remove priority dialog. Plain markup (no
 * portals) so it renders anywhere, including in tests.
 */
export function ReasonForm({
  mode,
  prLabel,
  reason,
  onReason,
  placement,
  onPlacement,
  aboveOptions,
  conflict,
  error,
  busy,
  onSubmit,
  onCancel,
}: {
  mode: ReasonMode;
  prLabel: string;
  reason: string;
  onReason: (v: string) => void;
  placement: PlacementChoice;
  onPlacement: (v: PlacementChoice) => void;
  /** Prioritized PRs it can go just above (only ones above it now). */
  aboveOptions: PriorityItem[];
  /** The list changed under us: it was reloaded, the user should check and retry. */
  conflict: boolean;
  error: string | null;
  busy: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const s = reasonFormState(mode, reason);
  const meta = MODE[mode];
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (s.valid && !busy) onSubmit();
      }}
    >
      {conflict && (
        <div role="alert" data-testid="rank-conflict" className="flex gap-2 rounded-md border border-clu/50 bg-clu/5 px-3 py-2 text-xs text-clu">
          <RefreshCw className="mt-0.5 size-3.5 shrink-0" />
          <span>
            Someone changed the priority list while you were writing. It has been reloaded: check where {prLabel} should go, then submit again. Your reason
            is kept.
          </span>
        </div>
      )}
      {mode === "bump" && (
        <label className="block text-xs">
          <span className="mb-1 block text-sub/80">Where</span>
          <select
            value={placement}
            onChange={(e) => onPlacement(e.target.value)}
            className="h-8 w-full rounded-md border border-line bg-panel px-2 text-xs text-ink"
            aria-label="Where to put it"
          >
            <option value="top">Top of Prioritized</option>
            {aboveOptions.map((o) => (
              <option key={o.prId} value={o.prId}>
                Just above {o.repo.split("/")[1]}#{o.number} · {o.title.slice(0, 60)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="block text-xs">
        <span className="mb-1 flex items-baseline text-sub/80">
          Reason <span className="ml-1 text-mute">(required)</span>
          <span data-testid="reason-count" className={cx("ml-auto font-mono tabular-nums", s.count > REASON_MAX ? "text-fail" : s.count >= s.min ? "text-iso" : "text-mute")}>
            {s.count}/{REASON_MAX}
          </span>
        </span>
        <textarea
          value={reason}
          onChange={(e) => onReason(e.target.value)}
          rows={4}
          maxLength={REASON_MAX + 200}
          placeholder={meta.placeholder}
          aria-invalid={!!s.error}
          className="w-full resize-y rounded-md border border-line bg-panel px-2.5 py-2 text-[13px] text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none"
          autoFocus
        />
        <span className={cx("mt-1 block text-[11px]", s.error ? "text-clu" : "text-mute")}>
          {s.error ?? `At least ${s.min} characters. Everyone sees the reason next to the PR.`}
        </span>
      </label>
      {error && (
        <div role="alert" className="flex gap-2 rounded-md border border-fail/50 bg-fail/5 px-3 py-2 text-xs text-fail">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          {error}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" tone={mode === "bump" ? "cyan" : mode === "remove" ? "danger" : "amber"} disabled={!s.valid || busy} data-testid="reason-submit">
          {busy ? "Saving…" : meta.submit}
        </Button>
      </div>
    </form>
  );
}
