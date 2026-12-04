"use client";

import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { cx } from "@/lib/format";
import { Button } from "./primitives";

const input = "h-8 rounded-md border border-line bg-canvas/60 px-2.5 text-xs text-ink placeholder:text-mute focus:border-wall/60 focus:outline-none";

export function ListEditor({ items, onChange, placeholder, validate }: { items: string[]; onChange: (v: string[]) => void; placeholder: string; validate: (s: string) => boolean }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const vals = draft.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    const bad = vals.filter((v) => !validate(v));
    if (bad.length) return;
    onChange([...new Set([...items, ...vals])]);
    setDraft("");
  };
  const invalid = draft.trim() !== "" && draft.split(/[\s,]+/).filter(Boolean).some((v) => !validate(v));
  return (
    <div>
      <div className="flex gap-2">
        <input value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder={placeholder}
          className={cx(input, "flex-1 font-mono", invalid && "border-fail/60")} />
        <Button tone="cyan" onClick={add} disabled={!draft.trim() || invalid}><Plus className="size-3.5" /> Add</Button>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {items.map((it) => (
          <span key={it} className="inline-flex items-center gap-1 rounded border border-line bg-canvas/60 py-0.5 pr-1 pl-2 font-mono text-[11px]">
            {it}
            <button onClick={() => onChange(items.filter((x) => x !== it))} className="text-mute hover:text-fail" aria-label={`Remove ${it}`}><Trash2 className="size-3" /></button>
          </span>
        ))}
        {!items.length && <span className="text-[11px] text-mute">None yet.</span>}
      </div>
    </div>
  );
}
