"use client";

import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { cx } from "@/lib/format";
import { Button } from "./primitives";

const input = "h-8 rounded-md border border-line bg-canvas/60 px-2.5 text-xs text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none";

/** Splits pasted text (newlines, commas or spaces) into trimmed values. */
export const splitList = (text: string) => text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

/**
 * `multiline` takes a pasted list (one per line): valid values are added and any
 * invalid ones stay in the box to fix. Single-line mode adds only when all are valid.
 */
export function ListEditor({ items, onChange, placeholder, validate, multiline = false, canRemove = true, busy = false }: { items: string[]; onChange: (v: string[]) => void; placeholder: string; validate: (s: string) => boolean; multiline?: boolean; canRemove?: boolean; busy?: boolean }) {
  const [draft, setDraft] = useState("");
  const vals = splitList(draft);
  const bad = vals.filter((v) => !validate(v));
  const add = () => {
    const good = vals.filter((v) => validate(v));
    if (!good.length || (bad.length && !multiline)) return;
    onChange([...new Set([...items, ...good])]);
    setDraft(bad.join("\n"));
  };
  const invalid = bad.length > 0;
  const canAdd = multiline ? vals.length > bad.length : vals.length > 0 && !invalid;
  return (
    <div>
      <div className={cx("flex gap-2", multiline && "items-start")}>
        {multiline ? (
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={placeholder} rows={Math.min(8, Math.max(2, draft.split("\n").length))}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); add(); } }}
            aria-label="Add, one per line" aria-invalid={invalid}
            className={cx(input, "h-auto flex-1 resize-y py-1.5 font-mono", invalid && "border-fail/60")} />
        ) : (
          <input value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder={placeholder}
            className={cx(input, "flex-1 font-mono", invalid && "border-fail/60")} />
        )}
        <Button tone="cyan" onClick={add} disabled={!canAdd || busy}><Plus className="size-3.5" /> Add{multiline && vals.length > 1 ? ` ${vals.length - bad.length}` : ""}</Button>
      </div>
      {multiline && invalid && <p className="mt-1 text-[11px] text-fail">Not valid: {bad.slice(0, 5).join(", ")}{bad.length > 5 ? ` and ${bad.length - 5} more` : ""}</p>}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {items.map((it) => (
          <span key={it} className="inline-flex items-center gap-1 rounded border border-line bg-canvas/60 py-0.5 pr-1 pl-2 font-mono text-[11px]">
            {it}
            {canRemove && <button onClick={() => onChange(items.filter((x) => x !== it))} disabled={busy} className="text-mute hover:text-fail" aria-label={`Remove ${it}`}><Trash2 className="size-3" /></button>}
          </span>
        ))}
        {!items.length && <span className="text-[11px] text-mute">None yet.</span>}
        {items.length > 1 && <span className="self-center text-[11px] text-mute">{items.length} total</span>}
      </div>
    </div>
  );
}
