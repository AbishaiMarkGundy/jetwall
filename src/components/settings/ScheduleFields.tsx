"use client";

import { useMemo, useState } from "react";
import { cx } from "@/lib/format";
import { cronFor, DEFAULT_STALE_SCHEDULE, nextRuns, parseStaleSchedule, simpleForm, type TeamSchedule } from "@/lib/staleSchedule";

const input = "h-8 rounded-md border border-line bg-canvas/60 px-2.5 text-xs text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none disabled:opacity-60";

const zones = (): string[] => {
  try {
    return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    return [];
  }
};

/** "Tue, Dec 9, 9:30 AM CST (7:30 AM PST for you)". */
export function when(ms: number, tz: string): string {
  const fmt = (zone?: string) => new Date(ms).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: zone, timeZoneName: "short" });
  const there = fmt(tz);
  const here = fmt();
  return there === here ? there : `${there} (${here} for you)`;
}

/**
 * A daily schedule: a time with every day / weekdays, or a custom cron, in a time zone,
 * plus the next few runs. Controlled: `value` in, `onChange` out. `next`: run times to
 * show before any edit (from the server; never Date.now() during render).
 */
export function ScheduleFields({
  value,
  onChange,
  disabled = false,
  next,
  idPrefix = "jw",
}: {
  value: TeamSchedule;
  onChange: (v: TeamSchedule) => void;
  disabled?: boolean;
  next?: number[];
  idPrefix?: string;
}) {
  const [custom, setCustom] = useState(() => !simpleForm(value.cron));
  // When the last edit happened: next-run times count from it.
  const [at, setAt] = useState<number | null>(null);
  const set = (v: Partial<TeamSchedule>) => {
    setAt(Date.now());
    onChange({ ...value, ...v });
  };
  const simple = simpleForm(value.cron);
  const check = useMemo(() => parseStaleSchedule(value), [value]);
  const upcoming = useMemo(() => (!check.ok ? [] : at ? nextRuns(check.schedule, at, 3) : (next ?? [])), [check, at, next]);
  const zoneList = useMemo(() => zones(), []);
  const listId = `${idPrefix}-time-zones`;

  return (
    <div className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {!custom && simple ? (
          <>
            <span className="text-sub/70">At</span>
            <input type="time" value={simple.time} disabled={disabled} aria-label="Time"
              onChange={(e) => e.target.value && set({ cron: cronFor(e.target.value, simple.days) })} className={cx(input, "font-mono")} />
            <select value={simple.days} disabled={disabled} aria-label="Days" onChange={(e) => set({ cron: cronFor(simple.time, e.target.value as "daily" | "weekdays") })} className={input}>
              <option value="daily">every day</option>
              <option value="weekdays">weekdays</option>
            </select>
          </>
        ) : (
          <>
            <span className="text-sub/70">Cron</span>
            <input value={value.cron} disabled={disabled} aria-label="Cron expression" spellCheck={false} placeholder="30 9 * * *"
              onChange={(e) => set({ cron: e.target.value })} className={cx(input, "w-40 font-mono")} />
          </>
        )}
        <span className="text-sub/70">in</span>
        <input value={value.timeZone} disabled={disabled} list={listId} aria-label="Time zone" spellCheck={false}
          onChange={(e) => set({ timeZone: e.target.value })} className={cx(input, "w-48 font-mono")} />
        <datalist id={listId}>{zoneList.map((z) => <option key={z} value={z} />)}</datalist>
        {!disabled && (
          <button type="button" className="text-[11px] text-wall hover:underline" onClick={() => {
            if (custom && !simple) set({ cron: DEFAULT_STALE_SCHEDULE.cron });
            setCustom(!custom);
          }}>
            {custom ? "Simple" : "Custom cron"}
          </button>
        )}
      </div>
      {!check.ok ? (
        <p className="text-fail">{check.error}</p>
      ) : upcoming.length || at ? (
        <p className="text-sub/70">Next: {upcoming.length ? upcoming.map((t) => when(t, value.timeZone)).join(" · ") : "not in the next week"}</p>
      ) : null}
    </div>
  );
}
