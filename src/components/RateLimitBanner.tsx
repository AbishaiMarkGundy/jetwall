"use client";

import { Gauge } from "lucide-react";
import { useEffect, useState } from "react";
import { useRateLimit } from "@/hooks/useGitHubData";
import { isRateLimitLow } from "@/lib/rateLimit";

/** Shown while GitHub's hourly budget is low: auto-refresh is paused until it resets. */
export function RateLimitBanner() {
  const rl = useRateLimit();
  // Bumped at reset time to re-render; undefined means "now" (read only when there's a reading).
  const [now, setNow] = useState<number | undefined>(undefined);
  const resetAt = rl ? Date.parse(rl.resetAt) : NaN;

  // Re-render at reset time so the banner clears itself.
  useEffect(() => {
    if (!Number.isFinite(resetAt)) return;
    const wait = resetAt - Date.now();
    const id = setTimeout(() => setNow(Date.now()), Math.max(0, wait) + 1000);
    return () => clearTimeout(id);
  }, [resetAt]);

  if (!rl || !isRateLimitLow(rl, now)) return null;
  const at = new Date(resetAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <div role="status" className="flex items-center gap-2 border-b border-fail/30 bg-fail/[0.06] px-5 py-1.5 text-xs text-fail">
      <Gauge className="size-3.5" />
      <span>
        <b>GitHub rate limit low – resumes at {at}</b>
        <span className="text-sub"> · {rl.remaining} of {rl.limit} left. Auto-refresh is paused; the refresh buttons still work.</span>
      </span>
    </div>
  );
}
