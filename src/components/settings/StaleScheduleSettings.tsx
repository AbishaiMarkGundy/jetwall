"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { withBase } from "@/lib/basePath";
import { DEMO_ONLY } from "@/lib/demoOnly";
import { DEFAULT_STALE_SCHEDULE, parseStaleSchedule, type StaleSchedulePayload } from "@/lib/staleSchedule";
import { ScheduleFields, when } from "./ScheduleFields";
import { Button, Pill } from "../ui/primitives";
import { useToast } from "../ui/Toast";

const KEY = ["stale-schedule"];

/** Settings → Default daily schedule: when teams without their own schedule get their digest and stale reminders. */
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
  const [draft, setDraft] = useState<{ cron: string; timeZone: string } | null>(null);
  const cron = draft?.cron ?? current.cron;
  const timeZone = draft?.timeZone ?? current.timeZone;
  const [saving, setSaving] = useState(false);
  const check = useMemo(() => parseStaleSchedule({ cron, timeZone }), [cron, timeZone]);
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
      setDraft(null);
      toast({ tone: "ok", title: "Default daily schedule saved", body: json.next?.[0] ? `Next: ${when(json.next[0], json.schedule.timeZone)}` : undefined });
    } catch (err) {
      toast({ tone: "warn", title: "Not saved", body: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  if (DEMO_ONLY) return <p className="text-xs text-sub/70">Each team&apos;s daily digest and stale-PR reminders go out at 9:30 AM (America/Chicago) every day by default; teams can set their own time. The demo never sends anything.</p>;
  if (q.isError) return <p className="text-xs text-fail">{(q.error as Error).message}</p>;

  const disabled = !canEdit || saving;
  return (
    <div className="space-y-3 text-xs">
      <p className="text-sub/70">Teams without their own schedule (Settings → Teams) get their daily digest and stale-PR reminders at this time.</p>
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <ScheduleFields key={`${current.cron}|${current.timeZone}`} value={{ cron, timeZone }} onChange={setDraft} disabled={disabled} next={q.data?.next} idPrefix="jw-default" />
        </div>
        {canEdit && <Button tone="cyan" disabled={!dirty || !check.ok || saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button>}
      </div>

      <p className="text-[11px] text-sub/60">
        {q.data?.source === "settings" && q.data.schedule.updatedBy && <>Set by <span className="font-mono">{q.data.schedule.updatedBy}</span>. </>}
        {q.data?.source === "default" && <><Pill tone="cyan">default</Pill>{" "}</>}
        {q.data?.source === "env" && <>From the server&apos;s <code>JETWALL_STALE_CRON</code> until saved here. </>}
        {q.data && !canEdit && (q.data.backend === "none" ? "No shared store on this instance: set JETWALL_STALE_CRON and JETWALL_TIME_ZONE on the server instead." : "Only admins (JETWALL_ADMINS) can change it.")}
      </p>
    </div>
  );
}
