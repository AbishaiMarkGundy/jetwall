"use client";

import { CalendarDays, ChevronLeft, ChevronRight, Clock, Globe } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cx } from "@/lib/format";
import { EXAMPLES, MAX_RANGE_DAYS, PRESETS, fixedExpr, parseRange, rangeDays, rangeTitle, shiftRange, zoneLabel, type ResolvedRange } from "@/lib/timeRange";

const toLocalInput = (t: number) => {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

/**
 * Datadog-style range picker: a compact trigger ("3w  Past 3 Weeks · Nov 13 – Dec 4"),
 * ◀ ▶ to step the window, and a panel that accepts typed ranges, presets or a calendar.
 * `value` is already resolved to fixed dates; `onChange` gets the expression picked,
 * which the caller resolves (to = now).
 */
export function TimeRangePicker({ value, onChange }: { value: ResolvedRange; onChange: (expr: string) => void }) {
  // When the range was resolved: "now" for previews, so the clock never re-renders this.
  const now = value.at;
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [calendar, setCalendar] = useState(false);
  const [cal, setCal] = useState({ from: "", to: "" });
  const root = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const preview = useMemo(() => (text.trim() ? parseRange(text, now) : null), [text, now]);
  const tooLong = preview && rangeDays(preview) > MAX_RANGE_DAYS;
  const preset = PRESETS.find((p) => p.expr === value.expr);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const show = () => {
    setText(value.label);
    setCalendar(false);
    setCal({ from: toLocalInput(value.from), to: toLocalInput(value.to) });
    setOpen(true);
    requestAnimationFrame(() => inputRef.current?.select());
  };
  const choose = (expr: string) => {
    onChange(expr);
    setOpen(false);
  };
  const submitText = () => {
    if (preview && !tooLong) choose(text.trim());
  };

  return (
    <div ref={root} className="relative flex items-center gap-1">
      <button
        onClick={() => (open ? setOpen(false) : show())}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="flex h-8 min-w-0 items-center gap-2 rounded-full border border-line bg-panel px-3 text-xs text-ink hover:bg-panel-2"
      >
        <Clock className="size-3.5 shrink-0 text-mute" />
        <span className="rounded bg-panel-2 px-1.5 font-mono text-[10.5px] text-sub">{preset?.short ?? (value.live ? "live" : "fixed")}</span>
        <span className="truncate">{rangeTitle(value)}</span>
      </button>
      <div className="flex">
        <button onClick={() => onChange(shiftRange(value, -1, Date.now()).expr)} className="rounded-l-full border border-line bg-panel p-1.5 text-sub hover:bg-panel-2 hover:text-ink" aria-label="Earlier" title="Earlier">
          <ChevronLeft className="size-4" />
        </button>
        <button
          onClick={() => onChange(shiftRange(value, 1, Date.now()).expr)}
          disabled={value.to >= now - 60_000}
          className="rounded-r-full border border-l-0 border-line bg-panel p-1.5 text-sub hover:bg-panel-2 hover:text-ink disabled:opacity-40"
          aria-label="Later"
          title="Later"
        >
          <ChevronRight className="size-4" />
        </button>
      </div>

      {open && (
        <div
          role="dialog"
          aria-label="Time range"
          className="panel elev-1 fixed inset-x-2 top-20 z-50 flex max-h-[80vh] flex-col overflow-hidden text-xs sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:mt-2 sm:w-[640px]"
        >
          <div className="border-b border-line p-2">
            <input
              ref={inputRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && submitText()}
              aria-label="Type a time range"
              className="h-9 w-full rounded-shape-sm border border-wall/60 bg-canvas px-3 text-[13px] text-ink focus:outline-none"
            />
            <div className="mt-1 h-4 px-1 text-[11px]">
              {text.trim() && text !== value.label && (
                preview ? (
                  tooLong ? <span className="text-fail">That&apos;s {Math.round(rangeDays(preview))} days; pick {MAX_RANGE_DAYS} or fewer.</span>
                  : <span className="text-sub">{preview.label} · press Enter</span>
                ) : <span className="text-fail">Couldn&apos;t read that. Try one of the examples.</span>
              )}
            </div>
          </div>
          <div className="grid min-h-0 flex-1 overflow-y-auto sm:grid-cols-[1fr_240px]">
            <div className="border-line p-3 sm:border-r">
              <div className="mb-2 font-medium text-ink">Type custom times like:</div>
              {EXAMPLES.map((g) => (
                <div key={g.group} className="mb-2.5">
                  <div className="mb-1 text-[11px] text-mute">{g.group}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {g.items.map((ex) => (
                      <button key={ex} onClick={() => { setText(ex); inputRef.current?.focus(); }}
                        className="rounded-shape-sm bg-wall/10 px-1.5 py-0.5 font-mono text-[11px] text-wall hover:bg-wall/20">
                        {ex}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              <div className="mb-1 text-[11px] text-mute">Unix timestamps</div>
              <button onClick={() => { setText(fixedExpr(value.from, value.to)); inputRef.current?.focus(); }}
                className="rounded-shape-sm bg-wall/10 px-1.5 py-0.5 font-mono text-[11px] text-wall hover:bg-wall/20">
                {fixedExpr(value.from, value.to)}
              </button>
            </div>
            <ul className="p-1.5" role="listbox" aria-label="Presets">
              {PRESETS.map((p) => (
                <li key={p.expr}>
                  <button onClick={() => choose(p.expr)} role="option" aria-selected={value.expr === p.expr}
                    className={cx("flex w-full items-center gap-3 rounded-shape-sm px-2 py-1.5 text-left hover:bg-panel-2", value.expr === p.expr && "bg-wall/10 text-ink")}>
                    <span className="w-9 rounded bg-panel-2 py-0.5 text-center font-mono text-[10.5px] text-sub">{p.short}</span>
                    {p.label}
                  </button>
                </li>
              ))}
              <li>
                <button onClick={() => setCalendar((c) => !c)} className="flex w-full items-center gap-3 rounded-shape-sm px-2 py-1.5 text-left hover:bg-panel-2">
                  <span className="flex w-9 justify-center text-sub"><CalendarDays className="size-3.5" /></span>
                  Select from calendar…
                </button>
              </li>
              {calendar && (
                <li className="space-y-1.5 px-2 pt-1 pb-2">
                  <input type="datetime-local" value={cal.from} onChange={(e) => setCal((c) => ({ ...c, from: e.target.value }))} aria-label="From" className="h-8 w-full rounded-shape-sm border border-line bg-canvas px-2 font-mono text-[11px] text-ink" />
                  <input type="datetime-local" value={cal.to} onChange={(e) => setCal((c) => ({ ...c, to: e.target.value }))} aria-label="To" className="h-8 w-full rounded-shape-sm border border-line bg-canvas px-2 font-mono text-[11px] text-ink" />
                  <button
                    onClick={() => {
                      const f = new Date(cal.from).getTime();
                      const t = Math.min(new Date(cal.to).getTime(), Date.now());
                      if (Number.isFinite(f) && Number.isFinite(t) && t > f && (t - f) / 86_400_000 <= MAX_RANGE_DAYS) choose(fixedExpr(f, t));
                    }}
                    className="jw-btn h-7 w-full rounded border border-wall/50 text-wall"
                    data-tone="cyan"
                  >
                    Apply
                  </button>
                </li>
              )}
            </ul>
          </div>
          <div className="flex items-center gap-2 border-t border-line bg-panel-2/50 px-3 py-2 text-[11px] text-sub">
            <Globe className="size-3.5 text-mute" /> {zoneLabel(now)}
          </div>
        </div>
      )}
    </div>
  );
}
