"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Trash2, X } from "lucide-react";
import { useState } from "react";
import { SECTION_ROLES, SECTION_STATUSES, type InboxSection, type SectionStatus } from "@/lib/config";
import { cx } from "@/lib/format";
import { ROLE_LABEL, STATUS_LABEL } from "@/lib/sections";
import { Button } from "../ui/primitives";

const SORT_LABEL: Record<InboxSection["sort"], string> = {
  updated: "Recently updated",
  oldest: "Oldest activity first",
  created: "Newest first",
  size: "Largest first",
};
export { SORT_LABEL };

function Chips({ value, onChange, tone }: { value: SectionStatus[]; onChange: (v: SectionStatus[]) => void; tone: "cyan" | "amber" }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {SECTION_STATUSES.map((s) => {
        const on = value.includes(s);
        return (
          <button
            key={s}
            type="button"
            onClick={() => onChange(on ? value.filter((x) => x !== s) : [...value, s])}
            className={cx(
              "rounded border px-2 py-0.5 text-[11px] transition",
              on ? (tone === "cyan" ? "border-wall/60 bg-wall/10 text-wall" : "border-clu/60 bg-clu/10 text-clu") : "border-line text-sub/60 hover:text-ink",
            )}
          >
            {STATUS_LABEL[s]}
          </button>
        );
      })}
    </div>
  );
}

/** Create / edit a filter-based inbox section ("+ Add section" and the gear icon). */
export function SectionEditor({
  section,
  repos,
  onSave,
  onDelete,
  onClose,
}: {
  section: InboxSection | null; // null = closed
  repos: string[];
  onSave: (s: InboxSection) => void;
  onDelete?: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <Dialog.Root open={!!section} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
        <Dialog.Content
          aria-describedby={undefined}
          className="panel fixed top-[8vh] left-1/2 z-50 max-h-[84vh] w-[min(620px,94vw)] -translate-x-1/2 overflow-y-auto p-0 shadow-glow-wall focus:outline-none"
        >
          {section && <EditorBody key={section.id} initial={section} repos={repos} onSave={onSave} onDelete={onDelete} onClose={onClose} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function EditorBody({
  initial,
  repos,
  onSave,
  onDelete,
  onClose,
}: {
  initial: InboxSection;
  repos: string[];
  onSave: (s: InboxSection) => void;
  onDelete?: (id: string) => void;
  onClose: () => void;
}) {
  const [s, setS] = useState(initial);
  const set = (patch: Partial<InboxSection>) => setS((x) => ({ ...x, ...patch }));
  const label = "mb-1.5 block text-[11px] font-semibold tracking-wider text-mute uppercase";
  return (
    <>
      <div className="flex items-center gap-2 border-b border-line px-4 py-3">
        <Dialog.Title className="text-sm font-semibold">{onDelete ? "Edit section" : "Add section"}</Dialog.Title>
        <Dialog.Close className="ml-auto text-mute hover:text-ink" aria-label="Close"><X className="size-4" /></Dialog.Close>
      </div>
      <div className="space-y-4 p-4 text-xs">
        <div>
          <label className={label} htmlFor="sec-name">Name</label>
          <input id="sec-name" value={s.name} onChange={(e) => set({ name: e.target.value })} autoFocus
            className="h-8 w-full rounded-md border border-line bg-canvas/60 px-2.5 text-ink focus:border-wall/60 focus:outline-none" />
          <p className="mt-1 text-[11px] text-mute">Use &ldquo;your&rdquo; / &ldquo;you&rdquo;: it becomes the team&apos;s name when viewing a team inbox.</p>
        </div>
        <div>
          <span className={label}>Pull requests</span>
          <div className="flex flex-wrap gap-1.5">
            {SECTION_ROLES.map((r) => (
              <button key={r} type="button" onClick={() => set({ role: r })}
                className={cx("rounded border px-2 py-0.5 text-[11px]", s.role === r ? "border-wall/60 bg-wall/10 text-wall" : "border-line text-sub/60 hover:text-ink")}>
                {ROLE_LABEL[r]}{r !== "any" && " you / team"}
              </button>
            ))}
          </div>
        </div>
        <div>
          <span className={label}>That are any of <span className="font-normal normal-case">(none = all open PRs)</span></span>
          <Chips value={s.include} onChange={(include) => set({ include })} tone="cyan" />
        </div>
        <div>
          <span className={label}>Excluding</span>
          <Chips value={s.exclude} onChange={(exclude) => set({ exclude })} tone="amber" />
        </div>
        <div>
          <span className={label}>Repositories <span className="font-normal normal-case">(none = all)</span></span>
          <div className="flex flex-wrap gap-1.5">
            {repos.map((r) => {
              const on = s.repos.includes(r);
              return (
                <button key={r} type="button" onClick={() => set({ repos: on ? s.repos.filter((x) => x !== r) : [...s.repos, r] })}
                  className={cx("rounded border px-2 py-0.5 font-mono text-[11px]", on ? "border-wall/60 bg-wall/10 text-wall" : "border-line text-sub/60 hover:text-ink")}>
                  {r}
                </button>
              );
            })}
          </div>
        </div>
        <div>
          <label className={label} htmlFor="sec-sort">Sort</label>
          <select id="sec-sort" value={s.sort} onChange={(e) => set({ sort: e.target.value as InboxSection["sort"] })}
            className="h-8 rounded-md border border-line bg-canvas/60 px-2 text-ink">
            {Object.entries(SORT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </div>
      </div>
      <div className="flex items-center gap-2 border-t border-line px-4 py-3">
        {onDelete && (
          <Button tone="danger" onClick={() => { onDelete(s.id); onClose(); }}><Trash2 className="size-3.5" /> Delete section</Button>
        )}
        <Button className="ml-auto" onClick={onClose}>Cancel</Button>
        <Button tone="cyan" disabled={!s.name.trim()} onClick={() => { onSave({ ...s, name: s.name.trim() }); onClose(); }}>Save</Button>
      </div>
    </>
  );
}
