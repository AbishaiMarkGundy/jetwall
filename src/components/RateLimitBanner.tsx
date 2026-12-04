"use client";

import { Gauge, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useGitHubStatus } from "@/hooks/useGitHubData";
import { isRateLimitLow } from "@/lib/rateLimit";
import type { GitHubFeature } from "@/lib/types";

/** `now` is read only when there's a refusal on record (never during prerender). */
const stillLimited = (until: number | null, now?: number) => until !== null && until > (now ?? Date.now());

/** What each feature is called in the banner. */
const FEATURE: Record<GitHubFeature, string> = {
  pulls: "Refreshing pull requests",
  queues: "Refreshing merge queues",
  history: "Loading merge history (Insights)",
};

const hhmm = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * GitHub status strip: a rate-limit refusal (showing cached data), a low hourly
 * budget (auto-refresh paused), or a cold start still loading repos.
 */
export function RateLimitBanner() {
  const { rateLimit: rl, limitedUntil, pending, limitedBy } = useGitHubStatus();
  // Bumped when a limit lifts to re-render; undefined means "now" (read only when there's a reading).
  const [now, setNow] = useState<number | undefined>(undefined);
  const resetAt = rl ? Date.parse(rl.resetAt) : NaN;

  // Re-render when the refusal or the low budget ends, so the banner clears itself.
  useEffect(() => {
    const ends = [limitedUntil ?? NaN, resetAt].filter(Number.isFinite);
    if (!ends.length) return;
    const ids = ends.map((end) => setTimeout(() => setNow(Date.now()), Math.max(0, end - Date.now()) + 1000));
    return () => ids.forEach(clearTimeout);
  }, [limitedUntil, resetAt]);

  if (limitedUntil !== null && stillLimited(limitedUntil, now)) {
    return (
      <div role="status" className="flex items-center gap-2 border-b border-fail/30 bg-fail/[0.06] px-5 py-1.5 text-xs text-fail">
        <Gauge className="size-3.5" />
        <span>
          <b>GitHub rate limit hit – showing cached data, resumes at {hhmm(limitedUntil)}</b>
          <span className="text-sub">
            {" · "}
            {limitedBy && `${FEATURE[limitedBy]} hit it. `}jetwall won&apos;t call GitHub until then.
          </span>
        </span>
      </div>
    );
  }
  if (rl && isRateLimitLow(rl, now)) {
    return (
      <div role="status" className="flex items-center gap-2 border-b border-fail/30 bg-fail/[0.06] px-5 py-1.5 text-xs text-fail">
        <Gauge className="size-3.5" />
        <span>
          <b>GitHub rate limit low – resumes at {hhmm(resetAt)}</b>
          <span className="text-sub"> · {rl.remaining} of {rl.limit} left. Auto-refresh is paused; the refresh buttons still work.</span>
        </span>
      </div>
    );
  }
  if (pending > 0) {
    return (
      <div role="status" className="flex items-center gap-2 border-b border-line bg-panel/60 px-5 py-1.5 text-xs text-sub">
        <Loader2 className="size-3.5 animate-spin" />
        <span>
          Loading {pending} more {pending === 1 ? "repo" : "repos"} · spread over a few minutes to stay under GitHub&apos;s per-minute limits.
        </span>
      </div>
    );
  }
  return null;
}
