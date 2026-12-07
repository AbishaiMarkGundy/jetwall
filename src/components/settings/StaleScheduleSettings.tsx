"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { withBase } from "@/lib/basePath";
import { DEMO_ONLY } from "@/lib/demoOnly";
import { cx } from "@/lib/format";
import { cronFor, DEFAULT_STALE_SCHEDULE, nextRuns, parseStaleSchedule, simpleForm, type StaleSchedulePayload } from "@/lib/staleSchedule";
import { Button, Pill } from "../ui/primitives";
import { useToast } from "../ui/Toast";

const input = "h-8 rounded-md border border-line bg-canvas/60 px-2.5 text-xs text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none disabled:opacity-60";
const KEY = ["stale-schedule"];

const zones = (): string[] => {
  try {
    return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    return [];
  }
};

function when(ms: number, tz: string): string {
  const fmt = (zone?: string) => new Date(ms).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: zone, timeZoneName: "short" });
  const there = fmt(tz);
  const here = fmt();
  return there === here ? there : `${there} (${here} for you)`;
}

/** Settings → Review reminders: when the daily stale-PR reminder goes out, for the whole instance. */
export function StaleScheduleSettings() {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: KEY,
    enabled: !DEMO_ONLY,
    queryFn: async (): Promise<StaleSchedulePayload> => {
      const res = await fetch(withBase("/api/settings/stale-schedule"));
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `Failed (${res.status})`);
      return json;
    },
  });

  // Unsaved edits; until there are any, the form shows what's saved.
  const current = q.data?.schedule ?? DEFAULT_STALE_SCHEDULE;
  // `at`: when the edit happened (next-run times count from it; never Date.now() in render).
  const [draft, setDraft] = useState<{ cron?: string; timeZone?: string; custom?: boolean; at?: number }>({});
  const cron = draft.cron ?? current.cron;
  const timeZone = draft.timeZone ?? current.timeZone;
  const custom = draft.custom ?? !simpleForm(current.cron);
  const setCron = (v: string) => setDraft((d) => ({ ...d, cron: v, at: Date.now() }));
  const setTimeZone = (v: string) => setDraft((d) => ({ ...d, timeZone: v, at: Date.now() }));
  const setCustom = (v: boolean) => setDraft((d) => ({ ...d, custom: v }));
  const [saving, setSaving] = useState(false);

  const simple = simpleForm(cron);
  const check = useMemo(() => parseStaleSchedule({ cron, timeZone }), [cron, timeZone]);
  const upcoming = useMemo(() => (!check.ok ? [] : draft.at ? nextRuns(check.schedule, draft.at, 3) : (q.data?.next ?? [])), [check, draft.at, q.data]);
  const zoneList = useMemo(() => zones(), []);
  const canEdit = !!q.data?.canEdit;
  const dirty = !!q.data && (cron !== q.data.schedule.cron || timeZone !== q.data.schedule.timeZone);

  const save = async () => {
    if (!check.ok) return;
    setSaving(true);
    try {
      const res = await fetch(withBase("/api/settings/stale-schedule"), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ cron, timeZone }) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `Failed (${res.status})`);
      qc.setQueryData(KEY, json);
      setDraft({});
      toast({ tone: "ok", title: "Reminder time saved", body: json.next?.[0] ? `Next: ${when(json.next[0], json.schedule.timeZone)}` : undefined });
    } catch (err) {
      toast({ tone: "warn", title: "Not saved", body: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  if (DEMO_ONLY) return <p className="text-xs text-sub/70">Stale-PR reminders go out once a day at 9:30 AM (America/Chicago) by default. The demo never sends anything.</p>;
  if (q.isError) return <p className="text-xs text-fail">{(q.error as Error).message}</p>;

  const disabled = !canEdit || saving;
  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {!custom && simple ? (
          <>
            <span className="text-sub/70">At</span>
            <input type="time" value={simple.time} disabled={disabled} aria-label="Reminder time"
              onChange={(e) => e.target.value && setCron(cronFor(e.target.value, simple.days))} className={cx(input, "font-mono")} />
            <select value={simple.days} disabled={disabled} aria-label="Days" onChange={(e) => setCron(cronFor(simple.time, e.target.value as "daily" | "weekdays"))} className={input}>
              <option value="daily">every day</option>
              <option value="weekdays">weekdays</option>
            </select>
          </>
        ) : (
          <>
            <span className="text-sub/70">Cron</span>
            <input value={cron} disabled={disabled} aria-label="Cron expression" spellCheck={false} placeholder="30 9 * * *"
              onChange={(e) => setCron(e.target.value)} className={cx(input, "w-40 font-mono")} />
          </>
        )}
        <span className="text-sub/70">in</span>
        <input value={timeZone} disabled={disabled} list="jw-time-zones" aria-label="Time zone" spellCheck={false}
          onChange={(e) => setTimeZone(e.target.value)} className={cx(input, "w-48 font-mono")} />
        <datalist id="jw-time-zones">{zoneList.map((z) => <option key={z} value={z} />)}</datalist>
        {canEdit && (
          <button type="button" className="text-[11px] text-wall hover:underline" onClick={() => {
            if (custom && !simple) setCron(DEFAULT_STALE_SCHEDULE.cron);
            setCustom(!custom);
          }}>
            {custom ? "Simple" : "Custom cron"}
          </button>
        )}
        {canEdit && <Button tone="cyan" disabled={!dirty || !check.ok || saving} onClick={() => void save()} className="ml-auto">{saving ? "Saving…" : "Save"}</Button>}
      </div>

      {!check.ok ? (
        <p className="text-fail">{check.error}</p>
      ) : (
        <p className="text-sub/70">Next: {upcoming.length ? upcoming.map((t) => when(t, timeZone)).join(" · ") : "not in the next week"}</p>
      )}

      <p className="text-[11px] text-sub/60">
        {q.data?.source === "settings" && q.data.schedule.updatedBy && <>Set by <span className="font-mono">{q.data.schedule.updatedBy}</span>. </>}
        {q.data?.source === "default" && <><Pill tone="cyan">default</Pill>{" "}</>}
        {q.data?.source === "env" && <>From the server&apos;s <code>JETWALL_STALE_CRON</code> until saved here. </>}
        {q.data && !canEdit && (q.data.backend === "none" ? "No shared store on this instance: set JETWALL_STALE_CRON and JETWALL_TIME_ZONE on the server instead." : "Only admins (JETWALL_ADMINS) can change it.")}
      </p>
    </div>
  );
}
